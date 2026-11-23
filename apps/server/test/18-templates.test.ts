import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import { Client, mockBot, mockProvider, newTeam } from './helpers.js';

describe('Bot 模板', () => {
  let c: Client, other: Client, bot: string;

  before(async () => {
    ({ c } = await newTeam('模板测试'));
    ({ c: other } = await newTeam('模板测试-另一团队'));
    bot = (await mockBot(c, {
      name: '采购员',
      role: '你负责比价采购',
      approvalMode: 'smart',
      approvalRules: [{ effect: 'ask', tool: 'browser_click', pattern: '*付款*' }],
      mcpServers: [{ name: 'erp', type: 'http', url: 'https://erp.example.com/mcp', headers: { Authorization: 'Bearer top-secret-token' } }],
    })).id;
    await c.ok('POST', `/api/bots/${bot}/skills`, { name: '比价', description: '买东西前比价', content: '1. 搜三家\n2. 列表格' });
    await c.ok('POST', `/api/bots/${bot}/routines`, { name: '周报', cron: '0 9 * * 1', prompt: '汇总本周采购' });
  });

  it('导出：带技能和定时任务，不带密钥；默认不带记忆', async () => {
    const r = await c.req('GET', `/api/bots/${bot}/export`);
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-disposition') ?? '', /attachment/);
    const t = r.json;
    assert.equal(t.format, 'openbot-bot-template');
    assert.equal(t.role, '你负责比价采购');
    assert.equal(t.skills[0].name, '比价');
    assert.equal(t.routines[0].cron, '0 9 * * 1');
    assert.deepEqual(t.approvalRules, [{ effect: 'ask', tool: 'browser_click', pattern: '*付款*' }]);
    assert.doesNotMatch(JSON.stringify(t), /top-secret-token/);
    assert.equal(t.mcpServers[0].headers.Authorization, '');
    assert.deepEqual(t.memories, []);
    assert.equal((await other.req('GET', `/api/bots/${bot}/export`)).status, 404);
  });

  it('导入到另一个团队：定时任务默认关闭，提示填密钥', async () => {
    const t = await c.ok('GET', `/api/bots/${bot}/export`);
    const p = await mockProvider(other);
    const r = await other.ok('POST', '/api/bots/import', { template: t, name: '采购员 2 号' });
    assert.equal(r.bot.name, '采购员 2 号');
    assert.equal(r.bot.providerId, p.id, '自动选团队里的服务商');
    assert.equal(r.skills, 1);
    assert.ok(r.notes.some((n: string) => /定时任务/.test(n)));
    assert.ok(r.notes.some((n: string) => /erp.*密钥/.test(n)));
    const routines = await other.ok('GET', `/api/bots/${r.bot.id}/routines`);
    assert.equal(routines[0].enabled, false);
    const skills = await other.ok('GET', `/api/bots/${r.bot.id}/skills`);
    assert.equal(skills[0].content, '1. 搜三家\n2. 列表格');
    // 不能用别的团队的服务商
    const p2 = await mockProvider(c);
    assert.equal((await other.req('POST', '/api/bots/import', { template: t, providerId: p2.id })).status, 404);
  });

  it('内置模板列表和创建', async () => {
    const list = await c.ok('GET', '/api/templates');
    assert.ok(list.length >= 4);
    const r = await c.ok('POST', '/api/bots/import', { templateId: 'researcher' });
    assert.equal(r.bot.name, '研究员');
    assert.equal(r.bot.approvalMode, 'smart');
    assert.equal(r.skills, 1);
    assert.equal((await c.req('POST', '/api/bots/import', { templateId: 'nope' })).status, 404);
  });

  it('迁移 Grok Bot 共享数据，保留文本并暂停任务', async () => {
    const r = await c.ok<any>('POST', '/api/bots/import', { template: {
      instructions: '负责研究',
      view: {
        shareId: 'migration-fixture', name: '研究助手', description: '公开说明',
        skills: [{ name: 'Weekly Research', content: '# Research' }],
        memory: [{ content: '每周更新一次' }],
        routines: [
          { slug: 'weekly', name: '研究摘要', description: '每周五', content: '汇总研究进展' },
          { slug: 'daily', name: '复盘', content: '更新看板', cron: '0 9 * * *', timezone: 'America/Los_Angeles' },
        ],
        plugins: [{ pluginId: 'example', name: 'Example' }],
        credentials: [{ token: 'test-token' }],
      },
    } });
    assert.equal(r.bot.role, '负责研究');
    assert.equal(r.bot.approvalMode, 'ask');
    assert.deepEqual(r.bot.mcpServers ?? [], []);
    assert.equal(r.skills, 1);
    assert.equal(r.memories, 1);
    assert.ok(r.notes.some((n: string) => n.includes('重新连接')));
    const routines = await c.ok<any[]>('GET', `/api/bots/${r.bot.id}/routines`);
    const draft = routines.find((routine) => routine.name === '研究摘要');
    assert.equal(draft.enabled, false);
    assert.equal(draft.cron, '');
    assert.match(draft.prompt, /汇总研究进展/);
    assert.equal((await c.req('PATCH', `/api/routines/${draft.id}`, { enabled: true })).status, 400);
    const scheduled = routines.find((routine) => routine.name === '复盘');
    assert.equal(scheduled.enabled, false);
    assert.equal(scheduled.cron, '0 9 * * *');
    assert.equal(scheduled.timezone, 'America/Los_Angeles');
  });

  it('直接导入 Grok Bot 原生模板文件，保留技能原文并暂停任务', async () => {
    const skill = '# 生成周报\n\n  保留缩进。\n';
    const r = await c.ok<any>('POST', '/api/bots/import', { template: {
      profile: { name: '周报助理', description: '每周汇总团队进展', avatarShape: 'unused' },
      skills: [{ name: 'weekly-report', description: '生成周报', content: skill }],
      routines: [{ name: '每周汇总', slug: 'weekly', description: '周五', content: '生成周报' }],
      memory: [{ kind: 'profile', content: '用中文写周报' }],
      plugins: [{ pluginId: 'example', name: 'Example', token: 'unused' }],
      gettingStarted: { skill: 'weekly-report' },
    } });
    assert.equal(r.bot.role, '每周汇总团队进展');
    assert.equal(r.bot.approvalMode, 'ask');
    assert.equal(r.memories, 1);
    assert.ok(r.notes.some((n: string) => n.includes('Example') && n.includes('重新连接')));
    const skills = await c.ok<any[]>('GET', `/api/bots/${r.bot.id}/skills`);
    assert.equal(skills[0].content, skill);
    const routines = await c.ok<any[]>('GET', `/api/bots/${r.bot.id}/routines`);
    assert.equal(routines[0].enabled, false);
    assert.equal(routines[0].cron, '');
  });

  it('迁移从 Grok Bot 本地名单选出的个人 Bot', async () => {
    const r = await c.ok<any>('POST', '/api/bots/import', { template: {
      source: 'grok-bot-roster', name: '本地助理', description: '本地角色说明',
    } });
    assert.equal(r.bot.name, '本地助理');
    assert.equal(r.bot.role, '本地角色说明');
    assert.equal(r.routines, 0);
    assert.ok(r.notes.some((n: string) => n.includes('本地名单')));
  });

  it('无效文件给出可读的错误', async () => {
    const r = await c.req('POST', '/api/bots/import', { template: { hello: 1 } });
    assert.equal(r.status, 400);
    assert.match(r.json.error, /不是有效的 Niuma Bot 模板/);
  });
});
