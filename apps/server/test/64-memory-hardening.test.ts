import './unit-env.js';
import assert from 'node:assert/strict';
import { it } from 'node:test';
import { MEMORY_DATA_NOTICE, renderMemories, searchMemories, splitMemories, type MemoryRow } from '../src/lib/memory.js';

it('中文无空格查询通过 bigram 命中相关记忆，且精确词优先于 bigram', () => {
  const rows: MemoryRow[] = [
    { id: 'mem_1', kind: 'project', title: '抖音口播规范', content: '所有短视频剪辑必须竖屏 1080x1920，响度控制在 -16 LUFS。', updatedAt: '2026-11-01T00:00:00Z', trust: 'trusted' },
    { id: 'mem_2', kind: 'feedback', title: '邮件格式', content: '给客户的周报邮件用英文开头，附带三点摘要。', updatedAt: '2026-11-10T00:00:00Z', trust: 'trusted' },
    { id: 'mem_3', kind: 'reference', title: '素材库路径', content: 'BGM 与音效素材放在 /workspace/assets/audio。', updatedAt: '2026-11-12T00:00:00Z', trust: 'trusted' },
  ];
  const hits = searchMemories(rows, '帮我做一期视频剪辑');
  assert.equal(hits.length, 1);
  assert.equal(hits[0].id, 'mem_1');
});

it('动态相关性召回：预算吃紧时把与当前问题相关的旧项目记忆优先顶进 inline', () => {
  const pad = '这是与当前任务无关的一段背景记录，用来占满默认字数预算。'.repeat(5);
  const rows: MemoryRow[] = [
    { id: 'mem_old_match', kind: 'project', title: '抖音字幕规范', content: '抖音口播视频底部字幕字号 48px，黑底白字。', updatedAt: '2026-10-01T00:00:00Z', trust: 'trusted' },
    { id: 'mem_new_1', kind: 'feedback', title: '报表口径1', content: `1:${pad}`, updatedAt: '2026-11-18T00:00:00Z', trust: 'trusted' },
    { id: 'mem_new_2', kind: 'feedback', title: '报表口径2', content: `2:${pad}`, updatedAt: '2026-11-17T00:00:00Z', trust: 'trusted' },
  ];
  // 不传 query：按优先级 + 时间，mem_old_match 会被挤到 indexed
  const staticSplit = splitMemories(rows, 150);
  assert.equal(staticSplit.inline.some((m) => m.id === 'mem_old_match'), false);
  assert.equal(staticSplit.recalled.length, 0);

  // 传入当前用户问题：基础 inline 顺序不变（保护 Prompt Cache），相关溢出记忆进 recalled
  const dynamicSplit = splitMemories(rows, 150, '帮我加一下抖音字幕');
  assert.deepEqual(dynamicSplit.inline.map((m) => m.id), staticSplit.inline.map((m) => m.id));
  assert.equal(dynamicSplit.recalled.some((m) => m.id === 'mem_old_match'), true);
  assert.equal(dynamicSplit.indexed.some((m) => m.id === 'mem_old_match'), false);

  const rendered = renderMemories(rows, '帮我加一下抖音字幕', 150);
  assert.ok(rendered.includes(MEMORY_DATA_NOTICE));
  assert.ok(rendered.includes('与当前问题相关的补充记忆'));
  assert.ok(rendered.includes('抖音口播视频底部字幕字号 48px'));
  assert.ok(rendered.includes('更多记忆'));
});

it('团队共享共识：即使新建 Bot 尚无私有记忆，也自动注入全员只读共识与防注入声明', () => {
  const shared: MemoryRow[] = [
    { id: 'tmem_1', kind: 'user', title: '老板风格', content: '所有汇报结论先行，用简洁中文，不要堆砌空话。', updatedAt: '2026-11-19T00:00:00Z' },
  ];
  const renderedNewBot = renderMemories([], undefined, 3000, shared);
  assert.ok(renderedNewBot.includes('团队共享共识（全员只读）'));
  assert.ok(renderedNewBot.includes(MEMORY_DATA_NOTICE));
  assert.ok(renderedNewBot.includes('所有汇报结论先行'));
  assert.equal(renderedNewBot.includes('你的长期记忆'), false);

  const botMem: MemoryRow[] = [
    { id: 'mem_1', kind: 'project', title: '当前项目', content: '本周重点做 EP07 剪辑。', updatedAt: '2026-11-19T00:00:00Z', trust: 'trusted' },
  ];
  const renderedBoth = renderMemories(botMem, undefined, 3000, shared);
  assert.ok(renderedBoth.includes('团队共享共识（全员只读）'));
  assert.ok(renderedBoth.includes('你的长期记忆'));
});
