// 把 server 和 web 的生产构建产物打包进 apps/desktop/bundle，供 electron-builder 作为 extraResources 带进安装包。
// 目录结构刻意和仓库保持一致（apps/server/dist、sandbox/daemon.mjs），这样 server 里按相对路径找文件的代码不用改。
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../../..');
const out = path.resolve(here, '../bundle');
const run = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, stdio: 'inherit', shell: process.platform === 'win32' });
const copy = (from, to) => fs.cpSync(from, to, { recursive: true, dereference: true });

fs.rmSync(out, { recursive: true, force: true });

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
// 桌面端里网页（:3000）和 API（:4000）是两个端口，所以把 API 地址在构建时写死；服务器部署版是同域，不受影响
execFileSync('npx', ['next', 'build'], { cwd: path.join(root, 'apps/web'), stdio: 'inherit', env: { ...process.env, NEXT_PUBLIC_API_URL: 'http://localhost:4000' } });
const standalone = path.join(root, 'apps/web/.next/standalone');
const web = path.join(out, 'web');
copy(standalone, web);
copy(path.join(root, 'apps/web/.next/static'), path.join(web, 'apps/web/.next/static'));
if (fs.existsSync(path.join(root, 'apps/web/public'))) copy(path.join(root, 'apps/web/public'), path.join(web, 'apps/web/public'));

console.log('==> bundle ready:', out);
