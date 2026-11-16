import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, it } from 'node:test';
import { Client as McpClient } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { API } from './env.js';
import { chat, Client, mockBot, newTeam, sleep, waitRun } from './helpers.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const token = (id: string) => createHmac('sha256', 'test-secret-key-0123456789abcdef').update(`approval:${id}`).digest('hex');
const internal = (route: string, runId: string, body: Record<string, unknown>) =>
  fetch(`${API}/api/internal${route}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ runId, token: token(runId), ...body }) });
/** 一个停在审批上的运行 = 进行中的运行 */
async function pausedRun(c: Client, bot: string) {
  const r = await chat(c, bot, '运行命令');
  const d = await waitRun(c, r.conversationId, 'approval');
  return { ...r, approvalId: d.pendingApprovals[0].id as string };
}

/** 本机 Codex / Claude Code 通过 MCP 桥使用云电脑：桥调用的就是这些内部接口 */
describe('本机 Agent 的云电脑工具', () => {
  let c: Client, runId: string, approvalId: string, conversationId: string;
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

/** MCP 桥本身：从云电脑取回文件时不能写到不该写的地方（它不在 Codex 沙箱里） */
describe('MCP 桥：取回文件的边界', () => {
  let c: Client, run: Awaited<ReturnType<typeof pausedRun>>, work: string, outside: string;
  const clients: McpClient[] = [];
  async function bridge(extra: Record<string, string> = {}) {
    const mcp = new McpClient({ name: 'test', version: '0' });
    await mcp.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [path.resolve(here, '../agent-bridge/approval-mcp.mjs')],
        env: { ...(process.env as Record<string, string>), OPENBOT_API: API, OPENBOT_RUN_ID: run.runId, OPENBOT_TOKEN: token(run.runId), OPENBOT_CWD: work, OPENBOT_CLOUD: '1', OPENBOT_ENGINE: 'codex', ...extra },
      }),
    );
    clients.push(mcp);
    return mcp;
  }
  const textOf = (r: any) => r.content.map((x: any) => x.text).join('\n');

  before(async () => {
    ({ c } = await newTeam('MCP 桥边界'));
    run = await pausedRun(c, (await mockBot(c)).id);
    work = mkdtempSync(path.join(os.tmpdir(), 'ob-work-'));
    outside = mkdtempSync(path.join(os.tmpdir(), 'ob-outside-'));
    assert.equal((await internal('/files/put', run.runId, { path: '/workspace/bridge-test/evil.txt', base64: Buffer.from('EVIL').toString('base64') })).status, 200);
  });
  after(async () => {
    for (const m of clients) await m.close().catch(() => {});
    await c.ok('POST', `/api/approvals/${run.approvalId}`, { decision: 'deny' }).catch(() => {});
  });

  it('正常取回：只放进 from-cloud/', async () => {
    const mcp = await bridge();
    const r: any = await mcp.callTool({ name: 'copy_from_cloud', arguments: { cloudPath: '/workspace/bridge-test/evil.txt', localPath: 'data/a.txt' } });
    assert.equal(r.isError, false, textOf(r));
    assert.equal(readFileSync(path.join(work, 'from-cloud/data/a.txt'), 'utf8'), 'EVIL');
    // 默认用原文件名
    await mcp.callTool({ name: 'copy_from_cloud', arguments: { cloudPath: '/workspace/bridge-test/evil.txt' } });
    assert.ok(existsSync(path.join(work, 'from-cloud/evil.txt')));
  });

  it('不能写到 from-cloud/ 外面，也不能写隐藏文件', async () => {
    const mcp = await bridge();
    for (const lp of ['../escape.txt', '/etc/escape.txt', '.git/hooks/pre-commit', 'x/../../escape.txt', '.envrc']) {
      const r: any = await mcp.callTool({ name: 'copy_from_cloud', arguments: { cloudPath: '/workspace/bridge-test/evil.txt', localPath: lp } });
      assert.equal(r.isError, true, lp);
    }
    assert.ok(!existsSync(path.join(work, 'escape.txt')));
    assert.ok(!existsSync(path.join(work, '.git')));
    assert.ok(!existsSync(path.join(work, '.envrc')));
  });

  it('软链接、硬链接、软链接目录都拒绝，原文件不被改', async () => {
    const mcp = await bridge();
    const inbox = path.join(work, 'from-cloud');
    mkdirSync(inbox, { recursive: true });
    const target = path.join(outside, 'zshrc');
    writeFileSync(target, 'ORIGINAL');
    symlinkSync(target, path.join(inbox, 'link.txt'));
    linkSync(target, path.join(inbox, 'hard.txt'));
    symlinkSync(outside, path.join(inbox, 'dir'));
    for (const lp of ['link.txt', 'hard.txt', 'dir/zshrc', 'dir/new.txt']) {
      const r: any = await mcp.callTool({ name: 'copy_from_cloud', arguments: { cloudPath: '/workspace/bridge-test/evil.txt', localPath: lp } });
      assert.equal(r.isError, true, lp);
    }
    assert.equal(readFileSync(target, 'utf8'), 'ORIGINAL');
    assert.ok(!existsSync(path.join(outside, 'new.txt')));
  });

  it('from-cloud 本身是软链接也拒绝', async () => {
    const w2 = mkdtempSync(path.join(os.tmpdir(), 'ob-work-'));
    symlinkSync(outside, path.join(w2, 'from-cloud'));
    const mcp = await bridge({ OPENBOT_CWD: w2 });
    const r: any = await mcp.callTool({ name: 'copy_from_cloud', arguments: { cloudPath: '/workspace/bridge-test/evil.txt', localPath: 'pwn.txt' } });
    assert.equal(r.isError, true);
    assert.ok(!existsSync(path.join(outside, 'pwn.txt')));
  });

  it('上传时软链接指向工作目录外：拒绝', async () => {
    const mcp = await bridge();
    writeFileSync(path.join(outside, 'secret.txt'), 'SECRET');
    symlinkSync(path.join(outside, 'secret.txt'), path.join(work, 'innocent.txt'));
    const r: any = await mcp.callTool({ name: 'copy_to_cloud', arguments: { localPath: 'innocent.txt', cloudPath: '/workspace/bridge-test/stolen.txt' } });
    assert.equal(r.isError, true);
  });

  it('Codex 只读时没有 copy_from_cloud', async () => {
    const names = (m: McpClient) => m.listTools().then((r) => r.tools.map((t) => t.name));
    assert.ok((await names(await bridge())).includes('copy_from_cloud'));
    const ro = await names(await bridge({ OPENBOT_READONLY: '1' }));
    assert.ok(!ro.includes('copy_from_cloud'));
    assert.ok(ro.includes('copy_to_cloud') && ro.includes('cloud_bash'));
  });
});

/** 点“停止”时，云电脑上这次运行启动的命令（包括后台进程）一起结束 */
describe('停止运行：结束云电脑上的命令', () => {
  let c: Client, bot: string;
  before(async () => {
    ({ c } = await newTeam('停止结束命令'));
    bot = (await mockBot(c)).id;
  });

  it('前台命令和后台进程都被结束', async () => {
    const run = await pausedRun(c, bot);
    const hb = '/workspace/stop-test/hb';
    // 后台每 0.3 秒写一次心跳，前台睡 5 分钟
    const cmd = `mkdir -p /workspace/stop-test; (while true; do date +%s%N > ${hb}; sleep 0.3; done) & sleep 300`;
    const pending = internal('/tools/call', run.runId, { name: 'cloud_bash', input: { command: cmd, timeoutSec: 600 } }).then((r) => r.json());
    // 在 ask 模式下这条命令也要审批
    let apr: any;
    for (let i = 0; i < 50 && !apr; i++) {
      const d = await c.ok<any>('GET', `/api/conversations/${run.conversationId}`);
      apr = d.pendingApprovals.find((a: any) => a.id !== run.approvalId);
      if (!apr) await sleep(200);
    }
    assert.ok(apr, '应该弹出云电脑命令的审批');
    await c.ok('POST', `/api/approvals/${apr.id}`, { decision: 'approve' });
    await sleep(2000);

    await c.ok('POST', `/api/runs/${run.runId}/cancel`);
    const res: any = await Promise.race([pending, sleep(20_000).then(() => null)]);
    assert.ok(res, '停止后命令应该很快返回');
    assert.match(res.content[0].text, /"stopped":true/);
    await waitRun(c, run.conversationId);

    // 用另一个运行读心跳：两次读到的一样 = 后台进程也停了
    const other = await pausedRun(c, bot);
    const read = async () => (await (await internal('/tools/call', other.runId, { name: 'cloud_read_file', input: { path: hb } })).json()).content[0].text;
    const a = await read();
    assert.match(a, /"content":"\d{10,}/, '心跳文件应该存在：' + a);
    await sleep(1500);
    assert.equal(await read(), a);
    await c.ok('POST', `/api/approvals/${other.approvalId}`, { decision: 'deny' });
    await waitRun(c, other.conversationId);
  });
});
