import { expect, test, type Page } from '@playwright/test';

const BOT_ID = 'bot_e2etest001';
const CONV_ID = 'conv_e2etest001';
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

const MOCK_BOT = {
  id: BOT_ID,
  name: 'E2E 验收 Bot',
  avatar: 'img:bot-blue',
  role: '测试助手',
  engine: 'antigravity',
  agentConfig: { model: 'gemini-3.8-flash-medium', cloudComputer: true },
  providerId: null,
  modelId: null,
  temperature: null,
  maxSteps: 0,
  isPrimary: false,
  approvalMode: 'smart',
  approvalRules: [],
  allowInstructions: [],
  blockInstructions: [],
  alwaysAllow: [],
  mcpServers: [],
  enabledTools: null,
};

const CORS = {
  'access-control-allow-origin': 'http://localhost:3000',
  'access-control-allow-credentials': 'true',
  'access-control-allow-headers': 'content-type',
  'access-control-allow-methods': 'GET,POST,PATCH,DELETE,HEAD,OPTIONS',
};

async function mockBaseApi(page: Page, detail: Record<string, any>) {
  page.on('pageerror', (e) => console.error('[pageerror]', e.message));
  await page.route('**/api/**', async (route) => {
    const url = new URL(route.request().url());
    const p = url.pathname;
    const method = route.request().method();
    const ok = (json: unknown) => route.fulfill({ status: 200, headers: CORS, json });

    if (method === 'OPTIONS') return route.fulfill({ status: 204, headers: CORS });
    if (p === '/api/auth/state') {
      return ok({
        needsSetup: false,
        user: { id: 'usr_1', email: 'test@openbot.local', name: 'Tester' },
        team: { id: 'default', name: '我的团队', role: 'owner' },
        teams: [{ id: 'default', name: '我的团队', role: 'owner' }],
      });
    }
    if (p === '/api/bots/overview') {
      return ok([{ id: BOT_ID, name: MOCK_BOT.name, avatar: MOCK_BOT.avatar, engine: MOCK_BOT.engine, isPrimary: false, running: false, unread: 0, lastMessage: '测试', updatedAt: new Date().toISOString() }]);
    }
    if (p === `/api/bots/${BOT_ID}`) return ok(MOCK_BOT);
    if (p === '/api/conversations' || p === `/api/bots/${BOT_ID}/conversations`) {
      return ok([{ id: CONV_ID, botId: BOT_ID, title: 'E2E 测试对话', updatedAt: new Date().toISOString() }]);
    }
    if (p === `/api/bots/${BOT_ID}/skills`) return ok([]);
    if (p === `/api/bots/${BOT_ID}/media`) {
      if (method === 'HEAD') return route.fulfill({ status: 200, headers: { ...CORS, 'content-type': 'image/png' } });
      return route.fulfill({ status: 200, headers: CORS, contentType: 'image/png', body: TINY_PNG });
    }
    if (p === `/api/conversations/${CONV_ID}`) return ok(detail);
    if (p === `/api/conversations/${CONV_ID}/artifact-copies`) return ok([]);
    if (p === `/api/conversations/${CONV_ID}/feedback`) return ok({});
    if (p === `/api/conversations/${CONV_ID}/learned`) return ok([]);
    if (p === `/api/conversations/${CONV_ID}/events` || p === '/api/events') {
      return route.fulfill({ status: 200, headers: { ...CORS, 'content-type': 'text/event-stream' }, body: ': ok\n\n' });
    }
    if (p === '/api/local-agents') {
      return ok([
        { id: 'codex', name: 'Codex', vendor: 'OpenAI', installed: false, version: null, path: null, models: [], defaultModel: null },
        { id: 'claude-code', name: 'Claude Code', vendor: 'Anthropic', installed: false, version: null, path: null, models: [], defaultModel: null },
        { id: 'antigravity', name: 'Antigravity', vendor: 'Google', installed: true, version: '1.5.12', path: '/usr/local/bin/agy', models: [{ id: 'gemini-3.8-flash-medium', name: 'Gemini 3.8 Flash (Medium)', description: '' }], defaultModel: null },
      ]);
    }
    if (p === '/api/sidebar-prefs') return ok({ pinned: [], muted: [], archived: [] });
    if (p === '/api/providers' || p === '/api/groups' || p === '/api/connectors' || p === '/api/notifications' || p === '/api/suggestions' || p === '/api/bots') {
      return ok([]);
    }
    if (p === '/api/notifications/read') return ok({ ok: true });
    return ok({});
  });
}

test.describe('手机端', () => {
  test.use({
    viewport: { width: 320, height: 720 },
    hasTouch: true,
    isMobile: true,
    serviceWorkers: 'block',
  });

  test('从手机导航进入群聊并打开看板', async ({ page }) => {
    const group = {
      id: 'group_e2e',
      title: '移动端测试群聊',
      members: [{ id: BOT_ID, name: MOCK_BOT.name, avatar: MOCK_BOT.avatar }],
      updatedAt: new Date().toISOString(),
      busy: false,
      preview: '',
    };
    await mockBaseApi(page, {});
    await page.route('**/api/groups', (route) => route.fulfill({ headers: CORS, json: [group] }));
    await page.route(`**/api/conversations/${group.id}`, (route) => route.fulfill({
      headers: CORS,
      json: { id: group.id, title: group.title, groupMembers: group.members, messages: [], activeRun: null },
    }));
    await page.route(`**/api/groups/${group.id}/board`, (route) => route.fulfill({
      headers: CORS,
      json: { board: { goal: '验证工作区', tasks: [] }, fanouts: [], outputs: [] },
    }));

    await page.goto('/');
    const nav = page.getByRole('navigation', { name: '主导航' });
    await expect(nav.getByRole('link', { name: '对话' })).toHaveAttribute('aria-current', 'page');
    await nav.getByRole('button', { name: '更多' }).tap();
    await expect(page.getByRole('menuitem', { name: '账号设置' })).toBeVisible();
    await page.keyboard.press('Escape');
    await page.getByRole('link', { name: new RegExp(group.title) }).tap();
    await expect(nav).toBeHidden();
    await expect(page.getByRole('button', { name: '关闭看板' })).toBeHidden();
    await page.getByRole('button', { name: '群聊看板' }).tap();
    await expect(page.getByPlaceholder('这个群要完成什么？Bot 也会帮你写')).toHaveValue('验证工作区');
    await page.getByRole('button', { name: '关闭看板' }).tap();
    await expect(page.getByRole('textbox', { name: '消息' })).toBeVisible();
    await page.getByRole('link', { name: '返回' }).tap();
    await expect(nav).toBeVisible();
  });
});

test('交付物单一事实源：file:/// 链接自动规范化、零重复视频/图片、无冗余本机上传条栏', async ({ page }) => {
  await mockBaseApi(page, {
    id: CONV_ID,
    botId: BOT_ID,
    title: '交付物去重测试',
    activeRun: null,
    pendingApprovals: [],
    userForms: [],
    messages: [
      { id: 'm1', seq: 1, role: 'user', runId: null, content: { role: 'user', content: '做一期视频并交付' } },
      {
        id: 'm2',
        seq: 2,
        role: 'assistant',
        runId: 'run_1',
        content: { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'c1', toolName: 'deliver_files', input: { paths: ['/Users/test/video.mp4', '/Users/test/cover1.jpg', '/Users/test/cover2.jpg'] } }] },
      },
      {
        id: 'm3',
        seq: 3,
        role: 'tool',
        runId: 'run_1',
        content: {
          role: 'tool',
          content: [{
            type: 'tool-result',
            toolCallId: 'c1',
            toolName: 'deliver_files',
            output: {
              type: 'text',
              value: JSON.stringify({
                files: [
                  { id: 'a1', botId: BOT_ID, path: '/Users/test/video.mp4', title: 'video.mp4', size: 1024 },
                  { id: 'a2', botId: BOT_ID, path: '/Users/test/cover1.jpg', title: 'cover1.jpg', size: 512 },
                  { id: 'a3', botId: BOT_ID, path: '/Users/test/cover2.jpg', title: 'cover2.jpg', size: 512 },
                ],
                unavailable: [],
              }),
            },
          }],
        },
      },
      {
        id: 'm4',
        seq: 4,
        role: 'assistant',
        runId: 'run_1',
        content: {
          role: 'assistant',
          content: [{
            type: 'text',
            text: [
              '已完成视频制作：',
              '- 云电脑母版：`/workspace/video/master.mp4`',
              '- 成片：[video.mp4](file:///Users/test/video.mp4)',
              '- 封面：[cover1.jpg](file:///Users/test/cover1.jpg) ｜ [cover2.jpg](file:///Users/test/cover2.jpg)',
            ].join('\n'),
          }],
        },
      },
    ],
  });

  await page.goto(`/b/${BOT_ID}?c=${CONV_ID}`);
  const delivery = page.locator('section[aria-label="交付物"]');
  await expect(delivery).toBeVisible();
  await expect(delivery).toContainText('交付物 · 3');

  // 整个页面只有 1 个 <video>（没有把正文反引号里的 master.mp4 重复渲染成第二个播放器）
  await expect(page.locator('video')).toHaveCount(1);
  // 交付物里 2 张封面图，正文气泡里不展开重复大图
  await expect(delivery.locator('img')).toHaveCount(2);
  await expect(page.locator('.prose-chat img')).toHaveCount(0);

  // 所有 media 链接都不能残留 file:// 前缀
  const hrefs = await page.locator('a[href*="/media?path="]').evaluateAll((els) => els.map((e) => e.getAttribute('href') ?? ''));
  expect(hrefs.length).toBeGreaterThan(0);
  for (const h of hrefs) expect(h).not.toContain('file%3A');

  // 无失败时不显示「仅保存在本机」「上传云端」噪音
  await expect(page.getByText('仅保存在本机')).toHaveCount(0);
  await expect(page.getByText('上传云端')).toHaveCount(0);
});

test('无 deliver_files 时：正文已有行内媒体链接不再重复渲染猜测画廊', async ({ page }) => {
  await mockBaseApi(page, {
    id: CONV_ID,
    botId: BOT_ID,
    title: '行内链接去重测试',
    activeRun: null,
    pendingApprovals: [],
    userForms: [],
    messages: [
      { id: 'm1', seq: 1, role: 'user', runId: null, content: { role: 'user', content: '发布结果' } },
      {
        id: 'm2',
        seq: 2,
        role: 'assistant',
        runId: 'run_2',
        content: {
          role: 'assistant',
          content: [{
            type: 'text',
            text: '- 上传母版：`/workspace/video/cover_draft.png`\n- 手发包图片：[final.png](file:///Users/test/final.png)',
          }],
        },
      },
    ],
  });

  await page.goto(`/b/${BOT_ID}?c=${CONV_ID}`);
  await expect(page.locator('.prose-chat img')).toHaveCount(1);
  await expect(page.locator('img[alt="final.png"]')).toHaveCount(1);
  await expect(page.locator('img[alt="cover_draft.png"]')).toHaveCount(0);
});

test('输入框上传按钮：点击后立即卸载遮罩，file input 使用 sr-only', async ({ page }) => {
  await mockBaseApi(page, {
    id: CONV_ID,
    botId: BOT_ID,
    title: '上传按钮测试',
    activeRun: null,
    pendingApprovals: [],
    userForms: [],
    messages: [],
  });

  await page.goto(`/b/${BOT_ID}?c=${CONV_ID}`);
  await page.getByTitle('添加附件或技能').click();
  const uploadBtn = page.getByRole('button', { name: /上传图片、视频或文件/ });
  await expect(uploadBtn).toBeVisible();

  // 确认 file input 不是 hidden (display:none) 而是 sr-only
  const fileInput = page.locator('input[type="file"]');
  await expect(fileInput).toHaveClass(/sr-only/);

  // 拦截原生 filechooser 后点击上传按钮，验证全屏遮罩同步消失
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), uploadBtn.click()]);
  expect(chooser).toBeTruthy();
  await expect(uploadBtn).toHaveCount(0);
});

test('Bot 设置页：正确展示 Antigravity 引擎与模型选择器', async ({ page }) => {
  await mockBaseApi(page, {
    id: CONV_ID,
    botId: BOT_ID,
    title: '设置测试',
    activeRun: null,
    pendingApprovals: [],
    userForms: [],
    messages: [],
  });

  await page.goto(`/b/${BOT_ID}?settings=基本设置`);
  await expect(page.getByText('Antigravity', { exact: false }).first()).toBeVisible();
  await expect(page.getByText('本机 · 1.5.12')).toBeVisible();
});

test('长任务无显式计划：仅展示干净单行实时态且不伪造阶段胶囊', async ({ page }) => {
  await mockBaseApi(page, {
    id: CONV_ID,
    botId: BOT_ID,
    title: '阶段进度测试',
    activeRun: { id: 'run_live', status: 'running', createdAt: new Date().toISOString() },
    pendingApprovals: [],
    userForms: [],
    messages: [{ id: 'm1', seq: 1, role: 'user', runId: null, content: { role: 'user', content: '执行多步任务' } }],
  });
  await page.route(`**/api/conversations/${CONV_ID}/events`, async (route) => {
    const snapshot = {
      type: 'run-snapshot',
      activeRun: { id: 'run_live', botId: BOT_ID, status: 'running', createdAt: new Date().toISOString() },
      pendingApprovals: [],
      followups: [],
      events: [
        { type: 'tool-call', runId: 'run_live', toolCallId: 't1', toolName: 'read_file', input: { path: '/workspace/a.md' } },
        { type: 'tool-result', runId: 'run_live', toolCallId: 't1', toolName: 'read_file', output: 'ok' },
        { type: 'tool-call', runId: 'run_live', toolCallId: 't2', toolName: 'write_file', input: { path: '/workspace/b.md' } },
        { type: 'tool-result', runId: 'run_live', toolCallId: 't2', toolName: 'write_file', output: 'ok' },
        { type: 'tool-call', runId: 'run_live', toolCallId: 't3', toolName: 'bash', input: { command: 'npm test' } },
      ],
    };
    return route.fulfill({ status: 200, headers: { ...CORS, 'content-type': 'text/event-stream' }, body: `data: ${JSON.stringify(snapshot)}\n\n` });
  });

  await page.goto(`/b/${BOT_ID}?c=${CONV_ID}`);
  // 无 update_plan 时不渲染伪造的阶段胶囊
  await expect(page.locator('[aria-label="阶段进度"]')).toHaveCount(0);
  const statusBtn = page.getByRole('button', { name: /正在执行命令/ });
  await expect(statusBtn).toBeVisible();
  // 工具调用次数不是业务进度，进行中不显示「第 N 步」
  await expect(statusBtn).not.toContainText('第 3 步');
  // 点击单行实时态可展开步骤详情
  await statusBtn.click();
  await expect(page.getByText('/workspace/a.md')).toBeVisible();
});

for (const c of [
  {
    name: '最终回复输出中显示「正在回复…」',
    events: [
      { type: 'tool-call', runId: 'run_live', toolCallId: 't1', toolName: 'read_file', input: { path: '/workspace/a.md' } },
      { type: 'tool-result', runId: 'run_live', toolCallId: 't1', toolName: 'read_file', output: 'ok' },
      { type: 'text-delta', runId: 'run_live', text: '整理好了，结论是' },
    ],
    expected: /正在回复…/,
  },
  {
    name: '工具参数还在生成时显示正在做什么',
    events: [
      { type: 'tool-call', runId: 'run_live', toolCallId: 't1', toolName: 'read_file', input: { path: '/workspace/a.md' } },
      { type: 'tool-result', runId: 'run_live', toolCallId: 't1', toolName: 'read_file', output: 'ok' },
      { type: 'tool-call', runId: 'run_live', toolCallId: 't2', toolName: 'write_file' },
    ],
    expected: /正在写/,
  },
  {
    name: '上一步失败后显示「上一步出错，正在换个办法」',
    events: [
      { type: 'tool-call', runId: 'run_live', toolCallId: 't1', toolName: 'bash', input: { command: 'cat missing.md' } },
      { type: 'tool-result', runId: 'run_live', toolCallId: 't1', toolName: 'bash', output: { exitCode: 1, stderr: 'No such file' } },
    ],
    expected: /上一步出错，正在换个办法/,
  },
]) {
  test(`实时状态：${c.name}`, async ({ page }) => {
    await mockBaseApi(page, {
      id: CONV_ID,
      botId: BOT_ID,
      title: '实时状态文案',
      activeRun: { id: 'run_live', status: 'running', createdAt: new Date().toISOString() },
      pendingApprovals: [],
      userForms: [],
      messages: [{ id: 'm1', seq: 1, role: 'user', runId: null, content: { role: 'user', content: '开始' } }],
    });
    await page.route(`**/api/conversations/${CONV_ID}/events`, async (route) => {
      const snapshot = {
        type: 'run-snapshot',
        activeRun: { id: 'run_live', botId: BOT_ID, status: 'running', createdAt: new Date().toISOString() },
        pendingApprovals: [],
        followups: [],
        events: c.events,
      };
      return route.fulfill({ status: 200, headers: { ...CORS, 'content-type': 'text/event-stream' }, body: `data: ${JSON.stringify(snapshot)}\n\n` });
    });
    await page.goto(`/b/${BOT_ID}?c=${CONV_ID}`);
    await expect(page.getByRole('button', { name: c.expected })).toBeVisible();
    await expect(page.getByText('正在想下一步')).toHaveCount(0);
  });
}

test('长任务显式计划：update_plan 实时渲染里程碑清单与进度', async ({ page }) => {
  await mockBaseApi(page, {
    id: CONV_ID,
    botId: BOT_ID,
    title: '显式计划测试',
    activeRun: { id: 'run_plan', status: 'running', createdAt: new Date().toISOString() },
    pendingApprovals: [],
    userForms: [],
    messages: [{ id: 'm1', seq: 1, role: 'user', runId: null, content: { role: 'user', content: '做一期视频' } }],
  });
  await page.route(`**/api/conversations/${CONV_ID}/events`, async (route) => {
    const snapshot = {
      type: 'run-snapshot',
      activeRun: { id: 'run_plan', botId: BOT_ID, status: 'running', createdAt: new Date().toISOString() },
      pendingApprovals: [],
      followups: [],
      events: [
        {
          type: 'tool-call',
          runId: 'run_plan',
          toolCallId: 'p1',
          toolName: 'update_plan',
          input: {
            items: [
              { title: '核实数据来源', status: 'completed' },
              { title: '渲染 1080p 成片', status: 'in_progress' },
              { title: '打包并交付', status: 'pending' },
            ],
          },
        },
        { type: 'tool-result', runId: 'run_plan', toolCallId: 'p1', toolName: 'update_plan', output: { ok: true, completed: 1, total: 3 } },
      ],
    };
    return route.fulfill({ status: 200, headers: { ...CORS, 'content-type': 'text/event-stream' }, body: `data: ${JSON.stringify(snapshot)}\n\n` });
  });

  await page.goto(`/b/${BOT_ID}?c=${CONV_ID}`);
  const plan = page.locator('[aria-label="任务进度"]');
  await expect(plan).toBeVisible();
  await expect(plan).toContainText('进度 1/3');
  await expect(plan).toContainText('核实数据来源');
  await expect(plan).toContainText('渲染 1080p 成片');
  await expect(plan).toContainText('打包并交付');
});

test('待我处理收件箱：聚合待审批、待审阅、待确认记忆与近期交付，支持就地处理', async ({ page }) => {
  let approved = false;
  let reviewed = false;
  let memoryApproved = false;
  let routineRerun = false;
  await mockBaseApi(page, { id: CONV_ID, botId: BOT_ID, title: '收件箱测试', activeRun: null, pendingApprovals: [], userForms: [], messages: [] });
  await page.route('**/api/inbox', async (route) => {
    const approvals = approved
      ? []
      : [{
          id: 'apr_e2e1',
          runId: 'run_1',
          conversationId: CONV_ID,
          botId: BOT_ID,
          botName: MOCK_BOT.name,
          botAvatar: MOCK_BOT.avatar,
          conversationTitle: 'EP06 发布任务',
          toolName: 'browser_click',
          input: { ref: '28' },
          reason: '「发布」可能提交表单或对外发布',
          status: 'pending',
          createdAt: new Date().toISOString(),
        }];
    const reviews = reviewed
      ? []
      : [{
          id: 'rev_e2e1',
          botId: BOT_ID,
          botName: MOCK_BOT.name,
          botAvatar: MOCK_BOT.avatar,
          conversationId: CONV_ID,
          conversationTitle: 'EP06 发布任务',
          title: 'EP06 最终成片验收',
          summary: '响度 -16.0 LUFS，封面与字幕已核对。',
          pageId: null,
          path: '/workspace/deliveries/cover.jpg',
          url: null,
          status: 'pending',
          createdAt: new Date().toISOString(),
        }];
    const memories = memoryApproved
      ? []
      : [{
          id: 'mem_e2e1',
          botId: BOT_ID,
          botName: MOCK_BOT.name,
          botAvatar: MOCK_BOT.avatar,
          conversationId: CONV_ID,
          title: '发布时间偏好',
          content: '用户希望抖音视频统一在晚上 20:00 发布。',
          kind: 'feedback',
          trustNote: '读过「网页」的内容之后写的',
          createdAt: new Date().toISOString(),
        }];
    const failedRoutines = routineRerun
      ? []
      : [{
          routineId: 'rtn_e2e1',
          routineName: '每日热点巡检',
          botId: BOT_ID,
          botName: MOCK_BOT.name,
          botAvatar: MOCK_BOT.avatar,
          conversationId: CONV_ID,
          runId: 'run_fail1',
          error: '上游接口限流 429',
          failedAt: new Date().toISOString(),
        }];
    return route.fulfill({
      status: 200,
      headers: CORS,
      json: {
        approvals,
        reviews,
        memories,
        failedRoutines,
        deliveries: [{
          id: 'art_e2e1',
          kind: 'file',
          title: 'cover.jpg',
          path: '/workspace/deliveries/cover.jpg',
          mediaType: 'image/jpeg',
          size: 1024,
          updatedAt: new Date().toISOString(),
          botId: BOT_ID,
          botName: MOCK_BOT.name,
          botAvatar: MOCK_BOT.avatar,
          conversationId: CONV_ID,
          conversationTitle: 'EP06 发布任务',
        }],
        counts: { approvals: approvals.length, reviews: reviews.length, memories: memories.length, failedRoutines: failedRoutines.length, total: approvals.length + reviews.length + memories.length + failedRoutines.length },
      },
    });
  });
  await page.route('**/api/approvals/apr_e2e1', async (route) => {
    approved = true;
    return route.fulfill({ status: 200, headers: CORS, json: { ok: true } });
  });
  await page.route('**/api/reviews/rev_e2e1', async (route) => {
    reviewed = true;
    return route.fulfill({ status: 200, headers: CORS, json: { status: 'approved' } });
  });
  await page.route('**/api/memories/mem_e2e1/approve', async (route) => {
    memoryApproved = true;
    return route.fulfill({ status: 200, headers: CORS, json: { ok: true } });
  });
  await page.route('**/api/routines/rtn_e2e1/run', async (route) => {
    routineRerun = true;
    return route.fulfill({ status: 200, headers: CORS, json: { runId: 'run_retry1' } });
  });

  await page.goto('/inbox');
  await expect(page.getByRole('heading', { name: /待我处理/ })).toBeVisible();
  await expect(page.locator('section[aria-label="待你批准"]')).toBeVisible();
  await expect(page.locator('section[aria-label="待你审阅"]')).toContainText('EP06 最终成片验收');
  await expect(page.locator('section[aria-label="待你确认的记忆"]')).toContainText('晚上 20:00 发布');
  await expect(page.locator('section[aria-label="异常定时任务"]')).toContainText('每日热点巡检');
  await expect(page.locator('section[aria-label="近期交付"]')).toContainText('cover.jpg');

  // 就地批准审批、通过审阅、信任记忆、重跑异常定时任务
  await page.locator('section[aria-label="待你批准"]').getByRole('button', { name: '允许', exact: true }).click();
  await expect(page.locator('section[aria-label="待你批准"]')).toHaveCount(0);

  await page.locator('section[aria-label="待你审阅"]').getByRole('button', { name: '通过', exact: true }).click();
  await expect(page.locator('section[aria-label="待你审阅"]')).toHaveCount(0);

  await page.locator('section[aria-label="待你确认的记忆"]').getByRole('button', { name: '信任并生效', exact: true }).click();
  await expect(page.locator('section[aria-label="待你确认的记忆"]')).toHaveCount(0);

  await page.locator('section[aria-label="异常定时任务"]').getByRole('button', { name: '立即重跑', exact: true }).click();
  await expect(page.locator('section[aria-label="异常定时任务"]')).toHaveCount(0);
  await expect(page.getByText('没有待处理事项')).toBeVisible();
});

test('中断任务断点续跑：展示「从断点继续 →」并附带已完成与待完成阶段续发', async ({ page }) => {
  let sentBody: any = null;
  await mockBaseApi(page, {
    id: CONV_ID,
    botId: BOT_ID,
    title: '断点续跑测试',
    activeRun: null,
    pendingApprovals: [],
    userForms: [],
    runStats: {
      run_resume1: { inputTokens: 12000, cachedInputTokens: 9600, outputTokens: 1600, costUsd: 0.03, durationMs: 20000 },
    },
    messages: [
      { id: 'msg_u1', seq: 1, runId: 'run_resume1', role: 'user', content: { role: 'user', content: '制作短视频并导出封面' }, createdAt: '2026-11-19T10:00:00.000Z' },
      {
        id: 'msg_a1',
        seq: 2,
        runId: 'run_resume1',
        role: 'assistant',
        content: {
          role: 'assistant',
          content: [
            {
              type: 'tool-call',
              toolCallId: 'tc_plan1',
              toolName: 'update_plan',
              input: {
                items: [
                  { title: '生成脚本与分镜', status: 'completed' },
                  { title: '合成配音与字幕', status: 'completed' },
                  { title: '渲染成片并交付', status: 'in_progress' },
                ],
              },
            },
          ],
        },
        createdAt: '2026-11-19T10:00:05.000Z',
      },
      {
        id: 'msg_t1',
        seq: 3,
        runId: 'run_resume1',
        role: 'tool',
        content: {
          role: 'tool',
          content: [{ type: 'tool-result', toolCallId: 'tc_plan1', toolName: 'update_plan', output: { type: 'json', value: { ok: true, completed: 2, total: 3 } } }],
        },
        createdAt: '2026-11-19T10:00:06.000Z',
      },
      {
        id: 'msg_a2',
        seq: 4,
        runId: 'run_resume1',
        role: 'assistant',
        content: { role: 'assistant', content: '⚠️ 任务失败：上游模型超时' },
        createdAt: '2026-11-19T10:00:20.000Z',
      },
    ],
  });

  await page.route('**/api/chat', async (route) => {
    if (route.request().method() === 'POST') {
      sentBody = route.request().postDataJSON();
      return route.fulfill({ status: 200, headers: CORS, json: { runId: 'run_resume2', conversationId: CONV_ID } });
    }
    return route.fallback();
  });

  await page.goto(`/b/${BOT_ID}?c=${CONV_ID}`);
  await expect(page.getByText('13.6k tok · $0.03')).toBeVisible();
  const resumeBtn = page.getByRole('button', { name: '从断点继续 →' });
  await expect(resumeBtn).toBeVisible();
  await expect(page.getByRole('button', { name: '重头再试' })).toBeVisible();

  await resumeBtn.click();
  await expect.poll(() => sentBody).not.toBeNull();
  expect(sentBody.text).toContain('从断点继续');
  expect(sentBody.text).toContain('生成脚本与分镜、合成配音与字幕');
  expect(sentBody.text).toContain('渲染成片并交付');
});

test('表单超时交互：倒计时提醒、409 冲突不丢草稿并支持补填后以消息续发', async ({ page }) => {
  let sentBody: any = null;
  const formId = 'frm_timeout_e2e';
  const expiredFormId = 'frm_expired_e2e';
  await mockBaseApi(page, {
    id: CONV_ID,
    botId: BOT_ID,
    title: '表单超时走查',
    activeRun: { id: 'run_form_live', status: 'waiting_approval', createdAt: new Date().toISOString() },
    pendingApprovals: [],
    userForms: [
      {
        id: expiredFormId,
        runId: 'run_form_old',
        toolCallId: 'tc_old_form',
        title: '历史已过期表单',
        description: '请确认发布渠道',
        fields: [
          { id: 'channel', type: 'select', label: '发布渠道', required: true, options: [{ value: 'mp', label: '公众号' }, { value: 'xhs', label: '小红书' }] },
        ],
        status: 'expired',
        createdAt: '2026-11-19T08:00:00.000Z',
        expiresAt: '2026-11-19T09:00:00.000Z',
      },
      {
        id: formId,
        runId: 'run_form_live',
        toolCallId: 'tc_live_form',
        title: '确认视频规格',
        fields: [
          { id: 'ratio', type: 'select', label: '视频比例', required: true, defaultValue: '9:16', options: [{ value: '9:16', label: '竖屏' }, { value: '16:9', label: '横屏' }] },
          { id: 'duration', type: 'text', label: '目标时长', required: true },
        ],
        status: 'pending',
        createdAt: new Date(Date.now() - 56 * 60_000).toISOString(),
        expiresAt: new Date(Date.now() + 4 * 60_000).toISOString(),
      },
    ],
    messages: [
      { id: 'msg_fu1', seq: 1, runId: 'run_form_old', role: 'user', content: { role: 'user', content: '准备发布' }, createdAt: '2026-11-19T08:00:00.000Z' },
      {
        id: 'msg_fa1',
        seq: 2,
        runId: 'run_form_old',
        role: 'assistant',
        content: { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'tc_old_form', toolName: 'request_user_form', input: { title: '历史已过期表单' } }] },
        createdAt: '2026-11-19T08:00:01.000Z',
      },
      { id: 'msg_fu2', seq: 3, runId: 'run_form_live', role: 'user', content: { role: 'user', content: '剪一个宣传片' }, createdAt: '2026-11-19T09:10:00.000Z' },
    ],
  });

  await page.route(`**/api/user-forms/${formId}/submit`, async (route) => {
    return route.fulfill({ status: 409, headers: CORS, json: { error: '这个表单已超时或关闭', status: 'expired' } });
  });
  await page.route('**/api/chat', async (route) => {
    if (route.request().method() === 'POST') {
      sentBody = route.request().postDataJSON();
      return route.fulfill({ status: 200, headers: CORS, json: { runId: 'run_form_resume', conversationId: CONV_ID } });
    }
    return route.fallback();
  });

  await page.goto(`/b/${BOT_ID}?c=${CONV_ID}`);

  // 1. 历史已过期表单：不再塌成死灰条，点击「补填并继续」可见原问题和选项
  await expect(page.getByText('历史已过期表单')).toBeVisible();
  await page.getByRole('button', { name: '补填并继续' }).click();
  await expect(page.getByText('请确认发布渠道')).toBeVisible();
  await expect(page.getByText('公众号')).toBeVisible();

  // 2. 进行中表单：显示临近超时倒计时与「跳过」按钮
  await expect(page.getByText(/即将超时 · 剩余 \d+ 分钟/)).toBeVisible();
  await expect(page.getByRole('button', { name: '跳过' })).toBeVisible();

  // 3. 填写后点击提交遭遇 409：草稿不丢，自动切为补填续发态，一键以消息发给 Bot 继续
  await page.getByLabel(/目标时长/).fill('45 秒');
  await page.getByRole('button', { name: '提交并继续' }).click();
  await expect(page.getByText(/你填写的内容已完整保留/)).toBeVisible();
  await expect(page.getByLabel(/目标时长/)).toHaveValue('45 秒');
  await page.getByRole('button', { name: '以消息发送给 Bot 继续' }).last().click();

  await expect.poll(() => sentBody).not.toBeNull();
  expect(sentBody.text).toContain('确认视频规格');
  expect(sentBody.text).toContain('竖屏');
  expect(sentBody.text).toContain('45 秒');
});
