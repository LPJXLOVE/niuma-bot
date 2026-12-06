import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import { MOCK_LLM } from './env.js';
import { chat, Client, newTeam, sleep, waitRun } from './helpers.js';

const text = (m: any) => {
  const c = m.content.content;
  if (typeof c === 'string') return c;
  return c.filter((p: any) => p.type === 'text').map((p: any) => p.text).join('');
};

/**
 * 主模型出故障时切换到备用模型（src/agent/run.ts）。
 * 第二次调用 streamText 时，旧的 steering 对象不能复用（AI SDK 会直接报错），
 * 所以这条路径以前一切换就失败；追加消息要能在新的调用里重新送达。
 */
describe('切换备用模型', () => {
  let c: Client, provider: string;
  const bot = async (modelId: string) =>
    (await c.ok<{ id: string }>('POST', '/api/bots', { name: `备用-${modelId}`, providerId: provider, modelId, approvalMode: 'auto', agentConfig: { fallbackModel: { providerId: provider, modelId: 'mock-1' } } })).id;

  before(async () => {
    ({ c } = await newTeam('备用模型'));
    provider = (await c.ok<{ id: string }>('POST', '/api/providers', { name: 'Mock', kind: 'openai-compatible', baseUrl: MOCK_LLM, apiKey: 'sk-test', models: ['mock-1', 'mock-down', 'mock-flaky'] })).id;
  });

  it('主模型一开始就不可用：切到备用模型完成', async () => {
    const r = await chat(c, await bot('mock-down'), '你好');
    const d = await waitRun(c, r.conversationId);
    assert.equal(text(d.messages.at(-1)), '收到：你好');
  });

  it('做到一半主模型出故障：切换后接着做，中途追加的消息仍然送达', async () => {
    const b = await bot('mock-flaky');
    const r = await chat(c, b, '慢慢做');
    await sleep(500);
    const f = await c.ok<any>('POST', '/api/chat', { botId: b, conversationId: r.conversationId, text: '顺便说声你好' });
    assert.equal(f.queued, true);
    let d: any;
    for (let i = 0; i < 60; i++) {
      d = await waitRun(c, r.conversationId);
      if (d.messages.some((m: any) => /收到：顺便说声你好/.test(text(m))) && !d.followups.length) break;
      await sleep(500);
    }
    const roles = d.messages.map((m: any) => m.role);
    // 第一步（主模型）的工具调用和结果保留，追加的消息在备用模型那一段送达并得到回复
    assert.deepEqual(roles, ['user', 'assistant', 'tool', 'user', 'assistant'], JSON.stringify(d.messages.map((m: any) => [m.role, text(m).slice(0, 30)])));
    assert.equal(text(d.messages[3]), '顺便说声你好');
    assert.equal(text(d.messages[4]), '收到：顺便说声你好');
    assert.equal(d.followups.length, 0);
    assert.ok(d.messages.every((m: any) => m.runId === r.runId), '同一次运行里完成，没有另开一轮');
  });
});
