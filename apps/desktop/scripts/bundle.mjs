// 把 server 和 web 的生产构建产物打包进 apps/desktop/bundle，供 electron-builder 作为 extraResources 带进安装包。
// 目录结构刻意和仓库保持一致（apps/server/dist、sandbox/daemon.mjs），这样 server 里按相对路径找文件的代码不用改。
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../../..');
const out = path.resolve(here, '../bundle');
const run = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, stdio: 'inherit', shell: process.platform === 'win32' });
const copy = (from, to) => fs.cpSync(from, to, { recursive: true, dereference: true });

fs.rmSync(out, { recursive: true, force: true });

// 默认打「单机版」：安装包自带 Postgres / Redis / server / web，下载安装后打开就能用，不需要服务器、Docker 或 Node。
// 只连接团队服务器的「纯客户端」（安装包只剩 Electron 本体）：NIUMA_BUNDLE_THIN=1 npm run dist:mac -w @openbot/desktop（或 --thin）
// Windows 没有可用的官方 Redis，暂时只能出纯客户端。
const thinReason = process.env.NIUMA_BUNDLE_THIN === '1' || process.argv.includes('--thin')
  ? '按要求打纯客户端'
  : process.platform === 'win32'
    ? 'Windows 没有可内置的 Redis，打纯客户端'
    : null;
if (thinReason) {
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, '.thin'), 'thin client build: no bundled local services\n');
  console.log(`==> thin client build（${thinReason}）`);
  process.exit(0);
}

// 1. server：编译 + 仅生产依赖
console.log('==> build server');
run('npx', ['tsc', '-p', 'tsconfig.json'], path.join(root, 'apps/server'));
const srv = path.join(out, 'server');
fs.mkdirSync(path.join(srv, 'apps/server'), { recursive: true });
for (const f of ['dist', 'drizzle', 'agent-bridge', 'assets', 'package.json']) copy(path.join(root, 'apps/server', f), path.join(srv, 'apps/server', f));
fs.mkdirSync(path.join(srv, 'sandbox'), { recursive: true });
copy(path.join(root, 'sandbox/daemon.mjs'), path.join(srv, 'sandbox/daemon.mjs'));
// 生产依赖：用根 lockfile 在暂存目录里装一遍，保证版本和开发时一致
fs.copyFileSync(path.join(root, 'package-lock.json'), path.join(srv, 'package-lock.json'));
fs.writeFileSync(path.join(srv, 'package.json'), JSON.stringify({ name: 'openbot', private: true, workspaces: ['apps/server'] }));
console.log('==> install server production deps');
run('npm', ['ci', '--omit=dev', '--workspace', '@openbot/server', '--include-workspace-root=false', '--ignore-scripts', '--no-audit', '--no-fund'], srv);
fs.rmSync(path.join(srv, 'package-lock.json'));

// 2. web：Next standalone
console.log('==> build web');
// 桌面端里网页和 API 是两个端口，所以把 API 地址在构建时写死；服务器部署版是同域，不受影响。
// 端口和桌面端共用 src/bundled-ports.json（故意避开 3000 / 4000，不和用户自己的开发服务冲突）
const ports = JSON.parse(fs.readFileSync(path.resolve(here, '../src/bundled-ports.json'), 'utf8'));
execFileSync('npx', ['next', 'build'], { cwd: path.join(root, 'apps/web'), stdio: 'inherit', env: { ...process.env, NEXT_PUBLIC_API_URL: `http://localhost:${ports.api}` } });
const standalone = path.join(root, 'apps/web/.next/standalone');
const web = path.join(out, 'web');
copy(standalone, web);
copy(path.join(root, 'apps/web/.next/static'), path.join(web, 'apps/web/.next/static'));
if (fs.existsSync(path.join(root, 'apps/web/public'))) copy(path.join(root, 'apps/web/public'), path.join(web, 'apps/web/public'));

// 云电脑镜像的构建上下文（Dockerfile + 守护进程等，约 100KB）：桌面端在用户点「构建云电脑镜像」时用它在本机 docker build
copy(path.join(root, 'sandbox'), path.join(out, 'sandbox'));
fs.rmSync(path.join(out, 'sandbox', 'node_modules'), { recursive: true, force: true });

// 3. 内置 Postgres / Redis：桌面端自己托管，用户不需要 Docker
// 缓存放 apps/desktop/.cache，只在第一次（或版本变化时）下载 / 编译
const cache = path.resolve(here, '../.cache');
fs.mkdirSync(cache, { recursive: true });
const PG_VERSION = '17.12.0-beta.19';
const REDIS_VERSION = '7.2.4'; // 7.2.x 是最后一个 BSD 许可的版本

/** 内容完全相同的文件换成软链接（Postgres 的 lib 里同一个 dylib 有多个版本名，不去重会多出 100MB+） */
function dedupe(dir) {
  const seen = new Map();
  let saved = 0;
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const f = path.join(d, e.name);
      if (e.isDirectory()) walk(f);
      else if (e.isFile() && fs.statSync(f).size > 1024 * 1024) {
        const h = createHash('sha1').update(fs.readFileSync(f)).digest('hex');
        const first = seen.get(h);
        if (!first) seen.set(h, f);
        else {
          saved += fs.statSync(f).size;
          fs.rmSync(f);
          fs.symlinkSync(path.relative(path.dirname(f), first), f);
        }
      }
    }
  };
  walk(dir);
  return saved;
}

const platform = process.platform === 'win32' ? 'windows' : process.platform;
const pgPkg = `@embedded-postgres/${platform}-${process.arch}`;
console.log(`==> embedded postgres (${pgPkg}@${PG_VERSION})`);
const pgCache = path.join(cache, `pg-${platform}-${process.arch}-${PG_VERSION}`);
if (!fs.existsSync(path.join(pgCache, 'native'))) {
  fs.rmSync(pgCache, { recursive: true, force: true });
  fs.mkdirSync(pgCache, { recursive: true });
  run('npm', ['pack', `${pgPkg}@${PG_VERSION}`, '--silent'], pgCache);
  const tgz = fs.readdirSync(pgCache).find((f) => f.endsWith('.tgz'));
  run('tar', ['xzf', tgz, '--strip-components=1', 'package/native'], pgCache);
  fs.rmSync(path.join(pgCache, tgz));
}
copy(path.join(pgCache, 'native'), path.join(out, 'postgres'));
for (const junk of ['pg-symlinks.json']) fs.rmSync(path.join(out, 'postgres', junk), { force: true });
console.log(`    deduped ${(dedupe(path.join(out, 'postgres')) / 1048576).toFixed(0)} MB`);

if (process.platform === 'win32') {
  console.warn('!! Windows 没有官方 Redis，跳过内置 Redis（Windows 版需要用户自备 Redis 兼容服务）');
} else {
  console.log(`==> embedded redis ${REDIS_VERSION}`);
  const bin = path.join(cache, `redis-${REDIS_VERSION}-${process.platform}-${process.arch}`, 'redis-server');
  if (!fs.existsSync(bin)) {
    const work = path.join(cache, 'redis-src');
    fs.rmSync(work, { recursive: true, force: true });
    fs.mkdirSync(work, { recursive: true });
    run('curl', ['-fsSL', '-o', 'redis.tgz', `https://download.redis.io/releases/redis-${REDIS_VERSION}.tar.gz`], work);
    run('tar', ['xzf', 'redis.tgz'], work);
    run('make', ['-j4', 'BUILD_TLS=no', 'MALLOC=libc'], path.join(work, `redis-${REDIS_VERSION}`));
    fs.mkdirSync(path.dirname(bin), { recursive: true });
    fs.copyFileSync(path.join(work, `redis-${REDIS_VERSION}`, 'src', 'redis-server'), bin);
    fs.rmSync(work, { recursive: true, force: true });
  }
  fs.mkdirSync(path.join(out, 'redis'), { recursive: true });
  fs.copyFileSync(bin, path.join(out, 'redis', 'redis-server'));
  fs.chmodSync(path.join(out, 'redis', 'redis-server'), 0o755);
}

// Postgres、Redis 是按 CPU 架构编译的：记下这次打包的平台和架构，electron-builder 的 afterPack 会核对，防止打出架构不对的安装包
fs.writeFileSync(path.join(out, '.arch'), `${process.platform}-${process.arch}\n`);

console.log('==> bundle ready:', out);
