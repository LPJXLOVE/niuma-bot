/**
 * 云电脑里 Bot 之间的隔离（同一个容器，每个 Bot 一个 Linux 用户）。
 * 直接起一个沙箱容器测，不依赖 API 和数据库；没有 Docker 或镜像是旧版（不支持隔离）就跳过。
 * 镜像：SANDBOX_IMAGE（默认 niumabot-sandbox:latest）。
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { after, before, describe, it } from 'node:test';

const IMAGE = process.env.SANDBOX_IMAGE || 'niumabot-sandbox:latest';
const NAME = `openbot-iso-test-${randomBytes(4).toString('hex')}`;
const TOKEN = randomBytes(12).toString('hex');
let base = '';
let ready = false;

const sh = (...args: string[]) => execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
async function call(route: string, body: any = {}) {
  const res = await fetch(base + route, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` }, body: JSON.stringify(body), signal: AbortSignal.timeout(60_000) });
  const j: any = await res.json();
  return { ok: res.ok, ...j };
}
const run = (as: string | undefined, command: string, extra: any = {}) => call('/exec', { command, ...(as ? { as } : {}), ...extra });
const A = 'bot_aaaaaaaa';
const B = 'bot_bbbbbbbb';

describe('云电脑：Bot 之间的隔离', () => {
  before(async () => {
    try {
      sh('image', 'inspect', IMAGE);
      sh('run', '-d', '--init', '--name', NAME, '-e', `SANDBOX_TOKEN=${TOKEN}`, '-p', '127.0.0.1::7070', IMAGE);
      const port = sh('port', NAME, '7070/tcp').split(':').pop();
      base = `http://127.0.0.1:${port}`;
      for (let i = 0; i < 60 && !ready; i++) {
        try { ready = (await call('/health')).isolation === true; if (!ready && i > 3) break; } catch {}
        if (!ready) await new Promise((r) => setTimeout(r, 500));
      }
    } catch {
      ready = false;
    }
  });
  after(() => {
    try { sh('rm', '-f', NAME); } catch {}
  });
  const t = (name: string, fn: () => Promise<void>) => it(name, async (ctx) => { if (!ready) return ctx.skip('没有 Docker，或镜像不支持隔离'); await fn(); });

  t('每个 Bot 是不同的用户，私有目录归自己', async () => {
    const a = await run(A, 'id -u; echo $HOME; echo $OPENBOT_PRIVATE_DIR');
    const b = await run(B, 'id -u');
    const [ua, home, priv] = a.stdout.trim().split('\n');
    assert.ok(Number(ua) >= 20000);
    assert.notEqual(ua, b.stdout.trim());
    assert.equal(priv, '/workspace/.bots/bot_aaaaaaaa');
    assert.equal(home, '/workspace/.bots/bot_aaaaaaaa/home');
    // 同一个 Bot 每次拿到同一个用户
    assert.equal((await run(A, 'id -u')).stdout.trim(), ua);
  });

  t('Bot 读不到别人的私有目录（命令和文件接口都一样）', async () => {
    await run(A, 'echo secret-A > $OPENBOT_PRIVATE_DIR/memory/note.md');
    assert.match((await run(A, 'cat $OPENBOT_PRIVATE_DIR/memory/note.md')).stdout, /secret-A/);
    const peek = await run(B, 'cat /workspace/.bots/bot_aaaaaaaa/memory/note.md');
    assert.notEqual(peek.exitCode, 0);
    assert.match(peek.stderr, /Permission denied/);
    assert.notEqual((await run(B, 'ls /workspace/.bots/bot_aaaaaaaa')).exitCode, 0);
    assert.notEqual((await run(B, 'ls /workspace/.bots/')).exitCode, 0, '列不出有哪些 Bot');
    const viaFs = await call('/fs/read', { path: '/workspace/.bots/bot_aaaaaaaa/memory/note.md', as: B });
    assert.equal(viaFs.ok, false);
    assert.match(viaFs.error, /没有权限/);
    assert.equal((await call('/fs/read', { path: '/workspace/.bots/bot_aaaaaaaa/memory/note.md', as: A })).content.trim(), 'secret-A');
    // 站进别人的目录也不行
    assert.notEqual((await run(B, 'ls', { cwd: '/workspace/.bots/bot_aaaaaaaa/home' })).exitCode, 0);
  });

  t('符号链接绕不过去', async () => {
    await run(B, 'ln -sf /workspace/.bots/bot_aaaaaaaa/memory/note.md /workspace/link-to-a.md');
    assert.notEqual((await run(B, 'cat /workspace/link-to-a.md')).exitCode, 0);
    assert.equal((await call('/fs/read', { path: '/workspace/link-to-a.md', as: B })).ok, false);
  });

  t('共享区：Bot 之间可以交接和修改文件', async () => {
    await run(A, 'echo from-a > /workspace/shared-note.txt');
    assert.match((await run(B, 'cat /workspace/shared-note.txt')).stdout, /from-a/);
    assert.equal((await run(B, 'echo from-b >> /workspace/shared-note.txt')).exitCode, 0, '组可写');
    assert.match((await run(A, 'cat /workspace/shared-note.txt')).stdout, /from-b/);
    const w = await call('/fs/write', { path: '/workspace/via-fs.txt', content: 'hi', as: A });
    assert.equal(w.bytes, 2);
    assert.equal((await call('/fs/read', { path: '/workspace/via-fs.txt', as: B })).content, 'hi');
    const list = await call('/fs/list', { path: '/workspace', as: B });
    assert.ok(!list.items.some((i: any) => i.name === '.bots' || i.name === '.browser-profile'), '列表里不显示内部目录');
  });

  t('已经有数据的旧工作区：启动时迁移，Bot 能往已有的目录里写，符号链接指向的系统文件不被改动', async () => {
    // 造一个旧卷的样子：文件归 pwuser:pwuser、目录 755、文件 644、没有迁移标记（真实的开发环境就是这样，新建的空卷测不出来）
    sh('exec', NAME, 'bash', '-c', 'rm -f /workspace/.bots/.layout-v3; mkdir -p /workspace/legacy/sub; echo old > /workspace/legacy/a.txt; ln -sf /etc/hostname /workspace/legacy/link; chgrp -R pwuser /workspace/legacy; chmod -R go-w /workspace/legacy; chmod g-s /workspace/legacy /workspace/legacy/sub');
    assert.notEqual((await run(B, 'echo x > /workspace/legacy/b.txt')).exitCode, 0, '迁移之前 Bot 写不进旧目录（就是用户遇到的问题）');
    const groupBefore = sh('exec', NAME, 'stat', '-c', '%G', '/etc/hostname');
    sh('restart', NAME);
    base = `http://127.0.0.1:${sh('port', NAME, '7070/tcp').split('\n')[0].split(':').pop()}`;
    let up = false;
    for (let i = 0; i < 80 && !up; i++) {
      try { up = (await call('/health')).isolation === true; } catch {}
      if (!up) await new Promise((r) => setTimeout(r, 500));
    }
    assert.ok(up, '重启后守护进程起来了');
    const w = await run(B, 'echo b > /workspace/legacy/b.txt && echo more >> /workspace/legacy/a.txt && mkdir /workspace/legacy/sub/new && echo c > /workspace/legacy/sub/new/c.txt');
    assert.equal(w.exitCode, 0, `迁移之后 Bot 能写旧目录：${w.stderr}`);
    assert.equal((await run(A, 'cat /workspace/legacy/a.txt')).stdout.trim(), 'old\nmore');
    assert.equal(sh('exec', NAME, 'stat', '-c', '%G', '/etc/hostname'), groupBefore, '符号链接指向的系统文件的组没有被改');
    assert.match(sh('exec', NAME, 'bash', '-c', 'ls /workspace/.bots/.layout-v3 2>&1'), /layout-v3/, '迁移成功才写完成标记');
  });

  t('共享区里新建的目录，别的 Bot 也能往里写（不管是 Bot 还是服务端建的）', async () => {
    // 甲通过文件接口建的目录，乙往里写
    await call('/fs/write', { path: '/workspace/by-a/a.txt', content: 'a', as: A });
    assert.equal((await call('/fs/write', { path: '/workspace/by-a/b.txt', content: 'b', as: B })).bytes, 1);
    // 命令建的目录
    await run(A, 'mkdir -p /workspace/by-cmd && echo a > /workspace/by-cmd/a.txt');
    assert.equal((await run(B, 'echo b > /workspace/by-cmd/b.txt')).exitCode, 0);
    // 服务端（不带 as）建的目录和文件：Bot 能读也能往里写、能改文件
    await call('/fs/write', { path: '/workspace/by-server/s.txt', content: 's' });
    assert.equal((await call('/fs/write', { path: '/workspace/by-server/a.txt', content: 'a', as: A })).bytes, 1);
    assert.equal((await run(B, 'echo more >> /workspace/by-server/s.txt')).exitCode, 0);
  });

  t('共享项目目录：Bot 解压或搬入 0700/0600 文件后自动修复为同团队可读写（不影响 .bots 私有隔离）', async () => {
    const prep = await run(A, 'mkdir -p /workspace/projects/demo/ref && echo ref-doc > /workspace/projects/demo/ref/guide.md && chmod 700 /workspace/projects/demo/ref && chmod 600 /workspace/projects/demo/ref/guide.md');
    assert.equal(prep.exitCode, 0, prep.stderr);
    const readByB = await run(B, 'cat /workspace/projects/demo/ref/guide.md && echo by-b >> /workspace/projects/demo/ref/guide.md');
    assert.equal(readByB.exitCode, 0, `Bot B 应可读可写共享项目目录：${readByB.stderr}`);
    assert.match(readByB.stdout, /ref-doc/);
    // 私有目录仍严格隔离
    assert.notEqual((await run(B, 'cat /workspace/.bots/bot_aaaaaaaa/memory/note.md')).exitCode, 0);
  });

  t('服务端（不带 as）读得到 Bot 的私有目录；Bot 读不到浏览器登录状态', async () => {
    assert.equal((await call('/fs/read', { path: '/workspace/.bots/bot_aaaaaaaa/memory/note.md' })).content.trim(), 'secret-A');
    await run(undefined, 'mkdir -p /workspace/.browser-profile && echo cookie > /workspace/.browser-profile/Cookies && chmod 700 /workspace/.browser-profile');
    assert.notEqual((await run(A, 'cat /workspace/.browser-profile/Cookies')).exitCode, 0);
  });

  t('服务端以 Bot 的身份读文件（交接、取回、参考图）：别人的私有目录、符号链接都读不到', async () => {
    await run(A, 'echo only-a > $OPENBOT_PRIVATE_DIR/memory/own.txt; ln -sf $OPENBOT_PRIVATE_DIR/memory/own.txt /workspace/a-link.txt');
    const raw = (p: string, as: string) => fetch(`${base}/fs/raw?path=${encodeURIComponent(p)}&as=${as}`, { headers: { authorization: `Bearer ${TOKEN}` } });
    const own = '/workspace/.bots/bot_aaaaaaaa/memory/own.txt';
    const okRes = await raw(own, A);
    assert.equal(okRes.status, 200);
    assert.match(await okRes.text(), /only-a/);
    assert.equal((await raw(own, B)).status, 403, '乙读甲的私有文件');
    assert.equal((await raw('/workspace/a-link.txt', B)).status, 403, '共享区里指向甲私有文件的符号链接，乙也读不到');
    assert.equal((await raw('/workspace/nope.txt', A)).status, 404);
    // 服务端自己读（用户在界面里看文件）不受限制
    const sys = await fetch(`${base}/fs/raw?path=${encodeURIComponent(own)}`, { headers: { authorization: `Bearer ${TOKEN}` } });
    assert.equal(sys.status, 200);
  });

  t('浏览器是 pwuser，不能被借去读或上传别的 Bot 的私有文件', async () => {
    const other = 'file:///workspace/.bots/bot_aaaaaaaa/memory/own.txt';
    const denied = await call('/browser', { action: 'navigate', url: other, owner: B });
    assert.equal(denied.ok, false);
    assert.match(denied.error, /不能访问别的 Bot 的私有目录/);
    assert.match((await call('/browser', { action: 'navigate', url: `view-source:${other}`, owner: B })).error, /不能访问别的 Bot 的私有目录/);
    const profile = await call('/browser', { action: 'navigate', url: 'file:///workspace/.browser-profile/Cookies', owner: B });
    assert.match(profile.error, /登录状态目录/);
    // 上传：路径检查在找页面元素之前
    const up = await call('/browser', { action: 'upload', ref: '1', paths: ['/workspace/.bots/bot_aaaaaaaa/memory/own.txt'], owner: B });
    assert.match(up.error, /不能访问别的 Bot 的私有目录/);
    // 自己的私有目录可以
    const mine = await call('/browser', { action: 'navigate', url: other, owner: A });
    assert.ok(mine.ok !== false, JSON.stringify(mine).slice(0, 200));
    assert.match(JSON.stringify(mine), /only-a/);
  });

  t('Bot 没有 sudo，拿不到守护进程令牌，连不上屏幕', async () => {
    assert.notEqual((await run(A, 'sudo -n true')).exitCode, 0);
    assert.notEqual((await run(A, 'sudo -n /opt/openbot/run-as exec 0 / id')).exitCode, 0);
    const leak = await run(A, `grep -l ${TOKEN} /proc/[0-9]*/environ 2>/dev/null | head -1; echo "env:$SANDBOX_TOKEN:$DISPLAY:$XAUTHORITY"`);
    assert.equal(leak.stdout.trim(), 'env:::');
    assert.notEqual((await run(A, 'cat /home/pwuser/.Xauthority')).exitCode, 0);
    assert.notEqual((await run(A, 'echo x > /opt/openbot/daemon.mjs')).exitCode, 0);
  });

  t('停止一次运行时，它启动的后台进程也会被结束', async () => {
    await run(A, 'nohup sleep 301 >/dev/null 2>&1 &', { tag: 'run_x' });
    assert.match((await run(A, 'pgrep -x -u $(id -u) sleep || true')).stdout, /\d+/, '后台进程还在');
    await call('/exec/kill', { tag: 'run_x' });
    await new Promise((r) => setTimeout(r, 500));
    assert.equal((await run(A, 'pgrep -x -u $(id -u) sleep || true')).stdout.trim(), '', '已结束');
  });
});
