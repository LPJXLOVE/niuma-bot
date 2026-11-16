import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { before, describe, it } from 'node:test';
import { API } from './env.js';
import { chat, Client, mockBot, newTeam, waitRun } from './helpers.js';

/** 本机 Codex / Claude Code 通过 MCP 桥使用云电脑：桥调用的就是这些内部接口 */
describe('本机 Agent 的云电脑工具', () => {
  let c: Client, runId: string, approvalId: string, conversationId: string;
  const token = (id: string) => createHmac('sha256', 'test-secret-key-0123456789abcdef').update(`approval:${id}`).digest('hex');
  const call = (route: string, body: Record<string, unknown>, id = runId) =>
    fetch(`${API}/api/internal${route}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ runId: id, token: token(id), ...body }) });

  before(async () => {
    ({ c } = await newTeam('云电脑桥'));
    const bot = (await mockBot(c)).id;
    // 停在审批上的运行 = 一个进行中的运行
    const r = await chat(c, bot, '运行命令');
    const d = await waitRun(c, r.conversationId, 'approval');
    ({ runId, conversationId } = r);
    approvalId = d.pendingApprovals[0].id;
  });

  it('token 不对就拒绝', async () => {
    const res = await fetch(`${API}/api/internal/tools`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ runId, token: 'x'.repeat(64) }) });
    assert.equal(res.status, 401);
  });

  it('列出工具：和本机同名的加 cloud_ 前缀', async () => {
    const { tools } = await (await call('/tools', {})).json();
    const names = tools.map((t: any) => t.name);
    for (const n of ['cloud_bash', 'cloud_read_file', 'cloud_write_file', 'browser_navigate', 'browser_fill_secret', 'list_secrets', 'publish_page']) assert.ok(names.includes(n), n);
    assert.ok(!names.includes('bash'));
    const bash = tools.find((t: any) => t.name === 'cloud_bash');
    assert.equal(bash.inputSchema.type, 'object');
    assert.ok(bash.inputSchema.properties.command);
  });

  it('本机 ↔ 云电脑传文件，云电脑工具能读到', async () => {
    const put = await call('/files/put', { path: '/workspace/bridge-test/a.txt', base64: Buffer.from('来自本机的文件').toString('base64') });
    assert.equal(put.status, 200);
    const read = await (await call('/tools/call', { name: 'cloud_read_file', input: { path: '/workspace/bridge-test/a.txt' } })).json();
    assert.equal(read.isError, false);
    assert.match(read.content[0].text, /来自本机的文件/);
    const get = await call('/files/get', { path: '/workspace/bridge-test/a.txt' });
    assert.equal(Buffer.from(await get.arrayBuffer()).toString(), '来自本机的文件');
    assert.equal((await call('/files/get', { path: '/workspace/bridge-test/missing.txt' })).status, 404);
  });

  it('参数不对、工具不存在', async () => {
    assert.equal((await call('/tools/call', { name: 'cloud_read_file', input: {} })).status, 400);
    assert.equal((await call('/tools/call', { name: 'bash', input: { command: 'id' } })).status, 404);
  });

  it('审计里记了云电脑工具调用', async () => {
    const logs = await c.ok<any>('GET', '/api/audit?limit=50');
    const items = logs.items ?? logs;
    assert.ok(items.some((l: any) => l.detail?.tool === 'read_file' && l.detail?.runId === runId));
    assert.ok(items.some((l: any) => l.detail?.tool === 'copy_to_cloud'));
  });

  it('运行结束后不能再用', async () => {
    await c.ok('POST', `/api/approvals/${approvalId}`, { decision: 'deny' });
    await waitRun(c, conversationId);
    assert.equal((await call('/tools', {})).status, 409);
  });
});
