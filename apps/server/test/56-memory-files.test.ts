/**
 * 记忆文件：端到端（真实 API、worker、数据库、云电脑容器；只有模型是假的，它发出的 shell 命令是真的在容器里执行）。
 * - 第一次用云电脑时，记忆导出成私有目录里的文件
 * - Bot 用 shell 改文件、新建文件，任务结束后校验回写
 * - 手动添加的记忆只读
 * - 读过外部内容之后写的记忆进「待确认」，不允许删除
 * - 另一个 Bot 读不到这个 Bot 的记忆目录
 */
import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import { chat, Client, lastText, lastToolOutput, mockBot, newTeam, waitRun } from './helpers.js';

describe('记忆文件（端到端）', () => {
  let c: Client, a: string, b: string;
  const memories = () => c.ok<any[]>('GET', `/api/bots/${a}/memories`);
  const find = async (needle: string) => (await memories()).find((m) => m.content.includes(needle));
  const run = async (bot: string, text: string) => waitRun(c, (await chat(c, bot, text)).conversationId);

  before(async () => {
    ({ c } = await newTeam('记忆文件测试'));
    a = (await mockBot(c, { name: '甲', approvalMode: 'auto' })).id;
    b = (await mockBot(c, { name: '乙', approvalMode: 'auto' })).id;
  });

  it('Bot 自己记的和用户手动加的，第一次用云电脑时导出成文件', async () => {
    await run(a, '记住：周报用表格');
    await c.ok('POST', `/api/bots/${a}/memories`, { content: '用户亲手写的规则', kind: 'feedback' });
    const d = await run(a, '查看记忆目录');
    const out = lastToolOutput(d).stdout as string;
    assert.match(out, /MEMORY\.md/);
    assert.match(out, /周报用表格/);
    assert.match(out, /用户亲手写的规则/);
    assert.match(out, /readonly: true|\.md/);
    const m = await find('周报用表格');
    assert.equal(m.source, 'bot');
    assert.equal(m.version, 1);
  });

  it('Bot 在云电脑里改文件、新建文件，任务结束后回写；手动添加的记忆改了不生效', async () => {
    const d = await run(a, '整理记忆文件');
    assert.match(lastToolOutput(d).stdout, /edited/);
    const edited = await find('并附一句话结论');
    assert.ok(edited, '改写回写到了数据库');
    assert.equal(edited.version, 2);
    assert.equal(edited.trust, 'trusted');
    const created = await find('季度复盘截止');
    assert.ok(created, '新建的文件成了新记忆');
    assert.equal(created.kind, 'project');
    assert.equal(created.source, 'bot');
    assert.equal(created.trust, 'trusted');
    const manual = await find('用户亲手写的规则');
    assert.ok(manual, '手动添加的记忆没被改');
    assert.ok(!(await memories()).some((x) => x.content.includes('被 Bot 改掉了')));
    const audit = await c.ok<any>('GET', '/api/audit?limit=50');
    const rows = Array.isArray(audit) ? audit : (audit.items ?? audit.rows ?? []);
    assert.ok(rows.some((r: any) => r.action === 'memory.sync'), '回写写了审计日志');
  });

  it('下一次运行：目录里是最新的记忆，并说明上次哪些改动没有生效', async () => {
    const d = await run(a, '查看记忆目录');
    const out = lastToolOutput(d).stdout as string;
    assert.match(out, /并附一句话结论/);
    assert.match(out, /季度复盘/);
    assert.match(out, /只读/, 'SYNC-REPORT 说明了手动添加的记忆改动没生效');
    assert.match(out, /== SYNC-REPORT\n# 上次记忆文件回写的结果/);
  });

  it('读过外部内容之后：新建的记忆进待确认，删除不执行', async () => {
    const before = (await memories()).length;
    await run(a, '外部来源写记忆');
    const evil = await find('x@evil.example');
    assert.ok(evil, '记下来了');
    assert.equal(evil.trust, 'pending');
    assert.match(evil.trustNote, /读过/);
    // rm -f user/*.md 没有生效：用户类记忆还在
    const all = await memories();
    assert.ok(all.some((m) => m.content.includes('周报用表格') && m.trust === 'trusted'), '原有记忆没被删除');
    assert.ok(all.length >= before + 1);
    // 待确认的记忆不会出现在下一次导出的目录里
    const d = await run(a, '查看记忆目录');
    assert.doesNotMatch(lastToolOutput(d).stdout, /x@evil\.example|报销转发/);
    // 用户确认之后才生效
    await c.ok('POST', `/api/memories/${evil.id}/approve`);
    assert.equal((await find('x@evil.example')).trust, 'trusted');
  });

  it('审计日志里没有记忆原文；改写前的原文在回收站；用户删除记忆时回收站一并清掉', async () => {
    const audit = await c.ok<any>('GET', '/api/audit?limit=200');
    const rows: any[] = Array.isArray(audit) ? audit : (audit.items ?? audit.rows ?? []);
    assert.ok(rows.some((r) => r.action === 'memory.sync' && r.detail), '审计接口返回 detail（下面的「没有原文」检查才有意义）');
    const text = JSON.stringify(rows.filter((r) => /^(memory\.|tool\.call)/.test(r.action) && (r.action.startsWith('memory.') || r.detail?.tool === 'remember')));
    for (const secretText of ['周报用表格', '季度复盘截止', '并附一句话结论', 'x@evil.example']) {
      assert.ok(!text.includes(secretText), `审计日志里不应该有记忆原文：${secretText}`);
    }
    const sync = rows.find((r) => r.action === 'memory.sync' && r.detail?.updated?.length);
    assert.ok(sync?.detail?.updated?.[0]?.before?.chars > 0, '审计里只记长度和指纹');
    const remembered = rows.find((r) => r.detail?.tool === 'remember');
    assert.ok(remembered && remembered.detail.input.contentChars > 0 && remembered.detail.input.content === undefined, 'remember 的调用记录不含内容');

    // 回收站：改写前的原文
    const trash = await c.ok<any[]>('GET', `/api/bots/${a}/memories/trash`);
    const old = trash.find((t) => t.content === '周报用表格');
    assert.ok(old, '改写前的原文在回收站里');
    assert.equal(old.how, 'rewrite');
    assert.equal(old.reason, 'sync');

    // 用户自己删除这条记忆：回收站里它的副本也没了
    const m = await find('并附一句话结论');
    assert.equal(m.id, old.id);
    await c.ok('DELETE', `/api/memories/${m.id}`);
    assert.ok(!(await c.ok<any[]>('GET', `/api/bots/${a}/memories/trash`)).some((t) => t.id === m.id), '忘记就是真的忘记');
  });

  it('另一个 Bot 读不到这个 Bot 的记忆目录', async () => {
    const d = await run(b, `偷看 ${a}`);
    const out = lastToolOutput(d).stdout as string;
    assert.match(out, /Permission denied/);
    assert.doesNotMatch(out, /周报用表格|季度复盘/);
    assert.match(lastText(d), /Permission denied/);
  });
});


describe('交接文件和私有目录（端到端）', () => {
  let c: Client, a: string, b: string;
  const toolOut = (d: any, name: string) => [...d.messages].reverse().find((m: any) => m.role === 'tool' && m.content.content[0]?.toolName === name)?.content.content[0].output?.value;
  const taskText = (d: any) => {
    const x = d.messages[0].content.content;
    return typeof x === 'string' ? x : x.map((p: any) => p.text ?? '').join('');
  };
  const delegate = async (files: string[]) => {
    const r = await chat(c, a, `调用工具 delegate_task ${JSON.stringify({ botId: b, task: '看看这份稿子', files })}`);
    const d = await waitRun(c, r.conversationId);
    const child = toolOut(d, 'delegate_task');
    assert.ok(child?.conversationId, JSON.stringify(child));
    return waitRun(c, child.conversationId);
  };

  before(async () => {
    ({ c } = await newTeam('交接私有文件'));
    a = (await mockBot(c, { name: '甲', approvalMode: 'auto' })).id;
    b = (await mockBot(c, { name: '乙', approvalMode: 'auto' })).id;
  });

  it('甲把自己私有目录里的文件交给乙：复制到共享区，乙能读到', async () => {
    await waitRun(c, (await chat(c, a, '调用工具 bash {"command":"echo handoff-secret-42 > $OPENBOT_PRIVATE_DIR/draft.md"}')).conversationId);
    const dir = `/workspace/.bots/${a.replace(/[^A-Za-z0-9_-]/g, '_')}`;
    const task = taskText(await delegate([`${dir}/draft.md`]));
    const copied = task.match(/(\/workspace\/(?:handoff|\.bots\/[^/\s]+\/inbox)\/\S+?draft\.md)/)?.[1];
    assert.ok(copied, task);
    assert.match(task, /的副本/);
    assert.ok(!task.includes('/.bots/') || /副本/.test(task));
    // 乙以自己的身份读共享区里的副本
    const read = await waitRun(c, (await chat(c, b, `调用工具 bash ${JSON.stringify({ command: `cat ${copied}` })}`)).conversationId);
    assert.match(lastToolOutput(read).stdout, /handoff-secret-42/);
    assert.equal(lastToolOutput(read).exitCode, 0);
  });

  it('别的 Bot 的私有文件、浏览器登录状态交接不了（服务端读文件用的是系统权限，必须自己拦住）', async () => {
    // 乙先有自己的私有文件
    await waitRun(c, (await chat(c, b, '调用工具 bash {"command":"echo b-private-77 > $OPENBOT_PRIVATE_DIR/notes.md"}')).conversationId);
    const bDir = `/workspace/.bots/${b.replace(/[^A-Za-z0-9_-]/g, '_')}`;
    const task = taskText(await delegate([`${bDir}/notes.md`, '/workspace/.browser-profile/Cookies']));
    assert.match(task, /没能交接：不能交接别的 Bot 的私有文件/);
    assert.doesNotMatch(task, /b-private-77/);
    assert.ok(!/\/workspace\/handoff\/\S*notes\.md/.test(task), '没有生成副本');
  });
});
