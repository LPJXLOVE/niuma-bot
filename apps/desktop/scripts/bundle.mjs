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
// Windows 的 Redis 用 MSYS2 从官方源码编译（见下面的 buildRedisWindows），需要先装好 MSYS2（CI 里由 msys2/setup-msys2 安装）。
const msys2Root = process.env.MSYS2_ROOT || 'C:\\msys64';
const msys2Bash = path.join(msys2Root, 'usr', 'bin', 'bash.exe');
const thinReason = process.env.NIUMA_BUNDLE_THIN === '1' || process.argv.includes('--thin')
  ? '按要求打纯客户端'
  : process.platform === 'win32' && !fs.existsSync(msys2Bash)
    ? `没有找到 MSYS2（${msys2Bash}），编译不了 Windows 版 Redis，打纯客户端。装好 MSYS2 或设置 MSYS2_ROOT 后重试`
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
// 本机模式直接用 node 跑 daemon.mjs：它 import 的同目录模块（browser-dom.mjs、fs-ops.mjs 等）也要带上
for (const f of fs.readdirSync(path.join(root, 'sandbox')).filter((f) => f.endsWith('.mjs'))) copy(path.join(root, 'sandbox', f), path.join(srv, 'sandbox', f));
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
execFileSync('npx', ['next', 'build'], { cwd: path.join(root, 'apps/web'), stdio: 'inherit', shell: process.platform === 'win32', env: { ...process.env, NEXT_PUBLIC_API_URL: `http://localhost:${ports.api}` } });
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
// 7.2.x 是最后一个 BSD 许可的系列（7.4 起改了许可证），跟着它的补丁版本走，拿安全修复。
// 升级时同时改版本号和 sha256（官方公布在 https://github.com/redis/redis-hashes）。
const REDIS_VERSION = '7.2.17';
const REDIS_SHA256 = '07c679c013fd82513299733bddf91999bbbc830351ec9ea985a533b09a595d76';

/** 下载 Redis 源码并核对官方公布的 sha256，不对就停止打包 */
async function downloadRedisSource(file) {
  const url = `https://download.redis.io/releases/redis-${REDIS_VERSION}.tar.gz`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`下载 Redis 源码失败：${res.status} ${url}`);
  const buf = Buffer.from(await res.arrayBuffer());
  const sha = createHash('sha256').update(buf).digest('hex');
  if (sha !== REDIS_SHA256) throw new Error(`Redis 源码校验不通过：期望 sha256 ${REDIS_SHA256}，实际 ${sha}（${url}）`);
  fs.writeFileSync(file, buf);
}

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
// 动态库的别名（libicuuc.so.60 → libicuuc.so.60.2 之类）记在 pg-symlinks.json 里，平时由 embedded-postgres 的安装脚本创建。
// 我们直接拿包里的文件，所以要自己建；漏了的话 Linux 上 initdb / postgres 一启动就报找不到 libicuuc.so.60。
// 目前只有 Linux 的包有这份清单（macOS、Windows 是空的）；Windows 上建软链接要特殊权限，万一有就复制
const links = JSON.parse(fs.readFileSync(path.join(pgCache, 'native', 'pg-symlinks.json'), 'utf8'));
for (const { source, target } of links) {
  const rel = (p) => p.replace(/^native[\\/]/, '');
  const to = path.join(out, 'postgres', rel(target));
  fs.rmSync(to, { force: true });
  if (process.platform === 'win32') fs.copyFileSync(path.join(out, 'postgres', rel(source)), to);
  else fs.symlinkSync(path.relative(path.dirname(to), path.join(out, 'postgres', rel(source))), to);
}
if (links.length) console.log(`    created ${links.length} library aliases`);
fs.rmSync(path.join(out, 'postgres', 'pg-symlinks.json'), { force: true });
// Windows 上建软链接要管理员或开发者模式，安装器也不一定保留；Windows 版的 Postgres 也没有那么多重复的库，不去重
if (process.platform !== 'win32') console.log(`    deduped ${(dedupe(path.join(out, 'postgres')) / 1048576).toFixed(0)} MB`);
if (process.platform === 'win32') prepareWindowsPostgres(path.join(out, 'postgres'));

/**
 * Windows 版 Postgres 是 MSVC 编译的，依赖 VC++ 运行库（vcruntime140.dll、vcruntime140_1.dll、msvcp140.dll），安装包里不带。
 * 构建机（装了 Visual Studio）上都有，干净的用户电脑上不一定有：缺了就启动不了数据库。
 * 微软允许把这几个文件随应用一起分发（Visual Studio 的「可再发行代码」），从 VS 的 Redist 目录复制到 postgres\bin（exe 旁边优先加载）。
 * 顺便删掉用不到、又会依赖外部程序的文件：
 * - bin\wx*.dll：pgAdmin 图形工具用的
 * - lib 里的 PL/Perl、PL/Python、PL/Tcl 及其转换扩展：要用户电脑上装了 Perl / Python / Tcl 才能加载，Niuma Bot 不用
 * 改完由 scripts/check-win-deps.mjs 检查每个 exe / dll 的依赖都带上了。
 */
function prepareWindowsPostgres(pgDir) {
  const binDir = path.join(pgDir, 'bin');
  const DLLS = ['vcruntime140.dll', 'vcruntime140_1.dll', 'msvcp140.dll'];
  for (const f of fs.readdirSync(binDir)) if (/^wx.*\.dll$/i.test(f)) fs.rmSync(path.join(binDir, f));
  for (const f of fs.readdirSync(path.join(pgDir, 'lib'))) if (/pl(perl|python\d*|tcl)u?\.dll$/i.test(f)) fs.rmSync(path.join(pgDir, 'lib', f));
  let source = null;
  const vswhere = path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Microsoft Visual Studio', 'Installer', 'vswhere.exe');
  if (fs.existsSync(vswhere)) {
    const inst = execFileSync(vswhere, ['-latest', '-products', '*', '-property', 'installationPath'], { encoding: 'utf8' }).trim().split(/\r?\n/)[0];
    const redist = inst && path.join(inst, 'VC', 'Redist', 'MSVC');
    if (redist && fs.existsSync(redist)) {
      // 版本目录里找 x64\Microsoft.VC14x.CRT，取最新的
      const crts = fs.readdirSync(redist)
        .filter((v) => /^\d/.test(v))
        .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
        .flatMap((v) => {
          const x64 = path.join(redist, v, 'x64');
          return fs.existsSync(x64) ? fs.readdirSync(x64).filter((d) => /^Microsoft\.VC\d+\.CRT$/i.test(d)).map((d) => path.join(x64, d)) : [];
        });
      source = crts.find((d) => DLLS.every((f) => fs.existsSync(path.join(d, f)))) ?? null;
    }
  }
  if (!source) {
    // 没有 Visual Studio：退回系统目录里已安装的运行库（同样是微软的可再发行文件）
    const sys = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
    if (DLLS.every((f) => fs.existsSync(path.join(sys, f)))) source = sys;
  }
  if (!source) throw new Error(`找不到 VC++ 运行库（${DLLS.join('、')}）。请安装 Visual Studio 的 C++ 组件或 VC++ 可再发行组件后重试`);
  for (const f of DLLS) fs.copyFileSync(path.join(source, f), path.join(binDir, f));
  console.log(`    VC++ 运行库：${source}`);
}

/**
 * Windows 版 Redis：官方不提供，用 MSYS2 从官方源码编译（和 macOS / Linux 同一个版本）。
 * 做法参考 redis-windows/redis-windows 项目的构建流程：dlfcn.h 需要打开 GNU 扩展、去掉 module_tests。
 * 这里不改 MSYS2 自己的头文件，而是复制一份改好的放在单独的 include 目录里。
 * 编出来的 redis-server.exe 依赖 MSYS2 运行库（msys-2.0.dll 等），用 ldd 找出来一起带上。
 */
async function buildRedisWindows(outDir) {
  const work = path.join(cache, 'redis-src-win');
  fs.rmSync(work, { recursive: true, force: true });
  fs.mkdirSync(work, { recursive: true });
  await downloadRedisSource(path.join(work, 'redis.tgz'));
  const script = [
    'set -euo pipefail',
    'tar xzf redis.tgz',
    'mkdir -p inc && sed "s/__GNU_VISIBLE/1/" /usr/include/dlfcn.h > inc/dlfcn.h',
    `cd redis-${REDIS_VERSION}`,
    "sed -i 's/all: \\(.*\\) module_tests$/all: \\1/' src/Makefile",
    'make -j4 BUILD_TLS=no MALLOC=libc CFLAGS="-I$(pwd)/../inc -Wno-char-subscripts -O0"',
    './src/redis-server.exe --version',
    // ldd 的输出形如：msys-2.0.dll => /usr/bin/msys-2.0.dll (0x...)
    "ldd src/redis-server.exe | awk '$3 ~ /^\\/usr\\/bin\\// {print $3}' > ../dlls.txt",
  ].join('\n');
  execFileSync(msys2Bash, ['-lc', script], {
    cwd: work,
    stdio: 'inherit',
    // MSYSTEM=MSYS：用 MSYS2 运行库编译（Redis 需要 fork 等 POSIX 接口，MinGW 没有）；CHERE_INVOKING：登录 shell 不要切回家目录
    env: { ...process.env, MSYSTEM: 'MSYS', CHERE_INVOKING: '1' },
  });
  fs.mkdirSync(outDir, { recursive: true });
  fs.copyFileSync(path.join(work, `redis-${REDIS_VERSION}`, 'src', 'redis-server.exe'), path.join(outDir, 'redis-server.exe'));
  const dlls = fs.readFileSync(path.join(work, 'dlls.txt'), 'utf8').split(/\r?\n/).filter(Boolean);
  if (!dlls.some((d) => d.endsWith('msys-2.0.dll'))) throw new Error(`redis-server.exe 应该依赖 msys-2.0.dll，ldd 却只找到：${dlls.join(', ') || '（无）'}`);
  for (const dll of dlls) fs.copyFileSync(path.join(msys2Root, ...dll.split('/').filter(Boolean)), path.join(outDir, path.posix.basename(dll)));
  console.log(`    redis-server.exe + ${dlls.map((d) => path.posix.basename(d)).join(', ')}`);
  fs.rmSync(work, { recursive: true, force: true });
}

if (process.platform === 'win32') {
  console.log(`==> embedded redis ${REDIS_VERSION}（MSYS2 编译）`);
  const dir = path.join(cache, `redis-${REDIS_VERSION}-win32-${process.arch}`);
  if (!fs.existsSync(path.join(dir, 'redis-server.exe'))) {
    fs.rmSync(dir, { recursive: true, force: true });
    await buildRedisWindows(dir);
  }
  copy(dir, path.join(out, 'redis'));
} else {
  console.log(`==> embedded redis ${REDIS_VERSION}`);
  const bin = path.join(cache, `redis-${REDIS_VERSION}-${process.platform}-${process.arch}`, 'redis-server');
  if (!fs.existsSync(bin)) {
    const work = path.join(cache, 'redis-src');
    fs.rmSync(work, { recursive: true, force: true });
    fs.mkdirSync(work, { recursive: true });
    await downloadRedisSource(path.join(work, 'redis.tgz'));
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
