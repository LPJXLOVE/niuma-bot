import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { before, describe, it } from 'node:test';
import { API } from './env.js';
import { chat, Client, mockBot, newTeam, waitRun } from './helpers.js';

/** 在真的云电脑里：删除改成「先备份、可撤销」，撤销后文件回来；别的团队撤销不了 */
describe('删除可撤销（真实云电脑）', () => {
  let c: Client, bot: string, runId: string, conversationId: string;
  const token = (id: string) => createHmac('sha256', 'test-secret-key-0123456789abcdef').update(`approval:${id}`).digest('hex');
  const call = (name: string, input: unknown) =>
    fetch(`${API}/api/internal/tools/call`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ runId, token: token(runId), name, input }) })
      .then((r) => r.json())
      .then((j: any) => ({ ...j, out: JSON.parse(j.content[0].text) }));

  before(async () => {
    ({ c } = await newTeam('删除可撤销'));
    // 和 29 一样：先让运行停在审批上，当作进行中的运行；再换成智能模式
    bot = (await mockBot(c, { approvalMode: 'ask' })).id;
    const r = await chat(c, bot, '运行命令');
    ({ runId, conversationId } = r);
    await waitRun(c, conversationId, 'approval');
    await c.ok('PATCH', `/api/bots/${bot}`, { approvalMode: 'smart' });
  });

  it('rm -rf 绝对路径：不问，先备份；撤销后原样回来', async () => {
    const made = await call('cloud_bash', { command: 'mkdir -p /workspace/undo-e2e/out && echo hello > /workspace/undo-e2e/out/a.txt && echo keep > /workspace/undo-e2e/b.txt && echo ok' });
    assert.equal(made.isError, false, JSON.stringify(made.out));

    const del = await call('cloud_bash', { command: 'rm -rf /workspace/undo-e2e/out /workspace/undo-e2e/b.txt && ls /workspace/undo-e2e | wc -l' });
    assert.equal(del.isError, false, JSON.stringify(del.out));
    assert.equal(del.out.stdout.trim(), '0', '真的删了');
    assert.ok(del.out.undo?.id, JSON.stringify(del.out));
    assert.deepEqual(del.out.undo.items.map((i: any) => i.path).sort(), ['/workspace/undo-e2e/b.txt', '/workspace/undo-e2e/out']);

    // 别的团队拿不到
    const { c: other } = await newTeam('别的团队');
    assert.equal((await other.post(`/api/undo/${del.out.undo.id}`)).status, 404);

    const r = await c.ok<any>('POST', `/api/undo/${del.out.undo.id}`);
    assert.equal(r.restored.length, 2);
    const back = await call('cloud_bash', { command: 'cat /workspace/undo-e2e/out/a.txt /workspace/undo-e2e/b.txt' });
    assert.equal(back.out.stdout, 'hello\nkeep\n');
    assert.equal((await c.post(`/api/undo/${del.out.undo.id}`)).status, 404, '撤销过一次就没了');

    const logs = await c.ok<any>('GET', '/api/audit?limit=50');
    assert.ok((logs.items ?? logs).some((l: any) => l.action === 'undo.restore'));
  });

  it('认不准要删什么（前面 cd 了又用相对路径）：照旧弹审批', async () => {
    await call('cloud_bash', { command: 'mkdir -p /workspace/undo-e2e/x' });
    const pending = call('cloud_bash', { command: 'cd /workspace/undo-e2e && rm -rf x' });
    let approval: any = null;
    for (let i = 0; i < 100 && !approval; i++) {
      const d = await c.ok<any>('GET', `/api/conversations/${conversationId}`);
      approval = d.pendingApprovals.find((a: any) => a.toolName === 'bash' && /删除文件/.test(a.reason ?? ''));
      if (!approval) await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(approval, '应该弹出审批');
    await c.ok('POST', `/api/approvals/${approval.id}`, { decision: 'deny' });
    assert.equal((await pending).out.denied, true);
  });
});
