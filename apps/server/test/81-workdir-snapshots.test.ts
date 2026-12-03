import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { chat, Client, mockBot, newTeam, waitRun } from './helpers.js';

const { defaultAgentCwd } = await import('../src/lib/paths.js');
const snaps = await import('../src/lib/workdir-snapshots.js');

const made: string[] = [];
/** 一个假 Bot 的暂存工作目录，里面放几个文件 */
function workdir(botId: string, files: Record<string, string>) {
  const root = defaultAgentCwd(botId);
  fs.rmSync(root, { recursive: true, force: true });
  fs.mkdirSync(root, { recursive: true });
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), body);
  }
  made.push(botId);
  return root;
}
const read = (root: string, rel: string) => fs.readFileSync(path.join(root, rel), 'utf8');

after(() => {
  for (const id of made) {
    fs.rmSync(defaultAgentCwd(id), { recursive: true, force: true });
    fs.rmSync(path.join(snaps.snapshotsRoot(), id), { recursive: true, force: true });
  }
});

describe('本机工作目录快照：删掉、改掉的都能恢复', () => {
  it('删除、覆盖、新建：对比只列出删除和改动；恢复后删的回来、改的复原、新建的保留', async () => {
    const id = `bot_snap_${Date.now()}`;
    const root = workdir(id, { 'a.txt': 'a', 'sub/b.txt': 'b', 'keep.txt': 'k' });
    const r = await snaps.takeSnapshot({ id, agentConfig: {} }, 'run_1');
    assert.equal(r.ok, true);
    fs.rmSync(path.join(root, 'a.txt'));
    fs.writeFileSync(path.join(root, 'sub/b.txt'), 'changed!');
    fs.writeFileSync(path.join(root, 'new.txt'), 'n');
    const c = await snaps.workdirChanges({ id }, 'run_1');
    assert.deepEqual([c.available, c.deleted, c.modified], [true, ['a.txt'], [path.join('sub', 'b.txt')]]);
    const res = await snaps.restoreFromSnapshot({ id }, 'run_1');
    assert.deepEqual(res.restored.sort(), ['a.txt', path.join('sub', 'b.txt')].sort());
    assert.equal(read(root, 'a.txt'), 'a');
    assert.equal(read(root, 'sub/b.txt'), 'b');
    assert.equal(read(root, 'new.txt'), 'n', '新建的文件不动');
    assert.deepEqual((await snaps.workdirChanges({ id }, 'run_1')).deleted, [], '恢复之后没有差异了');
  });

  it('macOS 上快照是真的克隆（不是完整复制）：一个 50 MB 的文件做快照几乎不占空间', { skip: process.platform !== 'darwin' && '只在 macOS 上检查' }, async () => {
    const id = `bot_snap_c_${Date.now()}`;
    const root = workdir(id, {});
    fs.writeFileSync(path.join(root, 'big.bin'), Buffer.alloc(50 * 1024 * 1024, 7));
    const { execFileSync } = await import('node:child_process');
    const free = () => Number(execFileSync('df', ['-k', root]).toString().trim().split('\n').pop()!.split(/\s+/)[3]);
    const before = free();
    const r = await snaps.takeSnapshot({ id, agentConfig: {} }, 'run_1');
    const usedMb = (before - free()) / 1024;
    assert.equal(r.ok && r.meta.method, 'clone');
    assert.ok(usedMb < 20, `做快照用掉了 ${usedMb.toFixed(1)} MB，像是完整复制`);
  });

  it('只恢复指定的文件；快照里没有、或者想借 ../ 写到外面的路径一律跳过', async () => {
    const id = `bot_snap_p_${Date.now()}`;
    const root = workdir(id, { 'a.txt': 'a', 'b.txt': 'b' });
    await snaps.takeSnapshot({ id, agentConfig: {} }, 'run_1');
    fs.rmSync(path.join(root, 'a.txt'));
    fs.rmSync(path.join(root, 'b.txt'));
    const res = await snaps.restoreFromSnapshot({ id }, 'run_1', ['a.txt', '../../etc/passwd', 'nope.txt']);
    assert.deepEqual(res.restored, ['a.txt']);
    assert.deepEqual(res.skipped.sort(), ['../../etc/passwd', 'nope.txt'].sort());
    assert.equal(fs.existsSync(path.join(root, 'b.txt')), false, '没指定的不恢复');
  });

  it('运行里把子目录换成指向外面的链接：恢复时不会顺着链接写到工作目录外', async () => {
    const id = `bot_snap_l_${Date.now()}`;
    const root = workdir(id, { 'sub/a.txt': 'a' });
    await snaps.takeSnapshot({ id, agentConfig: {} }, 'run_1');
    const outside = fs.mkdtempSync(path.join(snaps.snapshotsRoot(), '..', 'ob-outside-'));
    fs.rmSync(path.join(root, 'sub'), { recursive: true });
    fs.symlinkSync(outside, path.join(root, 'sub'));
    const res = await snaps.restoreFromSnapshot({ id }, 'run_1');
    assert.equal(fs.existsSync(path.join(outside, 'a.txt')), false, '没有写到外面');
    assert.ok(res.skipped.includes(path.join('sub', 'a.txt')));
    fs.rmSync(outside, { recursive: true, force: true });
  });

  it('现在是目录的位置（运行里新建的）：跳过，不删它', async () => {
    const id = `bot_snap_d_${Date.now()}`;
    const root = workdir(id, { 'x': 'file' });
    await snaps.takeSnapshot({ id, agentConfig: {} }, 'run_1');
    fs.rmSync(path.join(root, 'x'));
    fs.mkdirSync(path.join(root, 'x'));
    fs.writeFileSync(path.join(root, 'x', 'inside.txt'), 'new work');
    const res = await snaps.restoreFromSnapshot({ id }, 'run_1');
    assert.deepEqual(res.skipped, ['x']);
    assert.equal(read(root, 'x/inside.txt'), 'new work');
  });

  it('跳过 node_modules、.git、虚拟环境', async () => {
    const id = `bot_snap_s_${Date.now()}`;
    workdir(id, { 'a.txt': 'a', 'node_modules/p/i.js': 'x', '.git/HEAD': 'ref', 'sub/.venv/lib/x.py': 'x' });
    const r = await snaps.takeSnapshot({ id, agentConfig: {} }, 'run_1');
    assert.equal(r.ok && r.meta.files, 1);
  });

  it('自己设置的工作目录（真实项目）也做快照；Bot 之后换了工作目录，恢复仍然对着当时那个目录', async () => {
    const id = `bot_snap_u_${Date.now()}`;
    workdir(id, {});
    const proj = fs.mkdtempSync(path.join(snaps.snapshotsRoot(), '..', 'ob-proj-'));
    fs.mkdirSync(path.join(proj, 'src'));
    fs.writeFileSync(path.join(proj, 'src', 'main.ts'), 'code');
    const r = await snaps.takeSnapshot({ id, agentConfig: { cwd: proj } }, 'run_1');
    assert.equal(r.ok && r.meta.src, path.resolve(proj));
    fs.rmSync(path.join(proj, 'src'), { recursive: true });
    // 换成默认工作目录之后再看：仍然比对、恢复到项目目录
    const c = await snaps.workdirChanges({ id, agentConfig: {} }, 'run_1');
    assert.deepEqual(c.deleted, [path.join('src', 'main.ts')]);
    await snaps.restoreFromSnapshot({ id, agentConfig: {} }, 'run_1');
    assert.equal(read(proj, 'src/main.ts'), 'code');
    fs.rmSync(proj, { recursive: true, force: true });
  });

  it('根目录、主目录、不存在的目录、文件太多的目录不做快照', async () => {
    const id = `bot_snap_b_${Date.now()}`;
    workdir(id, {});
    const os = await import('node:os');
    for (const cwd of ['/', os.homedir(), path.dirname(os.homedir()), '/nonexistent/ob-project']) {
      const r = await snaps.takeSnapshot({ id, agentConfig: { cwd } }, 'run_1');
      assert.equal(r.ok, false, cwd);
    }
    const proj = fs.mkdtempSync(path.join(snaps.snapshotsRoot(), '..', 'ob-many-'));
    const max = snaps.SNAPSHOT_LIMITS.maxFiles;
    snaps.SNAPSHOT_LIMITS.maxFiles = 3;
    try {
      for (let i = 0; i < 5; i++) fs.writeFileSync(path.join(proj, `f${i}`), 'x');
      const r = await snaps.takeSnapshot({ id, agentConfig: { cwd: proj } }, 'run_2');
      assert.equal(r.ok, false);
      assert.match(!r.ok ? r.reason : '', /超过 3 个/);
    } finally {
      snaps.SNAPSHOT_LIMITS.maxFiles = max;
      fs.rmSync(proj, { recursive: true, force: true });
    }
  });

  it('工作目录包含快照目录（比如把 Niuma Bot 的仓库当工作目录）：快照不会把自己收进去', async () => {
    const proj = fs.mkdtempSync(path.join(snaps.snapshotsRoot(), '..', 'ob-nest-'));
    const avoid = path.join(proj, 'data', 'agent-snapshots');
    fs.mkdirSync(path.join(avoid, 'bot_x'), { recursive: true });
    fs.writeFileSync(path.join(avoid, 'bot_x', 'old.txt'), 'snapshot');
    fs.writeFileSync(path.join(proj, 'data', 'keep.txt'), 'k');
    fs.writeFileSync(path.join(proj, 'README.md'), 'r');
    const rels = (await snaps.walk(proj, { avoid })).map((e) => e.rel).sort();
    assert.deepEqual(rels, ['README.md', 'data', path.join('data', 'keep.txt')]);
    const clone = await snaps.cloneArgs(proj);
    if (clone) {
      const dst = path.join(proj, '..', `${path.basename(proj)}-dst`);
      await snaps.cloneTree(proj, dst, clone, avoid);
      assert.equal(fs.existsSync(path.join(dst, 'data', 'keep.txt')), true);
      assert.equal(fs.existsSync(path.join(dst, 'data', 'agent-snapshots')), false);
      fs.rmSync(dst, { recursive: true, force: true });
    }
    fs.rmSync(proj, { recursive: true, force: true });
  });

  it('每个 Bot 只留最近 5 次；超过 3 天的也清掉', async () => {
    const id = `bot_snap_k_${Date.now()}`;
    workdir(id, { 'a.txt': 'a' });
    for (let i = 1; i <= 7; i++) await snaps.takeSnapshot({ id, agentConfig: {} }, `run_${i}`);
    assert.equal((await snaps.snapshotRuns(id)).length, 5);
    await snaps.prune(id, Date.now() + 4 * 24 * 3600_000);
    assert.equal((await snaps.snapshotRuns(id)).length, 0);
  });
});

/** 经过真实接口：对话里能看到哪些运行有快照，能查改动、能恢复；模型 Bot 和别的团队都拿不到 */
describe('工作目录快照的接口', () => {
  let c: Client, botId: string, runId: string, conversationId: string, root: string;
  before(async () => {
    ({ c } = await newTeam('工作目录快照'));
    botId = (await mockBot(c)).id;
    const r = await chat(c, botId, '运行命令');
    await waitRun(c, r.conversationId, 'approval');
    ({ runId, conversationId } = r);
    await c.ok('PATCH', `/api/bots/${botId}`, { engine: 'claude-code' });
    root = workdir(botId, { 'cut.mp4': 'video', 'notes.md': 'v1' });
    assert.equal((await snaps.takeSnapshot({ id: botId, agentConfig: {} }, runId)).ok, true);
    fs.rmSync(path.join(root, 'cut.mp4'));
    fs.writeFileSync(path.join(root, 'notes.md'), 'v2');
  });

  it('对话详情里列出有快照的运行', async () => {
    const d = await c.ok('GET', `/api/conversations/${conversationId}`);
    assert.deepEqual(d.workdirSnapshots, [runId]);
  });

  it('查改动、恢复，并记审计日志', async () => {
    const ch = await c.ok('GET', `/api/runs/${runId}/workdir-changes`);
    assert.deepEqual([ch.deleted, ch.modified], [['cut.mp4'], ['notes.md']]);
    const r = await c.ok('POST', `/api/runs/${runId}/workdir-restore`, {});
    assert.deepEqual(r.restored.sort(), ['cut.mp4', 'notes.md']);
    assert.equal(read(root, 'cut.mp4'), 'video');
    assert.equal(read(root, 'notes.md'), 'v1');
    const logs = await c.ok<any>('GET', '/api/audit?limit=20');
    assert.ok(logs.items.some((l: any) => l.action === 'workdir.restore'));
  });

  it('别的团队看不到也恢复不了；模型 Bot 也能查（没有云电脑时它在本机执行命令前同样做快照）', async () => {
    const { c: other } = await newTeam('别的团队');
    assert.equal((await other.req('GET', `/api/runs/${runId}/workdir-changes`)).status, 404);
    assert.equal((await other.req('POST', `/api/runs/${runId}/workdir-restore`, {})).status, 404);
    await c.ok('PATCH', `/api/bots/${botId}`, { engine: 'model' });
    const r = await c.req('GET', `/api/runs/${runId}/workdir-changes`);
    assert.equal(r.status, 200);
    assert.equal(r.json.available, true);
  });
});
