import './unit-env.js';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { copyToDir, resolveForModel } from '../src/agent/attachments.js';
import { uploadsDir } from '../src/lib/paths.js';
import { verifyDeliverable } from '../src/lib/artifacts.js';
import { onCloud, readBotFile } from '../src/lib/bot-files.js';
import { botWorkspace, withoutCloudOnly, localList, localRead, localWrite, mapLocalPath, resetWorkspaceCache, workspaceKind } from '../src/lib/workspace.js';

/** 没有云电脑时，模型 Bot 的工作区落在本机工作目录 */
let tmp: string, root: string, outside: string;
const bot = (over: Record<string, unknown> = {}) => ({ id: 'bot_ws', teamId: 'team_ws', engine: 'model', agentConfig: { cwd: root }, ...over }) as any;

before(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), 'openbot-local-ws-'));
  root = path.join(tmp, 'agent');
  outside = path.join(tmp, 'outside');
  await mkdir(root, { recursive: true });
  await mkdir(outside, { recursive: true });
  await writeFile(path.join(outside, 'secret.txt'), 'top secret');
  resetWorkspaceCache(false);
});

after(async () => {
  resetWorkspaceCache();
  await rm(tmp, { recursive: true, force: true });
});

describe('路径映射', () => {
  it('/workspace/… 和相对路径都放进工作目录', () => {
    assert.equal(mapLocalPath(root, '/workspace/images/a.png'), path.join(root, 'images/a.png'));
    assert.equal(mapLocalPath(root, '/workspace'), path.resolve(root));
    assert.equal(mapLocalPath(root, 'notes/x.md'), path.join(root, 'notes/x.md'));
    assert.equal(mapLocalPath(root, path.join(root, 'a.txt')), path.join(root, 'a.txt'));
  });

  it('跳出工作目录的一律拒绝', () => {
    assert.throws(() => mapLocalPath(root, '../outside/secret.txt'), /不在这个 Bot 的工作目录里/);
    assert.throws(() => mapLocalPath(root, '/workspace/../../outside/secret.txt'), /不在/);
    assert.throws(() => mapLocalPath(root, '/etc/passwd'), /不在/);
  });
});

describe('本机读写', () => {
  it('写、读、列目录', async () => {
    const w = await localWrite(root, { path: '/workspace/report/a.md', content: '# 你好\n第二行' });
    assert.equal(w.path, path.join(root, 'report/a.md'));
    const r = await localRead(root, { path: 'report/a.md' });
    assert.equal(r.totalLines, 2);
    assert.match(r.content, /你好/);
    const l = await localList(root, { path: '/workspace/report' });
    assert.deepEqual(l.items.map((i) => i.name), ['a.md']);
  });

  it('base64 写二进制', async () => {
    const w = await localWrite(root, { path: 'images/x.png', content: Buffer.from([1, 2, 3]).toString('base64'), encoding: 'base64' });
    assert.equal(w.bytes, 3);
    assert.deepEqual([...(await readFile(w.path))], [1, 2, 3]);
  });

  it('不能通过软链接读写到工作目录外面', async () => {
    await symlink(outside, path.join(root, 'link-dir'));
    await symlink(path.join(outside, 'secret.txt'), path.join(root, 'link-file'));
    await assert.rejects(localRead(root, { path: 'link-dir/secret.txt' }), /不在/);
    await assert.rejects(localRead(root, { path: 'link-file' }), /不在/);
    await assert.rejects(localWrite(root, { path: 'link-dir/new.txt', content: 'x' }), /不在/);
    await assert.rejects(localWrite(root, { path: 'link-file', content: 'x' }), /不在/);
    assert.equal(await readFile(path.join(outside, 'secret.txt'), 'utf8'), 'top secret');
  });

  it('列目录隐藏点开头的文件', async () => {
    await writeFile(path.join(root, '.hidden'), 'x');
    const l = await localList(root);
    assert.ok(!l.items.some((i) => i.name.startsWith('.')));
  });
});

describe('Bot 工作区', () => {
  it('模型 Bot 没有云电脑时用本机；本机 Agent 始终是云电脑', async () => {
    assert.equal(await workspaceKind(bot()), 'local');
    assert.equal(await workspaceKind(bot({ engine: 'codex' })), 'cloud');
    const ws = await botWorkspace(bot());
    assert.equal(ws.kind, 'local');
    assert.equal(ws.at('images'), path.join(path.resolve(root), 'images'));
    const w = await ws.write({ path: ws.at('images/b.png'), content: Buffer.from('png').toString('base64'), encoding: 'base64' });
    assert.equal((await ws.readBytes(w.path))?.toString(), 'png');
    assert.equal(await ws.readBytes('/workspace/../../outside/secret.txt'), null);
  });

  it('模型 Bot 的本机绝对路径不算云电脑路径', () => {
    assert.equal(onCloud(bot(), '/workspace/a.txt'), true);
    assert.equal(onCloud(bot(), 'a.txt'), true);
    assert.equal(onCloud(bot(), path.join(root, 'a.txt')), false);
    assert.equal(onCloud(bot({ engine: 'codex' }), path.join(root, 'a.txt')), false);
    assert.equal(onCloud(bot({ engine: 'codex' }), '/workspace/a.txt'), true);
  });

  it('发图、交付按本机工作目录找文件', async () => {
    await localWrite(root, { path: 'out/r.txt', content: 'hello' });
    assert.equal((await readBotFile(bot(), '/workspace/out/r.txt'))?.toString(), 'hello');
    assert.equal((await readBotFile(bot(), path.join(root, 'out/r.txt')))?.toString(), 'hello');
    assert.equal(await readBotFile(bot(), path.join(outside, 'secret.txt')), null);

    const v = await verifyDeliverable(bot(), '/workspace/out/r.txt');
    assert.equal(v?.path, path.join(await (await import('node:fs/promises')).realpath(root), 'out/r.txt'));
    assert.equal(v?.size, 5);
    assert.ok(await verifyDeliverable(bot(), 'out/r.txt'));
    assert.equal(await verifyDeliverable(bot(), path.join(outside, 'secret.txt')), null);
  });

  it('附件说明指向本机工作目录', async () => {
    const msgs = await resolveForModel([{ role: 'user', content: [{ type: 'file', data: 'openbot-upload://up_1/' + encodeURIComponent('合同.pdf'), mediaType: 'application/pdf' }] }] as any, { localRoot: root });
    const text = JSON.stringify(msgs[0].content);
    assert.match(text, /工作目录/);
    assert.ok(text.includes(path.join(root, 'uploads', 'up_1', '合同.pdf')));
    assert.ok(!text.includes('云电脑'));
  });
});

describe('没有云电脑时的工具和附件', () => {
  it('拿掉执行命令；没有扩展时连浏览器一起拿掉，文件工具留着', () => {
    const all = Object.fromEntries(['bash', 'request_network_access', 'read_file', 'write_file', 'list_files', 'browser_navigate', 'browser_fill_secret', 'request_human_takeover', 'list_secrets', 'publish_page'].map((n) => [n, {}])) as any;
    const noBrowser = Object.keys(withoutCloudOnly(all, { browser: false, commands: false })).sort();
    assert.deepEqual(noBrowser, ['list_files', 'list_secrets', 'publish_page', 'read_file', 'write_file']);
    const withExt = Object.keys(withoutCloudOnly(all, { browser: true, commands: false }));
    assert.ok(withExt.includes('browser_navigate') && withExt.includes('browser_fill_secret') && withExt.includes('request_human_takeover'));
    assert.ok(!withExt.includes('bash') && !withExt.includes('request_network_access'));
    // 能在本机套系统沙箱时，命令和网络授权都留着
    const withCmd = Object.keys(withoutCloudOnly(all, { browser: false, commands: true }));
    assert.ok(withCmd.includes('bash') && withCmd.includes('request_network_access') && !withCmd.includes('browser_navigate'));
  });

  describe('PDF 附件', () => {
    const id = `up_wstest_${process.pid}`;
    const ref = (name: string) => ({ role: 'user', content: [{ type: 'file', data: `openbot-upload://${id}/${encodeURIComponent(name)}`, mediaType: 'application/pdf' }] }) as any;
    before(async () => {
      await mkdir(path.join(uploadsDir, id), { recursive: true });
      await writeFile(path.join(uploadsDir, id, '合同.pdf'), '%PDF-1.4 test');
    });
    after(() => rm(path.join(uploadsDir, id), { recursive: true, force: true }));

    it('模型能读 PDF 时直接交给模型', async () => {
      const [m] = await resolveForModel([ref('合同.pdf')], { localRoot: root, nativePdf: true });
      const parts = m.content as any[];
      assert.equal(parts[0].type, 'file');
      assert.equal(parts[0].mediaType, 'application/pdf');
      assert.equal(Buffer.from(parts[0].data).toString(), '%PDF-1.4 test');
      assert.match(parts[1].text, /内容已直接给你/);
    });

    it('模型不能读 PDF、或者有云电脑时只告诉位置', async () => {
      for (const opts of [{ localRoot: root, nativePdf: false }, {}]) {
        const [m] = await resolveForModel([ref('合同.pdf')], opts);
        assert.ok((m.content as any[]).every((p) => p.type === 'text'));
      }
    });

    it('补放历史附件：已放过的跳过，原文件没了也不报错', async () => {
      const att = { id, name: '合同.pdf', mediaType: 'application/pdf', isImage: false };
      const [dest] = await copyToDir(root, [att]);
      await writeFile(dest, 'edited by bot');
      await copyToDir(root, [att], { skipExisting: true });
      assert.equal(await readFile(dest, 'utf8'), 'edited by bot');
      await copyToDir(root, [{ ...att, id: 'up_gone', name: 'x.pdf' }], { skipExisting: true });
      await assert.rejects(copyToDir(root, [{ ...att, id: 'up_gone', name: 'x.pdf' }]));
    });
  });
});

describe('本机执行命令的沙箱规则', () => {
  it('家目录里只放开工具链；不放开 ~ 和 ~/.local 这种大目录', async () => {
    const { toolchainReadDirs } = await import('../src/lib/local-exec.js');
    const home = '/Users/someone';
    const dirs = toolchainReadDirs(home, ['/Users/someone/.local/nodejs/current/bin', '/Users/someone/.local/bin', '/Users/someone/bin', '/usr/bin', '/Users/someone'].join(':'));
    assert.ok(dirs.includes('/Users/someone/.local/nodejs/current'));
    assert.ok(dirs.includes('/Users/someone/.local/bin'));
    assert.ok(dirs.includes('/Users/someone/.nvm'));
    assert.ok(!dirs.includes('/Users/someone'));
    assert.ok(!dirs.includes('/Users/someone/.local'));
    assert.ok(!dirs.includes('/usr/bin'));
  });

  it('路径里的引号和反斜杠会转义', async () => {
    const { sandboxProfile } = await import('../src/lib/local-exec.js');
    const p = sandboxProfile({ root: '/x/a"b\\c', home: '/Users/u', dataDir: '/data', proxyPort: 1234, readDirs: [] });
    assert.ok(p.includes('(subpath "/x/a\\"b\\\\c")'));
    assert.ok(p.includes('(remote ip "localhost:1234")'));
  });
});

describe('本机执行命令（macOS 系统沙箱）', { skip: process.platform !== 'darwin' && '只在 macOS 上开放' }, () => {
  let mod: typeof import('../src/lib/local-exec.js');
  let wd: string;
  before(async () => {
    mod = await import('../src/lib/local-exec.js');
    wd = path.join(tmp, 'exec');
  });

  it('在工作目录里执行；/workspace 路径映射进来', async () => {
    const r = await mod.localExec({ root: wd, command: 'mkdir -p out && echo hi > out/a.txt && pwd && cat out/a.txt', egress: [] });
    assert.equal(r.exitCode, 0, r.stderr);
    assert.match(r.stdout, /hi/);
    const r2 = await mod.localExec({ root: wd, cwd: '/workspace/out', command: 'cat a.txt', egress: [] });
    assert.equal(r2.stdout.trim(), 'hi');
  });

  it('写不了工作目录外面；读不到家目录里的其他文件', async () => {
    // 家目录和系统临时目录（/var/folders，os.tmpdir() 在这里）都写不了
    const homeDir = await mkdtemp(path.join(os.homedir(), '.openbot-sandbox-test-'));
    after(() => rm(homeDir, { recursive: true, force: true }));
    await writeFile(path.join(homeDir, 'secret.txt'), 'top secret');
    const r0 = await mod.localExec({ root: wd, command: `echo pwned > ${JSON.stringify(path.join(homeDir, 'secret.txt'))}; echo w=$?; cat ${JSON.stringify(path.join(homeDir, 'secret.txt'))}; echo r=$?`, egress: [] });
    assert.match(r0.stdout, /w=1/);
    assert.match(r0.stdout, /r=1/);
    assert.equal(await readFile(path.join(homeDir, 'secret.txt'), 'utf8'), 'top secret');
    const victim = path.join(outside, 'secret.txt');
    const r = await mod.localExec({ root: wd, command: `echo pwned > ${JSON.stringify(victim)}; echo w=$?; cat ${JSON.stringify(path.join(os.homedir(), '.zshrc'))} ${JSON.stringify(path.join(os.homedir(), '.ssh', 'config'))} >/dev/null 2>&1; echo r=$?`, egress: [] });
    assert.match(r.stdout, /w=1/);
    assert.match(r.stdout, /r=1/);
    assert.equal(await readFile(victim, 'utf8'), 'top secret');
  });

  it('不带服务端的环境变量；HOME 在工作目录里', async () => {
    process.env.OPENBOT_TEST_LEAK = 'should-not-leak';
    const r = await mod.localExec({ root: wd, command: 'echo "leak=${OPENBOT_TEST_LEAK:-none} db=${DATABASE_URL:-none} key=${SECRET_KEY:-none}"; echo "home=$HOME"', egress: [] });
    delete process.env.OPENBOT_TEST_LEAK;
    assert.match(r.stdout, /leak=none db=none key=none/);
    assert.ok(r.stdout.includes(`home=${path.join(await (await import('node:fs/promises')).realpath(wd), '.home')}`), r.stdout);
  });

  it('联网只能走出口代理：没授权的域名被拦下并报告；直连别的本机端口也不行', async () => {
    const r = await mod.localExec({ root: wd, command: 'curl -sS -m 5 https://example.com -o /dev/null; echo c=$?; curl -sS -m 3 --noproxy "*" http://127.0.0.1:5433 -o /dev/null; echo d=$?', egress: [], timeoutMs: 20_000 });
    assert.doesNotMatch(r.stdout, /c=0/);
    assert.doesNotMatch(r.stdout, /d=0\b/);
    assert.deepEqual(r.egressBlocked, ['example.com']);
  });

  it('不能打开别的应用', async () => {
    const r = await mod.localExec({ root: wd, command: 'open -a Calculator; echo o=$?; osascript -e 1; echo s=$?', egress: [] });
    assert.match(r.stdout, /o=126/);
    assert.match(r.stdout, /s=126/);
  });

  it('超时会结束；按运行停止会连后台进程一起结束', async () => {
    const t = await mod.localExec({ root: wd, command: 'sleep 5', egress: [], timeoutMs: 300 });
    assert.equal(t.timedOut, true);
    const p = mod.localExec({ root: wd, command: 'sleep 30 & wait', egress: [], tag: 'run_stop_test' });
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(mod.localExecKill('run_stop_test').killed, 1);
    const r = await p;
    assert.equal(r.stopped, true);
  });
});

describe('团队用过云电脑就固定用云电脑', () => {
  const teamId = `team_pin_${process.pid}_${Date.now()}`;
  after(async () => {
    resetWorkspaceCache();
    const { pool } = await import('../src/db/index.js');
    await pool.end();
  });

  it('记下、读出、改回本机', async () => {
    const ws = await import('../src/lib/workspace.js');
    ws.resetWorkspaceCache();
    assert.equal(await ws.teamUsesCloud(teamId), false);
    await ws.markTeamCloud(teamId);
    assert.equal(await ws.teamUsesCloud(teamId), true);
    // 固定以后，就算云电脑连不上也不算本机
    assert.equal(await ws.teamIsLocal(teamId), false);
    await ws.unmarkTeamCloud(teamId);
    assert.equal(await ws.teamUsesCloud(teamId), false);
  });
});

describe('本机命令的审批（模型 Bot、没有云电脑）', () => {
  it('效果在工作目录里的直接执行；写到外面、打开别的应用要问', async () => {
    const { decide } = await import('../src/lib/policy.js');
    const smart = { approvalMode: 'smart', alwaysAllow: [] };
    const caps = { egressEnforced: true, localRoot: root, localScratch: true, localCommand: true };
    const act = (command: string, c: any = caps) => decide(smart, 'bash', { command }, undefined, undefined, c).action;
    assert.equal(act('ffmpeg -i uploads/a.mov out.mp4'), 'allow');
    assert.equal(act('rm -rf out'), 'allow');
    assert.equal(act('python3 make_chart.py > chart.svg'), 'allow');
    assert.equal(act(`cp report.pdf ${os.homedir()}/Desktop/`), 'ask');
    assert.equal(act('rm -rf ~/Documents'), 'ask');
    assert.equal(act('open -a Calculator'), 'ask');
    // 工作目录指向用户自己设置的路径：照旧只放行只读命令
    assert.equal(act('rm -rf out', { ...caps, localScratch: false }), 'ask');
  });
});
