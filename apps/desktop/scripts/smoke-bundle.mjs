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
// CI 会把应用复制到仓库外再测（见 desktop-release.yml）：确认用的确实是那一份，没有退回到仓库里的 bundle/
const expectUnder = process.env.SMOKE_BUNDLE_UNDER;
if (expectUnder && !path.resolve(bundle.server).toLowerCase().startsWith(path.resolve(expectUnder).toLowerCase())) {
  console.error(`测的不是 ${expectUnder} 下的安装包，而是 ${bundle.server}`);
  process.exit(2);
}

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

  // 数据库端口通了不代表看护进程正常：它要是卡在 pg_ctl start 里（Windows 上出现过），就收不到停止请求、关不了库
  if (process.env.NIUMA_PG_SUPERVISOR !== '0' || process.platform === 'win32') {
    const t0 = Date.now();
    while (!logs.some((l) => l.includes('pg_ctl start 完成')) && Date.now() - t0 < 15000) await new Promise((r) => setTimeout(r, 300));
    const line = logs.find((l) => l.includes('pg_ctl start 完成'));
    if (!line) throw new Error('数据库已经能连上，但看护进程 15 秒内没有报告 pg_ctl start 完成：它卡住了，之后会收不到停止请求');
    console.log(line);
  }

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
  const stopStarted = Date.now();
  await manager.stopAll();
  const stopMs = Date.now() - stopStarted;
  // 停完以后端口必须都释放：留下的进程会让用户下次打开时提示端口被占用（Windows 上数据库是 pg_ctl 启动的，最容易漏）
  const left = [];
  for (const port of [ports.web, ports.api, ls.EMBEDDED_PG_PORT, ls.EMBEDDED_REDIS_PORT]) if (await ls.probeTcp('127.0.0.1', port, 400)) left.push(port);
  // 关库的过程每次都打印出来，CI 日志里能看到是正常关闭还是强制结束的
  const pgStop = logs.filter((l) => l.startsWith('[postgres]')).filter((l) => /关闭|停止|pg_ctl|强制|shut|stop/i.test(l)).slice(-12);
  console.log(`停止全部服务用时 ${(stopMs / 1000).toFixed(1)}s；数据库关闭过程：\n${pgStop.map((l) => '  ' + l).join('\n') || '  （无）'}`);
  // Redis 要正常关闭（SHUTDOWN 写盘后自己退出），不能是被强制结束的：Windows 上强制结束会丢最近约 1 秒的队列数据
  const redisStop = logs.filter((l) => l.startsWith('[redis]')).filter((l) => /ready to exit|Saving|SHUTDOWN|强制|已停止|异常退出|stop/i.test(l)).slice(-6);
  console.log(`Redis 关闭过程：\n${redisStop.map((l) => '  ' + l).join('\n') || '  （无）'}`);
  const redisGraceful = logs.some((l) => l.startsWith('[redis]') && /ready to exit/i.test(l)) && logs.some((l) => l === '[redis] 已停止 (code 0)');
  if (!redisGraceful && !failed) failed = new Error('Redis 不是正常关闭的（没有看到 "ready to exit" 或退出码不是 0），说明 SHUTDOWN 没生效、退回了强制结束');
  if (left.length && !failed) failed = new Error(`停止后这些端口还被占用：${left.join('、')}`);
  if (stopMs > 30000 && !failed) failed = new Error(`停止全部服务用了 ${(stopMs / 1000).toFixed(1)}s，说明有服务没能正常停下（看上面的关闭过程）`);
  try {
    fs.rmSync(userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  } catch (err) {
    if (!failed) failed = new Error(`删除临时数据目录失败（文件还被占用，说明有进程没退出）：${err.message}`);
  }
}

if (failed) {
  console.error('\n冒烟测试失败：', failed.message);
  console.error('\n最近的日志：\n' + logs.slice(-60).join('\n'));
  process.exit(1);
}
process.exit(0);
