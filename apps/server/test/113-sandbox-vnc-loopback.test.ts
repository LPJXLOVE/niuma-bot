/**
 * 云电脑里 Bot 连不上本机的 VNC（5900）和远程画面转发（6080）。
 *
 * 为什么：iptables 放行了回环，Bot 的命令能直连 127.0.0.1:5900；VNC 只有 8 位密码，猜中就能看屏幕、绕过审批操作浏览器。
 * 和服务端建容器一样带 NET_ADMIN（出口规则只在这时生效）；没有 Docker、镜像不支持隔离或出口没强制就跳过。
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { after, before, describe, it } from 'node:test';

const IMAGE = process.env.SANDBOX_IMAGE || 'niumabot-sandbox:latest';
const NAME = `openbot-vnc-test-${randomBytes(4).toString('hex')}`;
const TOKEN = randomBytes(12).toString('hex');
let base = '';
let ready = false;

const sh = (...args: string[]) => execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
async function call(route: string, body: any = {}) {
  const res = await fetch(base + route, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` }, body: JSON.stringify(body), signal: AbortSignal.timeout(60_000) });
  return (await res.json()) as any;
}
/** 以 Bot 身份连本机端口：能连上输出 open，被拒输出 closed */
const probe = (port: number) =>
  call('/exec', { as: 'bot_vncprobe', command: `node -e "const s=require('net').connect(${port},'127.0.0.1');s.on('connect',()=>{console.log('open');process.exit(0)});s.on('error',()=>{console.log('closed');process.exit(0)});setTimeout(()=>{console.log('closed');process.exit(0)},3000)"` });

describe('云电脑：Bot 连不上本机 VNC', () => {
  before(async () => {
    try {
      sh('image', 'inspect', IMAGE);
      sh('run', '-d', '--init', '--cap-add', 'NET_ADMIN', '--name', NAME, '-e', `SANDBOX_TOKEN=${TOKEN}`, '-p', '127.0.0.1::7070', '-p', '127.0.0.1::6080', IMAGE);
      base = `http://127.0.0.1:${sh('port', NAME, '7070/tcp').split('\n')[0].split(':').pop()}`;
      for (let i = 0; i < 60 && !ready; i++) {
        try {
          const h = await call('/health');
          ready = h.isolation === true && h.egress === 'enforced';
          if (!ready && i > 3) break;
        } catch {}
        if (!ready) await new Promise((r) => setTimeout(r, 500));
      }
      // VNC 要等 x11vnc 起来，否则「连不上」可能只是还没启动
      for (let i = 0; i < 40 && ready; i++) {
        // 镜像里没有 ss/netstat；用 pwuser（不受 Bot 出口规则限制）探一下端口
        try { sh('exec', '-u', 'pwuser', NAME, 'bash', '-c', 'exec 3<>/dev/tcp/127.0.0.1/5900'); break; } catch {}
        await new Promise((r) => setTimeout(r, 500));
      }
    } catch {
      ready = false;
    }
  });
  after(() => {
    try { sh('rm', '-f', NAME); } catch {}
  });
  const t = (name: string, fn: () => Promise<void>) => it(name, async (ctx) => { if (!ready) return ctx.skip('没有 Docker，或镜像不支持隔离 / 出口没强制'); await fn(); });

  t('Bot 连不上 5900（VNC）和 6080（远程画面转发）', async () => {
    assert.equal((await probe(5900)).stdout.trim(), 'closed', 'Bot 不应连上 VNC');
    assert.equal((await probe(6080)).stdout.trim(), 'closed', 'Bot 不应连上 websockify');
  });

  t('Bot 仍然能连出口代理（回环的其他端口照常）', async () => {
    assert.equal((await probe(7071)).stdout.trim(), 'open');
  });

  t('容器外面仍然能连远程画面（服务端转发走的就是这条路）', async () => {
    const port = Number(sh('port', NAME, '6080/tcp').split('\n')[0].split(':').pop());
    const { connect } = await import('node:net');
    const res = await new Promise<string>((r) => {
      const s = connect(port, '127.0.0.1');
      s.on('connect', () => { s.destroy(); r('open'); });
      s.on('error', () => r('closed'));
    });
    assert.equal(res, 'open');
  });
});
