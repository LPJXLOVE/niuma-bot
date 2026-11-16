import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, it } from 'node:test';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { chat, mockBot, newTeam, waitRun } from './helpers.js';

const fixture = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'env-mcp.mjs');
const stdio = (extra: Record<string, unknown> = {}) => ({ name: 'envsrv', type: 'stdio', command: process.execPath, args: [fixture], env: { MY_TOKEN: 'abc' }, ...extra });
const ENV = 'mcp__envsrv__env_names';
const ECHO = 'mcp__envsrv__echo_env';

const toolOutputs = (d: any) => JSON.stringify(d.messages.filter((m: any) => m.role === 'tool').map((m: any) => m.content.content));

/** 一个不需要授权的远程 MCP 服务，给连接器用 */
const PORT = 11993;
const remote = http.createServer(async (req, res) => {
  let raw = '';
  for await (const ch of req) raw += ch;
  const mcp = new McpServer({ name: 'docs', version: '1.0.0' });
  mcp.registerTool('search.docs', { description: '搜索文档', inputSchema: { query: z.string() } }, async ({ query }) => ({ content: [{ type: 'text', text: query }] }));
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  await mcp.connect(transport);
  await transport.handleRequest(req, res, raw ? JSON.parse(raw) : undefined);
});

describe('MCP：每个工具的处理方式与保险箱引用', () => {
  before(async () => void (await new Promise<void>((r) => remote.listen(PORT, '127.0.0.1', r))));
  after(() => remote.close());

  it('禁用的工具模型看不到，其他工具照常', async () => {
    const { c } = await newTeam('MCP 禁用');
    const bot = (await mockBot(c, { approvalMode: 'auto' })).id;
    await c.ok('PATCH', `/api/bots/${bot}`, { mcpServers: [stdio()], agentConfig: { mcpToolPolicy: { [ENV]: 'block' } } });
    const d = await waitRun(c, (await chat(c, bot, `调用工具 ${ENV}`)).conversationId);
    assert.ok(!d.messages.some((m: any) => m.role === 'tool'), '被禁用的工具不应该被调用');
    const d2 = await waitRun(c, (await chat(c, bot, `调用工具 ${ECHO} {"name":"MY_TOKEN"}`)).conversationId);
    assert.match(toolOutputs(d2), /abc/);
  });

  it('设为每次询问：即使全自动也要审批', async () => {
    const { c } = await newTeam('MCP 询问');
    const bot = (await mockBot(c, { approvalMode: 'auto' })).id;
    await c.ok('PATCH', `/api/bots/${bot}`, { mcpServers: [stdio()], agentConfig: { mcpToolPolicy: { [ENV]: 'ask' } } });
    const r = await chat(c, bot, `调用工具 ${ENV}`);
    const d = await waitRun(c, r.conversationId, 'approval');
    assert.equal(d.pendingApprovals.length, 1);
    assert.match(JSON.stringify(d.pendingApprovals[0]), /每次询问/);
  });

  it('设为自动执行：审批模式是每次询问也直接执行', async () => {
    const { c } = await newTeam('MCP 自动');
    const bot = (await mockBot(c, { approvalMode: 'ask' })).id;
    await c.ok('PATCH', `/api/bots/${bot}`, { mcpServers: [stdio()], agentConfig: { mcpToolPolicy: { [ENV]: 'allow' } } });
    const d = await waitRun(c, (await chat(c, bot, `调用工具 ${ENV}`)).conversationId);
    assert.match(toolOutputs(d), /MY_TOKEN/);
  });

  it('环境变量里的 {{secret:NAME}} 会换成保险箱里的值', async () => {
    const { c } = await newTeam('MCP 保险箱');
    await c.ok('POST', '/api/secrets', { name: 'MCP_TEST_TOKEN', kind: 'token', value: 's3cret-value-1' });
    const bot = (await mockBot(c, { approvalMode: 'auto' })).id;
    await c.ok('PATCH', `/api/bots/${bot}`, { mcpServers: [stdio({ env: { MY_TOKEN: 'Bearer {{secret:MCP_TEST_TOKEN}}' } })] });
    const d = await waitRun(c, (await chat(c, bot, `调用工具 ${ECHO} {"name":"MY_TOKEN"}`)).conversationId);
    const out = toolOutputs(d);
    assert.ok(d.messages.some((m: any) => m.role === 'tool'), out);
    assert.ok(!out.includes('{{secret:'), `引用没有被替换：${out}`);
    assert.ok(!out.includes('s3cret-value-1'), '明文不能出现在输出里');
    // 导出模板：只由引用组成的值保留，明文值清空
    await c.ok('PATCH', `/api/bots/${bot}`, { mcpServers: [stdio({ env: { A: 'Bearer {{secret:MCP_TEST_TOKEN}}', B: 'plain-token' } })] });
    const t = await c.ok<any>('GET', `/api/bots/${bot}/export`);
    const env = t.mcpServers.find((m: any) => m.name === 'envsrv').env;
    assert.equal(env.A, 'Bearer {{secret:MCP_TEST_TOKEN}}');
    assert.equal(env.B, '');
  });

  it('测试连接：保险箱里没有的引用会报错；工具带 key', async () => {
    const { c } = await newTeam('MCP 探测');
    const bot = (await mockBot(c)).id;
    const miss = await c.ok<any>('POST', `/api/bots/${bot}/mcp/test`, { server: stdio({ env: { X: '{{secret:NOPE_NOT_HERE}}' } }) });
    assert.equal(miss.ok, false);
    assert.match(miss.error, /保险箱里没有 NOPE_NOT_HERE/);
    const ok = await c.ok<any>('POST', `/api/bots/${bot}/mcp/test`, { server: stdio() });
    assert.equal(ok.ok, true, ok.error);
    assert.deepEqual(ok.tools.map((t: any) => t.key).sort(), [ECHO, ENV]);
  });

  it('连接器的工具列表带 key', async () => {
    const { c } = await newTeam('MCP 连接器工具');
    const r = await c.ok<any>('POST', '/api/connectors', { url: `http://127.0.0.1:${PORT}/mcp`, name: 'Docs', auth: 'none' });
    const list = await c.ok<any>('GET', `/api/connectors/${r.connector.id}/tools`);
    assert.equal(list.ok, true, list.error);
    assert.deepEqual(list.tools.map((t: any) => [t.name, t.key]), [['search.docs', 'mcp__Docs__search_docs']]);
    assert.equal((await c.req('GET', '/api/connectors/nope/tools')).status, 404);
  });
});
