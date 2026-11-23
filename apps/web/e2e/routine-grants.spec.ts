import { expect, test } from '@playwright/test';

const BOT_ID = 'bot_e2egrants1';
const RID = 'rtn_e2egrants1';
const CORS = {
  'access-control-allow-origin': 'http://localhost:3000',
  'access-control-allow-credentials': 'true',
  'access-control-allow-headers': 'content-type',
  'access-control-allow-methods': 'GET,POST,PUT,PATCH,DELETE,HEAD,OPTIONS',
};
const BOT = {
  id: BOT_ID, name: '授权测试 Bot', avatar: 'img:bot-blue', role: '', engine: 'model', agentConfig: null, providerId: null, modelId: null, temperature: null, maxSteps: 0,
  isPrimary: false, approvalMode: 'smart', approvalRules: [], allowInstructions: [], blockInstructions: [], alwaysAllow: [], mcpServers: [], enabledTools: null,
};

test('定时任务常驻授权：展开面板、添加、移除；非管理员保存时看到服务端的拒绝', async ({ page }) => {
  page.on('pageerror', (e) => console.error('[pageerror]', e.message));
  let grants: { kind: string; where: string; detail?: string }[] = [];
  let forbidden = false;
  const puts: unknown[] = [];

  await page.route('**/api/**', async (route) => {
    const req = route.request();
    const p = new URL(req.url()).pathname;
    const ok = (json: unknown) => route.fulfill({ status: 200, headers: CORS, json });
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: CORS });
    if (p === '/api/auth/state') return ok({ needsSetup: false, user: { id: 'u', email: 't@t.local', name: 'T' }, team: { id: 'd', name: '团队', role: 'owner' }, teams: [{ id: 'd', name: '团队', role: 'owner' }] });
    if (p === `/api/bots/${BOT_ID}`) return ok(BOT);
    if (p === `/api/bots/${BOT_ID}/routines`) {
      return ok([{ id: RID, botId: BOT_ID, name: '每日推送', triggerType: 'cron', cron: '0 9 * * *', timezone: 'Asia/Shanghai', prompt: '把修改推到 origin', enabled: true, emailFilter: null, lastRunAt: null, nextRunAt: null, conversationId: null, grants }]);
    }
    if (p === `/api/routines/${RID}/grants`) {
      if (req.method() === 'GET') return ok({ kinds: {}, grants: grants.map((g) => ({ ...g, text: '' })) });
      if (req.method() === 'PUT') {
        if (forbidden) return route.fulfill({ status: 403, headers: CORS, json: { error: '只有团队管理员可以这样做' } });
        const body = req.postDataJSON();
        puts.push(body);
        grants = body.grants;
        return ok({ grants });
      }
    }
    if (['/api/bots/overview', '/api/providers', '/api/groups', '/api/connectors', '/api/notifications', '/api/suggestions', '/api/bots', '/api/local-agents', `/api/bots/${BOT_ID}/skills`, `/api/bots/${BOT_ID}/memories`, `/api/bots/${BOT_ID}/conversations`, '/api/conversations'].includes(p)) return ok([]);
    if (p === '/api/sidebar-prefs') return ok({ pinned: [], muted: [], archived: [] });
    if (p === '/api/events') return route.fulfill({ status: 200, headers: { ...CORS, 'content-type': 'text/event-stream' }, body: ': ok\n\n' });
    return ok({});
  });

  await page.goto(`/b/${BOT_ID}?settings=定时任务`);
  const item = page.getByText('每日推送').first();
  await expect(item).toBeVisible();

  // 展开：还没有授权时的说明
  await page.getByRole('button', { name: '授权', exact: true }).click();
  const panel = page.locator(`[data-grants="${RID}"]`);
  await expect(panel).toContainText('还没有授权');
  await expect(panel).toContainText('撤不回的操作仍会询问');

  // 添加一条：输入范围 → 回车
  await panel.getByLabel('授权范围').fill('origin');
  await panel.getByRole('button', { name: '添加' }).click();
  await expect(panel).toContainText('推送代码到远程仓库：origin');
  expect(puts).toEqual([{ grants: [{ kind: 'git_push', where: 'origin' }] }]);
  await expect(page.getByRole('button', { name: '收起授权' })).toBeVisible();
  await expect(panel.getByLabel('授权范围')).toHaveValue('');

  // 再添加一个不同类型的（带类型选择）
  await panel.getByLabel('授权类型').selectOption('connector_write');
  await panel.getByLabel('授权范围').fill('notion');
  await panel.getByLabel('授权范围').press('Enter');
  await expect(panel).toContainText('通过连接器新建、修改内容：notion');
  expect((puts[1] as any).grants).toHaveLength(2);

  // 移除第一条
  await panel.getByRole('button', { name: '移除' }).first().click();
  await expect(panel).not.toContainText('origin');
  await expect(panel).toContainText('notion');

  // 非管理员：服务端 403，面板显示错误，授权列表不变
  forbidden = true;
  await panel.getByLabel('授权类型').selectOption('git_push');
  await panel.getByLabel('授权范围').fill('upstream');
  await panel.getByRole('button', { name: '添加' }).click();
  await expect(page.getByText('只有团队管理员可以这样做')).toBeVisible();
  await expect(panel).not.toContainText('upstream');
});
