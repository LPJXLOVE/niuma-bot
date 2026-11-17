import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import { API, MOCK_LLM, T } from './env.js';
import { addMember, chat, Client, lastToolOutput, mockBot, newTeam, waitRun } from './helpers.js';

process.env.SECRET_KEY ??= 'unit-test-key';
const R = await import('../src/lib/image-gen.js');
const LOG = `http://127.0.0.1:${T.mockPort}/__image-log`;
const log = async () => (await (await fetch(LOG)).json()) as any[];

describe('图片生成：规则', () => {
  it('宽高比换成服务商常见的尺寸', () => {
    assert.equal(R.sizeFor(undefined), '1024x1024');
    assert.equal(R.sizeFor('16:9'), '1536x1024');
    assert.equal(R.sizeFor('9:16'), '1024x1536');
  });

  it('读出 PNG / JPEG 的宽高；按文件头判断格式', () => {
    const png = Buffer.alloc(33); Buffer.from('89504e470d0a1a0a', 'hex').copy(png); png.writeUInt32BE(640, 16); png.writeUInt32BE(480, 20);
    assert.deepEqual(R.imageDimensions(png), { width: 640, height: 480 });
    const jpg = Buffer.from('ffd8ffe00004000000ffc0000b08012c00c8010000', 'hex');
    assert.deepEqual(R.imageDimensions(jpg), { width: 200, height: 300 });
    assert.equal(R.imageDimensions(Buffer.from('not an image')), null);
    assert.equal(R.sniffImage(Buffer.from('89504e470d0a1a0a', 'hex')).ext, 'png');
    assert.equal(R.sniffImage(Buffer.from('ffd8ffe000', 'hex')).ext, 'jpg');
  });

  it('模型名看起来是图片模型：拉取模型时分到「图片模型」里', () => {
    for (const id of ['gpt-image-1', 'dall-e-3', 'black-forest-labs/FLUX.1-schnell', 'cogview-4-250304', 'Kwai-Kolors/Kolors', 'grok-2-image', 'imagen-3.0']) assert.equal(R.isImageModelId(id), true, id);
    for (const id of ['gpt-5', 'deepseek-chat', 'glm-4.6', 'claude-sonnet-5-5', 'qwen-max']) assert.equal(R.isImageModelId(id), false, id);
  });

  it('服务商的错误：内容拦截要提示「换描述」，其他按状态码说明', () => {
    assert.match(R.explainImageError(400, '{"error":{"code":"content_policy_violation","message":"nope"}}'), /内容安全策略.*换一个描述/);
    assert.match(R.explainImageError(401, '{}'), /API Key/);
    assert.match(R.explainImageError(400, '{"code":"invalid-argument","error":"Incorrect API key provided. You can obtain an API key from https://console.x.ai."}'), /API Key/);
    assert.match(R.explainImageError(404, 'Not Found'), /没有图片生成接口/);
    assert.match(R.explainImageError(429, '{}'), /限流/);
    assert.match(R.explainImageError(500, 'boom'), /图片生成失败（500）/);
  });
});

describe('图片生成：和对话模型一样——服务商登记模型，Bot 自己选', () => {
  let c: Client, member: Client, botA: string, botB: string, provA: string, provB: string;
  const call = async (bot: string, args: unknown, conv?: string) => {
    const r = await chat(c, bot, `调用工具 generate_image ${JSON.stringify(args)}`, conv);
    return { out: lastToolOutput(await waitRun(c, r.conversationId)), conv: r.conversationId };
  };
  const setImageModel = (bot: string, imageModel: unknown) => c.req('PATCH', `/api/bots/${bot}`, { agentConfig: { imageModel } });
  before(async () => {
    const t = await newTeam('图片生成');
    c = t.c;
    member = await addMember(c, t.teamId, `img${Date.now()}@test.local`, 'member');
    provA = (await c.ok<any>('POST', '/api/providers', { name: '图片服务甲', kind: 'openai-compatible', baseUrl: MOCK_LLM, apiKey: 'sk-image-a', models: ['mock-1'], imageModels: ['mock-image-a', 'mock-image-a2'], imagePriceUsd: 0.04 })).id;
    provB = (await c.ok<any>('POST', '/api/providers', { name: '图片服务乙', kind: 'openai-compatible', baseUrl: MOCK_LLM, apiKey: 'sk-image-b', models: ['mock-1'], imageModels: ['mock-image-b'] })).id;
    botA = (await mockBot(c, { name: '画师甲', approvalMode: 'auto' })).id;
    botB = (await mockBot(c, { name: '画师乙', approvalMode: 'auto' })).id;
  });

  it('服务商里登记图片模型和单张估价，和对话模型分开；修改后保留', async () => {
    const list = await c.ok<any[]>('GET', '/api/providers');
    const a = list.find((p) => p.id === provA);
    assert.deepEqual(a.imageModels, ['mock-image-a', 'mock-image-a2']);
    assert.equal(a.imagePriceUsd, 0.04);
    assert.deepEqual(a.models, ['mock-1'], '对话模型列表里没有图片模型');
    const patched = await c.ok<any>('PATCH', `/api/providers/${provA}`, { imageModels: ['mock-image-a', 'mock-image-a2', 'mock-image-a3'] });
    assert.equal(patched.imageModels.length, 3);
    assert.equal(patched.imagePriceUsd, 0.04, '没改的字段不变');
    await c.ok('PATCH', `/api/providers/${provA}`, { imageModels: ['mock-image-a', 'mock-image-a2'] });
    // 拉取对话模型列表不会冲掉手动登记的图片模型
    const fetched = await c.ok<any>('POST', `/api/providers/${provA}/fetch-models`);
    assert.ok(fetched.imageModels.includes('mock-image-a'));
    // 表单里「检测连接并拉取模型」：保存前可用；编辑时不填 Key 用已保存的；不写库
    const probe = await c.ok<any>('POST', '/api/providers/probe', { kind: 'openai-compatible', baseUrl: MOCK_LLM, apiKey: 'sk-x' });
    assert.equal(probe.ok, true);
    assert.ok(Array.isArray(probe.models) && Array.isArray(probe.imageModels));
    const probeSaved = await c.ok<any>('POST', '/api/providers/probe', { id: provA, kind: 'openai-compatible', baseUrl: MOCK_LLM });
    assert.equal(probeSaved.ok, true);
    const bad = await c.ok<any>('POST', '/api/providers/probe', { kind: 'openai-compatible', baseUrl: 'http://127.0.0.1:1/v1' });
    assert.equal(bad.ok, false, '连不上时返回错误，不抛 500');
    const after = (await c.ok<any[]>('GET', '/api/providers')).find((p) => p.id === provA);
    assert.deepEqual(after.imageModels, fetched.imageModels, 'probe 不改已保存的服务商');
  });

  it('没给 Bot 选图片模型时：没有这个工具；Bot 被告知去哪里设置', async () => {
    const { out } = await call(botA, { description: '一只猫' });
    assert.equal(out, undefined, '没选图片模型，工具不给 Bot');
    const r = await chat(c, botA, '帮我生成一张春天的图片');
    const d = await waitRun(c, r.conversationId);
    const text = JSON.stringify(d.messages[d.messages.length - 1].content);
    assert.match(text, /图片模型/);
    assert.match(text, new RegExp(`/b/${botA}/settings`));
    const other = await chat(c, botA, '今天天气怎么样');
    assert.doesNotMatch(JSON.stringify((await waitRun(c, other.conversationId)).messages.at(-1).content), /图片模型/);
  });

  it('每个 Bot 单独选：服务商要属于团队、不能是 Anthropic', async () => {
    const anth = await c.ok<any>('POST', '/api/providers', { name: '克劳德', kind: 'anthropic', apiKey: 'sk-x', models: ['claude-x'] });
    const bad = await setImageModel(botA, { providerId: anth.id, modelId: 'x' });
    assert.equal(bad.status, 400);
    assert.match(bad.json.error, /Anthropic/);
    assert.equal((await setImageModel(botA, { providerId: 'prov_nope', modelId: 'x' })).status, 404);
    const { c: other } = await newTeam('别的团队');
    const foreign = await other.ok<any>('POST', '/api/providers', { name: '别人的', kind: 'openai', apiKey: 'sk-y', imageModels: ['m'] });
    assert.equal((await setImageModel(botA, { providerId: foreign.id, modelId: 'm' })).status, 404, '别的团队的服务商不能选');
    assert.equal((await setImageModel(botA, { providerId: provA, modelId: 'mock-image-a' })).status, 200);
    assert.equal((await setImageModel(botB, { providerId: provB, modelId: 'mock-image-b' })).status, 200);
  });

  it('Bot 生成图片：用自己选的模型和服务商的密钥；存进工作区、登记为成果、能打开', async () => {
    const a = await call(botA, { description: '雨后的城市夜景，霓虹灯', aspectRatio: '16:9' });
    assert.equal(a.out.ok, true, JSON.stringify(a.out));
    assert.match(a.out.path, /^\/workspace\/images\/.+\.png$/);
    let last = (await log()).at(-1);
    assert.equal(last.model, 'mock-image-a');
    assert.equal(last.auth, 'Bearer sk-image-a');
    assert.equal(last.size, '1536x1024');
    const b = await call(botB, { description: '另一个画师画的' });
    assert.equal(b.out.ok, true);
    last = (await log()).at(-1);
    assert.equal(last.model, 'mock-image-b', '另一个 Bot 用它自己选的模型');
    assert.equal(last.auth, 'Bearer sk-image-b');
    const files = await c.ok<any[]>('GET', '/api/artifacts?kind=file');
    assert.ok(files.some((f) => f.path === a.out.path && f.mediaType === 'image/png'));
    const media = await fetch(`${API}/api/bots/${botA}/media?path=${encodeURIComponent(a.out.path)}`, { headers: { cookie: c.cookie } });
    assert.equal(media.status, 200);
    assert.equal(media.headers.get('content-type'), 'image/png');
  });

  it('服务商不认尺寸：自动降级；被安全策略拦截：告诉 Bot 换描述；链接形式的图片；没有图片接口', async () => {
    const before = (await log()).length;
    assert.equal((await call(botA, { description: 'MOCK_NO_SIZE 竖版海报', aspectRatio: '9:16' })).out.ok, true);
    assert.deepEqual((await log()).slice(before).map((e) => e.size), ['1024x1536', '1024x1024']);
    const blocked = await call(botA, { description: 'MOCK_BLOCK 不该画的' });
    assert.match(blocked.out.error, /内容安全策略.*换一个描述/);
    assert.equal((await call(botA, { description: 'MOCK_URL 链接形式' })).out.ok, true);
    assert.match((await call(botA, { description: 'MOCK_NOT_FOUND 测试' })).out.error, /没有图片生成接口/);
  });

  it('参考图走 /images/edits', async () => {
    const first = await call(botA, { description: '一只小狗', name: 'dog' });
    const before = (await log()).length;
    const { out } = await call(botA, { description: '把它改成水彩风格', referenceImages: [first.out.path] }, first.conv);
    assert.equal(out.ok, true, JSON.stringify(out));
    const e = (await log()).slice(before)[0];
    assert.match(e.path, /\/images\/edits$/);
    assert.equal(e.files, 1);
    assert.match((await call(botA, { description: '随便画点什么', referenceImages: ['/workspace/nope.png'] }, first.conv)).out.error, /读不到参考图/);
  });

  it('服务商页的「测试图片」：用选的模型生成一张，返回预览、耗时、尺寸，并计数', async () => {
    const t = await c.ok<any>('POST', `/api/providers/${provA}/test-image`, { modelId: 'mock-image-a2', prompt: '一朵向日葵，油画风格' });
    assert.equal(t.ok, true);
    assert.match(t.dataUrl, /^data:image\/png;base64,/);
    assert.equal(t.width, 1);
    assert.ok(t.latencyMs >= 0);
    const last = (await log()).at(-1);
    assert.equal(last.model, 'mock-image-a2');
    assert.equal(last.prompt, '一朵向日葵，油画风格');
    const bad = await c.ok<any>('POST', `/api/providers/${provA}/test-image`, { modelId: 'mock-image-a', prompt: 'MOCK_BLOCK 不该画的' });
    assert.equal(bad.ok, false);
    assert.match(bad.error, /内容安全策略/);
    const anth = (await c.ok<any[]>('GET', '/api/providers')).find((p) => p.kind === 'anthropic');
    assert.equal((await c.req('POST', `/api/providers/${anth.id}/test-image`, { modelId: 'x' })).status, 400);
  });

  it('每日上限是团队级设置（在用量页），只有管理员能改；到了上限就拒绝；0 = 不限制', async () => {
    assert.equal((await member.req('PUT', '/api/settings/image-limit', { dailyLimit: 5 })).status, 403);
    const g = await c.ok<any>('GET', '/api/settings/image-limit');
    assert.equal(g.dailyLimit, 50, '默认 50 张');
    assert.ok(g.last24h > 0);
    assert.ok(Object.values(g.byModel30d ?? {}).reduce((a: number, b: any) => a + b, 0) >= g.last24h, '按模型统计近 30 天张数');
    assert.equal((await member.ok<any>('GET', '/api/settings/image-limit')).dailyLimit, 50, '成员能看到');
    await c.ok('PUT', '/api/settings/image-limit', { dailyLimit: g.last24h + 1 });
    assert.equal((await call(botA, { description: '上限内的最后一张' })).out.ok, true);
    const over = await call(botB, { description: '超过上限的一张' });
    assert.match(over.out.error, /达到团队设置的上限/);
    assert.match(over.out.error, /不要再尝试/);
    assert.equal((await c.ok<any>('POST', `/api/providers/${provA}/test-image`, { modelId: 'mock-image-a' })).ok, false, '测试按钮也受上限约束');
    await c.ok('PUT', '/api/settings/image-limit', { dailyLimit: 0 });
    assert.equal((await call(botB, { description: '不限制了' })).out.ok, true);
    assert.equal((await c.req('PUT', '/api/settings/image-limit', { dailyLimit: -1 })).status, 400);
  });

  it('用量页：张数按 Bot 统计，估价用服务商上填的单价（乙没填单价就不估）', async () => {
    const u = (await c.ok<any>('GET', '/api/usage?days=7')).images;
    assert.ok(u.count >= 6);
    assert.ok(u.byBot[botA].count >= 4);
    assert.ok(u.byBot[botB].count >= 2);
    assert.ok(u.tests >= 1);
    assert.ok(u.costUsd > 0);
    assert.ok(Math.abs(u.byBot[botA].costUsd - u.byBot[botA].count * 0.04) < 1e-6, '甲每张 0.04');
    assert.equal(u.byBot[botB].costUsd, null, '乙没填单价');
    assert.equal(Object.values(u.daily).reduce((a: number, b: any) => a + b, 0), u.count);
  });

  it('选的服务商被删除后：Bot 不再有这个工具；其他 Bot 不受影响', async () => {
    await c.ok('DELETE', `/api/providers/${provB}`);
    assert.equal((await call(botB, { description: '服务商没了' })).out, undefined);
    assert.equal((await call(botA, { description: '甲还在' })).out.ok, true);
    await c.ok('PATCH', `/api/bots/${botA}`, { agentConfig: { imageModel: null } });
    assert.equal((await call(botA, { description: '取消选择后' })).out, undefined);
  });
});
