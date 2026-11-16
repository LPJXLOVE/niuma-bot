import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import { addMember, chat, mockBot, newTeam, waitRun } from './helpers.js';

const fixture = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'env-mcp.mjs');
const stdio = (extra: Record<string, unknown> = {}) => ({ name: 'envsrv', type: 'stdio', command: process.execPath, args: [fixture], env: { MY_TOKEN: 'abc' }, ...extra });
const http = { name: 'remote', type: 'http', url: 'https://mcp.example.invalid/mcp' };

describe('MCP：安全与测试连接', () => {
  it('本地命令型 MCP：成员不能添加或修改，管理员可以；成员可以删除、可以加远程 HTTP', async () => {
    const { c, teamId } = await newTeam('MCP 权限');
    const member = await addMember(c, teamId, `mcp${Date.now()}@test.local`);
    const bot = (await mockBot(c)).id;
    assert.equal((await member.req('PATCH', `/api/bots/${bot}`, { mcpServers: [stdio()] })).status, 403);
    assert.equal((await member.req('POST', '/api/bots', { name: 'x', mcpServers: [stdio()] })).status, 403);
    await member.ok('PATCH', `/api/bots/${bot}`, { mcpServers: [http] });
    // 管理员（所有者）可以
    await c.ok('PATCH', `/api/bots/${bot}`, { mcpServers: [http, stdio()] });
    // 成员不改本地命令、只改远程的：可以
    await member.ok('PATCH', `/api/bots/${bot}`, { mcpServers: [{ ...http, url: 'https://other.example.invalid/mcp' }, stdio()] });
    // 成员改本地命令的参数：不行
    assert.equal((await member.req('PATCH', `/api/bots/${bot}`, { mcpServers: [http, stdio({ args: [fixture, '--x'] })] })).status, 403);
    // 成员删掉本地命令：可以
    await member.ok('PATCH', `/api/bots/${bot}`, { mcpServers: [http] });
  });

  it('从模板导入：本地命令先停用，成员不能启用', async () => {
    const { c, teamId } = await newTeam('MCP 模板');
    const member = await addMember(c, teamId, `mcpt${Date.now()}@test.local`);
    const src = (await mockBot(c)).id;
    await c.ok('PATCH', `/api/bots/${src}`, { mcpServers: [stdio(), http] });
    const t = await c.ok<any>('GET', `/api/bots/${src}/export`);
    const r = await c.ok<any>('POST', '/api/bots/import', { template: t });
    assert.ok(r.notes.some((n: string) => /envsrv 已停用/.test(n)), JSON.stringify(r.notes));
    const bot = await c.ok<any>('GET', `/api/bots/${r.botId}`);
    const s = bot.mcpServers.find((m: any) => m.name === 'envsrv');
    assert.equal(s.disabled, true);
    assert.ok(!bot.mcpServers.find((m: any) => m.name === 'remote').disabled);
    assert.equal((await member.req('PATCH', `/api/bots/${r.botId}`, { mcpServers: bot.mcpServers.map((m: any) => ({ ...m, disabled: false })) })).status, 403);
    // 复制本团队的 Bot：原样保留，不停用
    const dup = await c.ok<any>('POST', `/api/bots/${src}/duplicate`, { name: '副本' });
    const db = await c.ok<any>('GET', `/api/bots/${dup.botId}`);
    assert.ok(!db.mcpServers.find((m: any) => m.name === 'envsrv').disabled);
  });

  it('本地命令型 MCP 拿不到服务器的密钥（加密密钥、数据库地址），自己配置的变量照常有', async () => {
    const { c } = await newTeam('MCP 环境变量');
    const bot = (await mockBot(c, { approvalMode: 'auto' })).id;
    await c.ok('PATCH', `/api/bots/${bot}`, { mcpServers: [stdio()] });
    const r = await chat(c, bot, '调用工具 mcp__envsrv__env_names');
    const d = await waitRun(c, r.conversationId);
    const out = JSON.stringify(d.messages.filter((m: any) => m.role === 'tool').map((m: any) => m.content.content));
    assert.match(out, /MY_TOKEN/);
    assert.match(out, /PATH/);
    for (const k of ['SECRET_KEY', 'DATABASE_URL', 'REDIS_URL']) assert.ok(!out.includes(k), `${k} 不应该传给 MCP：${out.slice(0, 300)}`);
  });

  it('测试连接：列出工具；连不上时说明原因；成员不能测本地命令', async () => {
    const { c, teamId } = await newTeam('MCP 测试连接');
    const member = await addMember(c, teamId, `mcpp${Date.now()}@test.local`);
    const bot = (await mockBot(c)).id;
    const ok = await c.ok<any>('POST', `/api/bots/${bot}/mcp/test`, { server: stdio() });
    assert.equal(ok.ok, true, ok.error);
    assert.deepEqual(ok.tools.map((t: any) => t.name).sort(), ['echo_env', 'env_names']);
    const missing = await c.ok<any>('POST', `/api/bots/${bot}/mcp/test`, { server: stdio({ command: 'no-such-command-xyz' }) });
    assert.equal(missing.ok, false);
    assert.match(missing.error, /找不到这个命令/);
    assert.equal((await member.req('POST', `/api/bots/${bot}/mcp/test`, { server: stdio() })).status, 403);
  });
});
