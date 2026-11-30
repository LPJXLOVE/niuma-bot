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

const out = (r: ReturnType<typeof pgctl>) => `退出码 ${r.status ?? r.signal ?? r.error?.message}：${`${r.stdout ?? ''}${r.stderr ?? ''}`.trim().slice(-400)}`;
const running = () => pgctl(['status'], 5000).status === 0;

/** postmaster.pid 第一行是主进程号 */
function postmasterPid(): number | null {
  try {
    const pid = Number(fs.readFileSync(path.join(dataDir, 'postmaster.pid'), 'utf8').split(/\r?\n/)[0]);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

/** 最后的办法：直接结束数据库主进程（连同它的子进程），下次启动会做崩溃恢复 */
function killPostmaster(): void {
  const pid = postmasterPid();
  if (!pid) return;
  console.log(`强制结束数据库进程 ${pid}`);
  if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true });
  else {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // 已经退出
    }
  }
}

let stopping = false;
function stopAndExit(code: number) {
  if (stopping) return;
  stopping = true;
  clearInterval(statusTimer);
  pumpLog();
  console.log('正在关闭数据库（pg_ctl stop -m fast）');
  // 总用时要比桌面端等待看护进程退出的时间（local-services.ts 里 45 秒）短，否则桌面端会先把看护进程结束掉
  const fast = pgctl(['stop', '-m', 'fast', '-w', '-t', '15'], 20000);
  console.log(`pg_ctl stop -m fast ${out(fast)}`);
  if (running()) {
    // fast 停不下来（比如有连接卡住）：立即关闭，下次启动会做崩溃恢复
    const imm = pgctl(['stop', '-m', 'immediate', '-w', '-t', '8'], 12000);
    console.log(`pg_ctl stop -m immediate ${out(imm)}`);
  }
  if (running()) killPostmaster();
  pumpLog();
  process.exit(code);
}

let statusTimer: NodeJS.Timeout | undefined;

// 已经在运行（上次应用异常退出，看护进程没来得及关）：先关掉再按本次的参数启动
if (pgctl(['status'], 5000).status === 0) {
  console.log('发现上次没有关掉的数据库，先关闭');
  console.log(`pg_ctl stop -m fast ${out(pgctl(['stop', '-m', 'fast', '-w', '-t', '15'], 20000))}`);
  if (running()) killPostmaster();
}

try {
  logPos = fs.statSync(logFile).size; // 只转发本次启动之后的日志
} catch {
  logPos = 0;
}
// pg_ctl start 的输出写到临时文件，不能用管道：Windows 上 pg_ctl 启动的 postgres 会继承 pg_ctl 的输出句柄，
// 管道一直不关，spawnSync 就一直等到超时（第一版就是这样：看护进程卡在这里，收不到停止请求，数据库停不下来）。
// 继承文件句柄没有这个问题，pg_ctl 一退出 spawnSync 就返回。
const startOut = `${logFile}.pg_ctl-start`;
const fd = fs.openSync(startOut, 'w');
const startedAt = Date.now();
const start = spawnSync(pgCtl, ['-D', dataDir, 'start', '-w', '-t', '60', '-l', logFile, '-o', `-p ${port} -c listen_addresses=127.0.0.1`], {
  stdio: ['ignore', fd, fd],
  timeout: 90000,
  windowsHide: true,
});
fs.closeSync(fd);
const startText = (() => {
  try {
    return fs.readFileSync(startOut, 'utf8').trim();
  } catch {
    return '';
  }
})();
pumpLog();
if (start.status !== 0) {
  console.error(`pg_ctl start 失败（退出码 ${start.status ?? start.signal ?? start.error?.message}）：${startText.slice(-400)}`);
  process.exit(1);
}
console.log(`pg_ctl start 完成，用时 ${((Date.now() - startedAt) / 1000).toFixed(1)}s`);

const logTimer = setInterval(pumpLog, 500);
// 数据库自己停了（崩溃、被结束）：看护进程跟着退出，桌面端据此显示「异常退出」
statusTimer = setInterval(() => {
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
