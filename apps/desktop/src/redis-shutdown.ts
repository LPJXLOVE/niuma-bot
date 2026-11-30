import net from 'node:net';

/**
 * 让内置 Redis 正常关闭：发 SHUTDOWN 命令，它会把数据写盘（AOF / RDB）后自己退出。
 *
 * 为什么不用信号：Windows 上 redis-server.exe 是控制台程序，没有 SIGTERM，taskkill 只能 /F 强制结束，
 * 最近约 1 秒写入的队列数据可能丢失。发命令三个平台都一样。
 *
 * 返回 true：Redis 接受了关闭请求（关闭成功时 Redis 不回复，直接断开连接）。
 * 返回 false：连不上、回了错误、或超时——调用方应该退回强制结束。
 */
export function redisShutdown(port: number, timeoutMs = 5000): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = net.createConnection({ host: '127.0.0.1', port });
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.destroy();
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    sock.once('connect', () => sock.write('*1\r\n$8\r\nSHUTDOWN\r\n'));
    // 关闭失败时 Redis 会回一行错误（-ERR …，比如写 RDB 失败），成功时不回复
    sock.on('data', (d) => {
      if (d.toString('utf8').startsWith('-')) finish(false);
    });
    sock.once('error', () => finish(false));
    sock.once('close', () => finish(true));
  });
}
