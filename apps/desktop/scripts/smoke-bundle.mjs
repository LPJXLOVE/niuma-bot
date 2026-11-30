// 单机版冒烟测试：用和安装包完全相同的方式（LocalServiceManager + Electron 自带的 Node）拉起内置的
// Postgres、Redis、API、Worker、网页，确认都能就绪、接口能访问，再全部停掉。数据放在临时目录，跑完删除。
//
// 测打包前的 bundle/：
//   npm run build && ELECTRON_RUN_AS_NODE=1 npx electron scripts/smoke-bundle.mjs
// 测已经打好的安装包（用安装包自己的 Electron 和 Resources/bundle，签名、架构问题都能暴露出来）：
//   ELECTRON_RUN_AS_NODE=1 "release/mac-arm64/Niuma Bot.app/Contents/MacOS/Niuma Bot" scripts/smoke-bundle.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const ls = require(path.join(here, '..', 'dist', 'local-services.js'));

if (!process.versions.electron) {
  console.error('请用 Electron 运行（ELECTRON_RUN_AS_NODE=1 npx electron scripts/smoke-bundle.mjs）：内置服务就是用 Electron 自带的 Node 跑的');
  process.exit(2);
}
const bundle = ls.findBundle();
if (!bundle || !bundle.postgres || !bundle.redis) {
  console.error('没有找到完整的内置服务（server / web / Postgres / Redis）。先执行 npm run bundle -w @openbot/desktop');
  process.exit(2);
}
console.log('bundle:', bundle.server);

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'niuma-smoke-'));
ls.setUserDataDir(userData);
const ports = ls.appPorts('', 'prod');

const logs = [];
const manager = new ls.LocalServiceManager({
  onStateChange: () => {},
  onLog: (e) => logs.push(`[${e.service}] ${e.line}`),
});

let failed = null;
try {
  const conflicts = await ls.checkPortConflicts(new Set(), ports);
  if (conflicts.length) throw new Error(`端口被占用：${conflicts.map((c) => `${c.port}${c.command ? `（${c.command}）` : ''}`).join('、')}`);

  const started = manager.startAll('', 'prod');
  if (!started.ok) throw new Error(started.error);
  const ready = await manager.waitUntilReady(180000);
  if (!ready.ok) throw new Error(ready.error);

  // Worker 没有端口，「就绪」只是活过了 1.8 秒：多等一会儿，确认它连上数据库和队列后没有崩
  await new Promise((r) => setTimeout(r, 5000));
  const bad = manager.getStates().filter((s) => s.status !== 'running');
  if (bad.length) throw new Error(`没有全部就绪：${bad.map((s) => `${s.name}=${s.status}${s.lastError ? `（${s.lastError}）` : ''}`).join('，')}`);

  const health = await fetch(`http://127.0.0.1:${ports.api}/api/health`);
  if (!health.ok) throw new Error(`/api/health 返回 ${health.status}`);
  // 刚初始化的库：应该提示创建管理员，说明迁移跑完了
  const state = await (await fetch(`http://127.0.0.1:${ports.api}/api/auth/state`)).json();
  console.log('auth state:', JSON.stringify(state));
  const web = await fetch(`http://127.0.0.1:${ports.web}/`);
  if (web.status >= 500) throw new Error(`网页返回 ${web.status}`);
  // 跨域：网页的来源要被 API 接受，否则打开后所有请求都会失败
  const cors = await fetch(`http://127.0.0.1:${ports.api}/api/auth/state`, { headers: { Origin: `http://localhost:${ports.web}` } });
  const allow = cors.headers.get('access-control-allow-origin');
  if (allow !== `http://localhost:${ports.web}`) throw new Error(`API 不接受网页的来源（access-control-allow-origin=${allow}）`);
  // 建管理员并登录，把设置中心等主要页面会读的接口都请求一遍：
  // 迁移漏了表（比如 mobile_devices）时，只有真正查这张表的接口才会 500，健康检查发现不了
  const setup = await fetch(`http://127.0.0.1:${ports.api}/api/auth/setup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'smoke@example.com', password: 'smoke-test-password' }),
  });
  if (!setup.ok) throw new Error(`创建管理员失败：${setup.status} ${await setup.text()}`);
  const cookie = setup.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
  const READ_ENDPOINTS = [
    '/api/bots', '/api/bots/overview', '/api/groups', '/api/inbox', '/api/artifacts', '/api/routines', '/api/templates',
    '/api/providers', '/api/provider-presets', '/api/connectors', '/api/factories', '/api/secrets', '/api/team-memories',
    '/api/teams/current', '/api/teams/current/members', '/api/settings/limits',
    '/api/mobile/status', '/api/sandbox/status', '/api/telegram', '/api/feishu', '/api/slack',
  ];
  const broken = [];
  for (const ep of READ_ENDPOINTS) {
    const r = await fetch(`http://127.0.0.1:${ports.api}${ep}`, { headers: { cookie } });
    if (r.status >= 500 || r.status === 401) broken.push(`${ep} → ${r.status} ${(await r.text()).slice(0, 200)}`);
  }
  if (broken.length) throw new Error(`这些接口出错：\n${broken.join('\n')}`);
  console.log(`登录后 ${READ_ENDPOINTS.length} 个接口都正常`);

  console.log(`OK：API :${ports.api}、网页 :${ports.web}、Worker、Postgres、Redis 都已就绪`);
} catch (err) {
  failed = err;
} finally {
  await manager.stopAll();
  fs.rmSync(userData, { recursive: true, force: true });
}

if (failed) {
  console.error('\n冒烟测试失败：', failed.message);
  console.error('\n最近的日志：\n' + logs.slice(-60).join('\n'));
  process.exit(1);
}
process.exit(0);
