import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { before, describe, it } from 'node:test';
import './unit-env.js';
import { API } from './env.js';
import { addMember, chat, Client, mockBot, newTeam, waitRun } from './helpers.js';

const { parseGrantsInput } = await import('../src/lib/routine-grants.js');

describe('定时任务常驻授权（规则）', () => {
  it('合格的收下；太宽、写法不对、重复的整个拒绝（不悄悄丢掉）', () => {
    assert.deepEqual(parseGrantsInput([{ kind: 'git_push', where: 'origin' }]), [{ kind: 'git_push', where: 'origin' }]);
    assert.deepEqual(parseGrantsInput([]), []);
    assert.throws(() => parseGrantsInput([{ kind: 'site_actions', where: '*' }]), /不合格/);
    assert.throws(() => parseGrantsInput([{ kind: 'site_actions', where: 'github.io' }]), /不合格/);
    assert.throws(() => parseGrantsInput([{ kind: 'git_push', where: 'origin' }, { kind: 'pay', where: 'x' }]), /不合格/);
    assert.throws(() => parseGrantsInput([{ kind: 'git_push', where: 'origin' }, { kind: 'git_push', where: 'origin' }]), /不合格/);
    assert.throws(() => parseGrantsInput('git_push'), /数组/);
  });
});

describe('定时任务常驻授权（真实运行）', () => {
  let c: Client, member: Client, bot: string, routineId: string, runId: string, conversationId: string;
  const token = (id: string) => createHmac('sha256', 'test-secret-key-0123456789abcdef').update(`approval:${id}`).digest('hex');
  const call = (run: string, name: string, input: unknown) =>
    fetch(`${API}/api/internal/tools/call`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ runId: run, token: token(run), name, input }) })
      .then((r) => r.json())
      .then((j: any) => ({ ...j, out: JSON.parse(j.content[0].text) }));
  async function nextApproval(conv: string, seen: Set<string>, tool: string, stopped: () => boolean = () => false) {
    for (let i = 0; i < 100 && !stopped(); i++) {
      const d = await c.ok<any>('GET', `/api/conversations/${conv}`);
      const a = d.pendingApprovals.find((x: any) => !seen.has(x.id) && x.toolName === tool);
      if (a && !stopped()) {
        seen.add(a.id);
        return a;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    return null;
  }
  const push = 'mkdir -p /workspace/rg && cd /workspace/rg && git push origin main; echo done';
  /** 这条命令会不会弹审批卡片：弹了就拒绝掉并返回 true */
  async function asks(run: string, conv: string, seen: Set<string>, command: string) {
    const p = call(run, 'cloud_bash', { command });
    // 比赛结束后让落败的轮询停下，免得它在后台把后面步骤的卡片记进 seen 里抢走
    let over = false;
    const a = await Promise.race([nextApproval(conv, seen, 'bash', () => over), p.then(() => null)]);
    over = true;
    if (!a) {
      const r = await p;
      assert.equal(r.out.denied, undefined, `既没弹卡片也被拒绝了：${JSON.stringify(r.out)}`);
      return false;
    }
    await c.ok('POST', `/api/approvals/${a.id}`, { decision: 'deny' });
    assert.equal((await p).out.denied, true);
    return true;
  }

  before(async () => {
    let teamId: string;
    ({ c, teamId } = await newTeam(`常驻授权-${randomUUID().slice(0, 6)}`));
    member = await addMember(c, teamId, `rg-${randomUUID().slice(0, 6)}@test.local`, 'member');
    bot = (await mockBot(c, { approvalMode: 'ask' })).id;
    // 不开启，免得真的被调度；用「立即运行一次」拿到一个属于这个定时任务的运行
    const r = await c.ok<any>('POST', `/api/bots/${bot}/routines`, { name: '推送', cron: '0 9 * * *', prompt: '运行命令', enabled: false });
    routineId = r.id;
    ({ runId, conversationId } = await c.ok<any>('POST', `/api/routines/${routineId}/run`));
    await waitRun(c, conversationId, 'approval'); // 这张卡片一直挂着，让运行保持在「进行中」
    await c.ok('PATCH', `/api/bots/${bot}`, { approvalMode: 'smart' });
  });

  it('只有团队管理员能设置；不合格的范围整个拒绝', async () => {
    assert.equal((await member.req('PUT', `/api/routines/${routineId}/grants`, { grants: [{ kind: 'git_push', where: 'origin' }] })).status, 403);
    assert.equal((await c.req('PUT', `/api/routines/${routineId}/grants`, { grants: [{ kind: 'site_actions', where: '*' }] })).status, 400);
    assert.deepEqual((await c.ok<any>('GET', `/api/routines/${routineId}/grants`)).grants, [], '失败的设置不留痕迹');
  });

  it('设置前要问；设置后这个定时任务的运行里范围内的推送不再问，强推照样问；别的对话不受影响', async () => {
    const seen = new Set<string>((await c.ok<any>('GET', `/api/conversations/${conversationId}`)).pendingApprovals.map((a: any) => a.id));
    assert.equal(await asks(runId, conversationId, seen, push), true, '没有授权时要问');

    const set = await c.ok<any>('PUT', `/api/routines/${routineId}/grants`, { grants: [{ kind: 'git_push', where: 'origin', detail: '推 main' }] });
    assert.match(set.grants[0].text, /推送代码到远程仓库：origin/);
    assert.equal(await asks(runId, conversationId, seen, push), false, '范围内不再问');
    assert.equal(await asks(runId, conversationId, seen, 'cd /workspace/rg && git push --force origin main'), true, '强推不在范围内');

    // 同一个 Bot 在普通对话里的运行（不属于这个定时任务）：照样要问
    // （智能模式下这条命令是只读的，不会弹卡片：先切到「每次都问」让它停在审批上，再切回来）
    await c.ok('PATCH', `/api/bots/${bot}`, { approvalMode: 'ask' });
    const other = await chat(c, bot, '运行命令');
    await waitRun(c, other.conversationId, 'approval');
    await c.ok('PATCH', `/api/bots/${bot}`, { approvalMode: 'smart' });
    const seen2 = new Set<string>((await c.ok<any>('GET', `/api/conversations/${other.conversationId}`)).pendingApprovals.map((a: any) => a.id));
    assert.equal(await asks(other.runId, other.conversationId, seen2, push), true, '授权只属于这个定时任务');
  });

  it('改名字不影响授权；改了说明或触发方式就清空', async () => {
    await c.ok('PATCH', `/api/routines/${routineId}`, { name: '推送（改名）' });
    assert.equal((await c.ok<any>('GET', `/api/routines/${routineId}/grants`)).grants.length, 1);

    await c.ok('PATCH', `/api/routines/${routineId}`, { prompt: '运行命令，然后把所有文件推到别处' });
    assert.deepEqual((await c.ok<any>('GET', `/api/routines/${routineId}/grants`)).grants, []);

    const seen = new Set<string>((await c.ok<any>('GET', `/api/conversations/${conversationId}`)).pendingApprovals.map((a: any) => a.id));
    assert.equal(await asks(runId, conversationId, seen, push), true, '清空后又要问');
  });

  it('管理员可以清空；每次设置都有审计', async () => {
    await c.ok('PUT', `/api/routines/${routineId}/grants`, { grants: [{ kind: 'git_push', where: 'origin' }] });
    await c.ok('PUT', `/api/routines/${routineId}/grants`, { grants: [] });
    assert.deepEqual((await c.ok<any>('GET', `/api/routines/${routineId}/grants`)).grants, []);
    const logs = await c.ok<any>('GET', '/api/audit?limit=50');
    assert.ok((logs.items ?? logs).some((l: any) => l.action === 'routine.grants' && /设置/.test(l.summary)));
    assert.ok((logs.items ?? logs).some((l: any) => l.action === 'routine.grants' && /清空/.test(l.summary)));
  });
});
