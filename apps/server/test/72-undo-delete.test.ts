import './unit-env.js';
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { lstat, mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

// 沙箱里的文件操作按 WORKSPACE 定根目录：先设好再加载
const ws = await mkdtemp(path.join(tmpdir(), 'undo-ws-'));
process.env.WORKSPACE = ws;
// @ts-expect-error 沙箱里的纯 JS 模块
const { fsTrash, fsUntrash } = await import('../../../sandbox/fs-ops.mjs');
const { decide, deleteTargets } = await import('../src/lib/policy.js');
const { parseShell } = await import('../src/lib/shell-parse.js');

const trashDir = path.join(ws, '.bots', 'b1', 'trash');
const exists = (p: string) => lstat(p).then(() => true, () => false);

after(() => rm(ws, { recursive: true, force: true }));

describe('删除前备份（沙箱）', () => {
  before(async () => {
    await mkdir(path.join(ws, 'out/sub'), { recursive: true });
    await writeFile(path.join(ws, 'out/a.mp4'), 'video-a');
    await writeFile(path.join(ws, 'out/b.mp4'), 'video-b');
    await writeFile(path.join(ws, 'out/sub/c.txt'), 'c');
    await writeFile(path.join(ws, 'keep.txt'), 'keep');
  });

  it('硬链接备份（不复制数据）；rm 之后撤销能原样恢复；通配符在沙箱里展开；不存在的跳过', async () => {
    const r = await fsTrash({ id: 'undo_1', paths: ['out/*.mp4', 'out/sub', 'missing.txt'], cwd: '.', trashDir });
    assert.deepEqual(r.items.map((i: any) => path.relative(ws, i.path)).sort(), ['out/a.mp4', 'out/b.mp4', 'out/sub']);
    const orig = await stat(path.join(ws, 'out/a.mp4'));
    const backup = await stat(path.join(trashDir, 'undo_1/0/a.mp4'));
    assert.equal(backup.ino, orig.ino, '同一个 inode：硬链接');

    await rm(path.join(ws, 'out/a.mp4'));
    await rm(path.join(ws, 'out/b.mp4'));
    await rm(path.join(ws, 'out/sub'), { recursive: true });
    const u = await fsUntrash({ id: 'undo_1', trashDir });
    assert.equal(u.restored.length, 3);
    assert.equal(await readFile(path.join(ws, 'out/a.mp4'), 'utf8'), 'video-a');
    assert.equal(await readFile(path.join(ws, 'out/sub/c.txt'), 'utf8'), 'c');
    assert.equal(await exists(path.join(trashDir, 'undo_1')), false, '撤销后回收站里这一份清掉');
    await assert.rejects(fsUntrash({ id: 'undo_1', trashDir }), /不存在或已经过期/);
  });

  it('原处已经有同名的：恢复到旁边，不覆盖', async () => {
    await fsTrash({ id: 'undo_2', paths: [path.join(ws, 'keep.txt')], trashDir });
    await rm(path.join(ws, 'keep.txt'));
    await writeFile(path.join(ws, 'keep.txt'), 'new');
    const u = await fsUntrash({ id: 'undo_2', trashDir });
    assert.equal(u.restored[0].renamed, true);
    assert.match(u.restored[0].path, /keep\.txt\.restored-\d{8}T\d{6}$/);
    assert.equal(await readFile(path.join(ws, 'keep.txt'), 'utf8'), 'new');
    assert.equal(await readFile(u.restored[0].path, 'utf8'), 'keep');
  });

  it('不备份工作区本身、回收站和它的上级；要删的都不存在时不留记录', async () => {
    await assert.rejects(fsTrash({ id: 'undo_3', paths: [ws], trashDir }), /工作区本身或回收站/);
    await assert.rejects(fsTrash({ id: 'undo_3', paths: [path.join(ws, '.bots/b1')], trashDir }), /工作区本身或回收站/);
    await assert.rejects(fsTrash({ id: 'undo_3', paths: [trashDir], trashDir }), /工作区本身或回收站/);
    await assert.rejects(fsTrash({ id: '../x', paths: ['keep.txt'], trashDir }), /编号不对/);
    const r = await fsTrash({ id: 'undo_4', paths: ['nothing-here'], trashDir });
    assert.deepEqual(r.items, []);
    assert.equal(await exists(path.join(trashDir, 'undo_4')), false);
  });

  it('超过 7 天的备份在下次备份时清掉', async () => {
    await fsTrash({ id: 'undo_old', paths: ['keep.txt'], trashDir });
    const old = new Date(Date.now() - 8 * 86_400_000);
    await utimes(path.join(trashDir, 'undo_old'), old, old);
    await fsTrash({ id: 'undo_new', paths: ['keep.txt'], trashDir });
    assert.equal(await exists(path.join(trashDir, 'undo_old')), false);
    assert.equal(await exists(path.join(trashDir, 'undo_new')), true);
  });
});

describe('删除改成可撤销（审批策略）', () => {
  const smart = { approvalMode: 'smart', alwaysAllow: [] as string[], approvalRules: [] as any[] };
  const caps = { egressEnforced: true, isolated: true, undoable: true };
  const d = (command: string, opts: any = caps, cwd?: string) => decide(smart, 'bash', { command, ...(cwd ? { cwd } : {}) }, undefined, undefined, opts);

  it('认得准要删什么：先备份再删，不问', () => {
    assert.deepEqual(d('rm -rf build').undo, { paths: ['/workspace/build'], cwd: '/workspace' });
    assert.deepEqual(d('rm -f /workspace/video/out/*.mp4 /workspace/a.txt').undo?.paths, ['/workspace/video/out/*.mp4', '/workspace/a.txt']);
    assert.deepEqual(d('rm -rf out', caps, 'video/ep06').undo, { paths: ['/workspace/video/ep06/out'], cwd: '/workspace/video/ep06' });
    assert.equal(d('rm -rf build').action, 'allow');
    assert.match(d('rm -rf build').reason, /可以撤销/);
    assert.equal(d('rm -rf /tmp/scratch').action, 'allow');
    assert.equal(d('rm -rf /tmp/scratch').undo, undefined, '/tmp 不备份');
  });

  it('认不准就照旧问：变量、~、xargs、前面 cd 了又用相对路径、整个工作区、浏览器登录状态、shred、find -delete', () => {
    for (const c of ['rm $F', 'rm -rf ~/x', 'ls | xargs rm', 'cd video && rm -rf out', 'rm -rf /workspace', 'rm -rf /workspace/*', 'rm -rf /workspace/.browser-profile', 'rm -rf /etc/x', 'shred -u a', 'find . -delete', 'rm --no-preserve-root -rf x', 'bash -c "rm -rf x"'])
      assert.equal(d(c).action, 'ask', c);
    assert.equal(d('cd video && rm -rf /workspace/video/out').action, 'allow', 'cd 之后用绝对路径没问题');
  });

  it('同一条命令里还有别的危险操作：照样问', () => {
    for (const c of ['rm -rf build && git push', 'rm a && sudo ls', 'rm a; npm publish']) assert.equal(d(c).action, 'ask', c);
  });

  it('云电脑不支持备份（旧镜像、还没启动）：照旧问', () => {
    assert.equal(d('rm -rf build', { egressEnforced: true, isolated: true, undoable: false }).action, 'ask');
    assert.equal(d('rm -rf build', {}).action, 'ask');
  });

  it('隔离的云电脑里结束进程不问（只能结束自己的）；关机照样问；不隔离照样问', () => {
    assert.equal(d('pkill -f ffmpeg').action, 'allow');
    assert.equal(d('kill 123').action, 'allow');
    assert.equal(d('shutdown now').action, 'ask');
    assert.equal(d('pkill -f ffmpeg', { egressEnforced: true, isolated: false, undoable: true }).action, 'ask');
  });

  it('本机（Claude Code 的 Bash）不受影响：删除照样问', () => {
    assert.equal(decide(smart, 'Bash', { command: 'rm -rf build' }, undefined, undefined, caps).action, 'ask');
  });

  it('deleteTargets：rm 选项、-- 之后的参数', () => {
    const t = (c: string) => deleteTargets(parseShell(c).commands, '/workspace');
    assert.deepEqual(t('rm -rf -- -weird-name'), { backup: ['/workspace/-weird-name'], scratch: [] });
    assert.deepEqual(t('rm -v a /tmp/b'), { backup: ['/workspace/a'], scratch: ['/tmp/b'] });
    assert.equal(t('rm -rf'), null);
    assert.equal(t('rm -P a'), null, '不认得的选项');
  });
});
