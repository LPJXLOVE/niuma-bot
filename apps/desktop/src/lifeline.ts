/**
 * 桌面端异常退出（崩溃、被任务管理器 / kill -9 结束）时，让它拉起的本机服务跟着退出，
 * 不留下占着端口的孤儿进程（否则下次打开会提示端口被占用，要用户手动结束）。
 *
 * 原理：桌面端用管道连着每个服务的 stdin，桌面端一没，管道就断了（stdin 收到 end）。
 * 两种用法：
 * - 预加载：`node -r lifeline.js server.js`（API、Worker、网页）——stdin 断了就退出
 * - 包一层：`node lifeline.js --wrap <程序> [参数…]`（Redis 这类不是 Node 的程序）——stdin 断了就结束被包的程序再退出
 * Postgres 有专门的看护进程（pg-supervisor.ts），要正常关库，不走这里。
 */
import { spawn, spawnSync } from 'node:child_process';
import { redisShutdown } from './redis-shutdown.js';

function onParentGone(fn: () => void) {
  process.stdin.on('end', fn);
  process.stdin.on('error', fn);
  process.stdin.resume();
}

const wrapAt = process.argv.indexOf('--wrap');
if (wrapAt !== -1 && process.argv[1] && /lifeline(\.js)?$/.test(process.argv[1])) {
  const [cmd, ...args] = process.argv.slice(wrapAt + 1);
  if (!cmd) {
    console.error('用法：lifeline --wrap <程序> [参数…]');
    process.exit(2);
  }
  const child = spawn(cmd, args, { stdio: ['ignore', 'inherit', 'inherit'], windowsHide: true });
  const force = () => {
    if (process.platform === 'win32' && child.pid) spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
    else child.kill('SIGTERM');
    setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // 已经退出
      }
      process.exit(0);
    }, 3000).unref();
  };
  // 包的是内置 Redis 时（NIUMA_REDIS_PORT）：先发 SHUTDOWN 让它写盘后自己退出，10 秒没退出再强制结束
  const redisPort = Number(process.env.NIUMA_REDIS_PORT) || 0;
  let stopping = false;
  const kill = () => {
    if (child.exitCode !== null) return process.exit(0);
    if (stopping) return;
    stopping = true;
    if (!redisPort) return force();
    void redisShutdown(redisPort).then((ok) => {
      if (!ok) return force();
      setTimeout(force, 10000).unref();
    });
  };
  child.on('error', (err) => {
    console.error(`启动失败：${err.message}`);
    process.exit(1);
  });
  child.on('exit', (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
  onParentGone(kill);
  for (const sig of ['SIGTERM', 'SIGINT', 'SIGBREAK'] as const) process.on(sig, kill);
} else if (process.env.NIUMA_LIFELINE === '1') {
  // 预加载模式：桌面端没了就退出
  onParentGone(() => process.exit(0));
}
