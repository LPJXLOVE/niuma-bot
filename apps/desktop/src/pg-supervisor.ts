/**
 * Windows 上内置 Postgres 的看护进程（由 LocalServiceManager 用 Electron 自带的 Node 启动）。
 *
 * 为什么不直接运行 postgres.exe：Windows 上 Postgres 拒绝在「管理员权限」下运行
 * （以管理员身份打开应用、关了 UAC、CI 机器都是这种情况），pg_ctl 会先降权再启动它。
 * 但 pg_ctl start 启动完就退出了，桌面端没法像 macOS / Linux 那样盯着一个子进程。
 * 所以由这个看护进程：pg_ctl start → 把数据库日志转到 stdout → 数据库停了就跟着退出；
 * 桌面端关掉 stdin（应用退出、崩溃）或发来 stop 时，先 pg_ctl stop 正常关库再退出。
 *
 * 用法：pg-supervisor <postgres 目录> <数据目录> <端口> <日志文件>
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const [pgDir, dataDir, port, logFile] = process.argv.slice(2);
if (!pgDir || !dataDir || !port || !logFile) {
  console.error('用法：pg-supervisor <postgres 目录> <数据目录> <端口> <日志文件>');
  process.exit(2);
}
const pgCtl = path.join(pgDir, 'bin', process.platform === 'win32' ? 'pg_ctl.exe' : 'pg_ctl');

function pgctl(args: string[], timeoutMs: number) {
  return spawnSync(pgCtl, ['-D', dataDir, ...args], { encoding: 'utf8', timeout: timeoutMs, windowsHide: true });
}

// 把日志文件新增的内容转到 stdout（桌面端的「查看日志」就能看到）
let logPos = 0;
function pumpLog() {
  try {
    const size = fs.statSync(logFile).size;
    if (size < logPos) logPos = 0; // 被截断了
    if (size > logPos) {
      const fd = fs.openSync(logFile, 'r');
      const buf = Buffer.alloc(size - logPos);
      fs.readSync(fd, buf, 0, buf.length, logPos);
      fs.closeSync(fd);
      logPos = size;
      process.stdout.write(buf);
    }
  } catch {
    // 日志文件还没生成
  }
}

let stopping = false;
function stopAndExit(code: number) {
  if (stopping) return;
  stopping = true;
  pumpLog();
  const r = pgctl(['stop', '-m', 'fast', '-w', '-t', '20'], 30000);
  if (r.status !== 0 && pgctl(['status'], 5000).status === 0) {
    // fast 停不下来（比如有连接卡住）：立即关闭，下次启动会做崩溃恢复
    pgctl(['stop', '-m', 'immediate', '-w', '-t', '10'], 15000);
  }
  pumpLog();
  process.exit(code);
}

// 已经在运行（上次应用异常退出，看护进程没来得及关）：先关掉再按本次的参数启动
if (pgctl(['status'], 5000).status === 0) {
  console.log('发现上次没有关掉的数据库，先关闭');
  pgctl(['stop', '-m', 'fast', '-w', '-t', '20'], 30000);
}

try {
  logPos = fs.statSync(logFile).size; // 只转发本次启动之后的日志
} catch {
  logPos = 0;
}
const start = pgctl(['start', '-w', '-t', '60', '-l', logFile, '-o', `-p ${port} -c listen_addresses=127.0.0.1`], 90000);
pumpLog();
if (start.status !== 0) {
  console.error(`pg_ctl start 失败（退出码 ${start.status}）：${(start.stderr || start.stdout || String(start.error ?? '')).trim()}`);
  process.exit(1);
}

const logTimer = setInterval(pumpLog, 500);
// 数据库自己停了（崩溃、被结束）：看护进程跟着退出，桌面端据此显示「异常退出」
const statusTimer = setInterval(() => {
  if (stopping) return;
  if (pgctl(['status'], 5000).status !== 0) {
    clearInterval(logTimer);
    clearInterval(statusTimer);
    pumpLog();
    console.error('数据库进程已退出');
    process.exit(1);
  }
}, 2000);

// 桌面端退出或崩溃时 stdin 会被关闭；也可以显式写一行 stop
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d: string) => {
  if (d.includes('stop')) stopAndExit(0);
});
process.stdin.on('end', () => stopAndExit(0));
for (const sig of ['SIGTERM', 'SIGINT', 'SIGBREAK'] as const) process.on(sig, () => stopAndExit(0));
