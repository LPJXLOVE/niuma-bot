import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { tool } from 'ai';
import { z } from 'zod';
import { initialGroups, toolsUsedIn, withToolLoading } from '../src/agent/toolsets.js';
import { pruneOldBrowserSnapshots } from '../src/agent/context.js';

const t = () => tool({ description: 'x', inputSchema: z.object({}), execute: async () => ({}) });
const names = ['bash', 'read_file', 'write_file', 'remember', 'browser_navigate', 'browser_click', 'list_secrets', 'browser_fill_secret', 'list_bots', 'delegate_task', 'mcp__notion__search', 'handoff'];
const all = () => Object.fromEntries(names.map((n) => [n, t()]));

describe('按任务加载工具', () => {
  it('根据消息预先加载', () => {
    const g = (text: string, extra: any = {}) => [...initialGroups({ text, usedTools: [], isPrimary: false, trigger: 'user', ...extra })].sort();
    assert.deepEqual(g('把 sales.csv 按地区汇总'), []);
    assert.deepEqual(g('打开 https://example.com 看看'), ['browser']);
    assert.deepEqual(g('用浏览器打开 file:///workspace/a.html'), ['browser']);
    assert.deepEqual(g('用保存的账号登录后台'), ['browser', 'vault']);
    assert.deepEqual(g('把这个任务委派给研究员'), ['team']);
    assert.deepEqual(g('帮我新建一位科技助理'), ['team']);
    assert.deepEqual(g('帮我拉个群讨论首页改版'), ['team']);
    assert.deepEqual(g('Create a research agent'), ['team']);
    assert.deepEqual(g('继续', { trigger: 'callback' }), ['team']);
    assert.deepEqual(g('整理竞品动态', { isPrimary: true }), ['team'], '主 Bot 不依赖显式委派关键词');
    assert.deepEqual(g('整理竞品动态', { trigger: 'delegate' }), ['team']);
    assert.deepEqual(g('继续', { usedTools: ['browser_click'] }), ['browser'], '对话里用过的分组保持加载');
  });

  it('未加载的分组不发给模型；enable_tools 之后从下一步开始可用；不在分组里的工具始终加载', async () => {
    const enabled = initialGroups({ text: '汇总数据', usedTools: [], isPrimary: false, trigger: 'user' });
    const l = withToolLoading(all(), enabled);
    const step1 = l.activeTools();
    assert.ok(step1.includes('bash') && step1.includes('mcp__notion__search') && step1.includes('handoff') && step1.includes('enable_tools'));
    assert.ok(!step1.includes('browser_navigate') && !step1.includes('list_secrets') && !step1.includes('delegate_task'));
    assert.match((l.tools.enable_tools as any).description, /browser：浏览器/);
    await (l.tools.enable_tools as any).execute({ groups: ['vault'] }, {});
    const step2 = l.activeTools();
    assert.ok(step2.includes('browser_fill_secret') && step2.includes('browser_navigate'), 'vault 依赖 browser，一起加载');
    assert.ok(!step2.includes('delegate_task'));
    await (l.tools.enable_tools as any).execute({ groups: ['team'] }, {});
    assert.ok(!l.activeTools().includes('enable_tools'), '全部加载后不再提供 enable_tools');
  });

  it('enable_tools 的说明只列出还没加载的分组（否则模型会重复加载）', () => {
    const l = withToolLoading(all(), new Set(['browser']));
    const d = (l.tools.enable_tools as any).description as string;
    assert.doesNotMatch(d, /- browser：/);
    assert.match(d, /- vault：/);
    assert.match(d, /已经加载、可以直接用的：browser/);
  });

  it('Bot 限定了工具、没有可按需加载的分组时，不加 enable_tools', () => {
    const l = withToolLoading({ bash: t(), read_file: t() }, new Set());
    assert.ok(!('enable_tools' in l.tools));
    assert.deepEqual(l.activeTools(), ['bash', 'read_file']);
  });

  it('从历史里找用过的工具', () => {
    const rows = [
      { role: 'user', content: { role: 'user', content: 'hi' } },
      { role: 'assistant', content: { role: 'assistant', content: [{ type: 'tool-call', toolName: 'browser_click' }, { type: 'text', text: 'x' }] } },
    ];
    assert.deepEqual(toolsUsedIn(rows), ['browser_click']);
  });

  it('低频分组（pages / skills）按意图预加载', () => {
    const g = (text: string) => [...initialGroups({ text, usedTools: [], isPrimary: false, trigger: 'user' })].sort();
    assert.deepEqual(g('帮我做一个 Canvas 数据看板'), ['pages']);
    assert.deepEqual(g('把这个流程保存成技能'), ['skills']);
    assert.deepEqual(g('今天天气怎么样'), []);
  });

  it('折叠多步浏览中较早的 browser_snapshot，只保留最近 2 次完整内容', () => {
    const snap = (url: string, title: string, body: string) => ({
      role: 'tool',
      content: [{ type: 'tool-result', toolCallId: url, toolName: 'browser_snapshot', output: { type: 'text', value: JSON.stringify({ url, title, text: body }) } }],
    });
    const msgs = [
      { role: 'user', content: '查三个页面' },
      snap('https://a.com', 'A', 'A'.repeat(5000)),
      snap('https://b.com', 'B', 'B'.repeat(5000)),
      snap('https://c.com', 'C', 'C'.repeat(5000)),
    ];
    const pruned = pruneOldBrowserSnapshots(msgs, 2);
    const first = JSON.parse((pruned[1].content as any)[0].output.value);
    assert.equal(first.url, 'https://a.com');
    assert.equal(first.title, 'A');
    assert.equal(first.text, undefined);
    assert.match(first.note, /已折叠/);
    // 最近 2 次保持完整
    assert.equal(JSON.parse((pruned[2].content as any)[0].output.value).text.length, 5000);
    assert.equal(JSON.parse((pruned[3].content as any)[0].output.value).text.length, 5000);
  });
});
