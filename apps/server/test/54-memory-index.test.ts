import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cleanMemory, looksSensitive, renderMemories, searchMemories, splitMemories, titleOf } from '../src/lib/memory.js';

const mk = (id: string, content: string, kind: string | null, day: number, title?: string) => ({ id, content, kind, title, updatedAt: new Date(2026, 10, day) });

test('少量记忆：全文放进提示词，带类型标签', () => {
  const out = renderMemories([mk('m1', '金额用万元：老板看数字不看零头', 'feedback', 2), mk('m2', '用户是财务总监', 'user', 1)]);
  assert.match(out, /\(m1\) \[做法反馈\] 金额用万元/);
  assert.match(out, /\(m2\) \[关于用户\] 用户是财务总监/);
  assert.doesNotMatch(out, /更多记忆/);
  assert.equal(renderMemories([]), '');
});

test('记忆多：行为类优先全文，放不下的只列标题，且一条不丢', () => {
  const long = 'x'.repeat(400);
  const all = [
    ...Array.from({ length: 12 }, (_, i) => mk(`p${i}`, `项目 ${i} ${long}`, 'project', 10 + i, `项目${i}`)),
    mk('f1', '以后周报用表格', 'feedback', 1),
    mk('u1', '用户叫小王', 'user', 2),
  ];
  const { inline, indexed } = splitMemories(all, 1000);
  assert.ok(inline.some((m) => m.id === 'f1') && inline.some((m) => m.id === 'u1'));
  assert.ok(indexed.length >= 3);
  assert.ok(!indexed.some((m) => m.id === 'f1' || m.id === 'u1'));
  assert.equal(inline.length + indexed.length, all.length);
  const out = renderMemories(all);
  assert.match(out, /更多记忆/);
  assert.match(out, /recall/);
  // 索引里只有标题，没有 400 字的正文
  const full = renderMemories(all);
  const p0 = full.split('\n').find((l) => l.includes('(p0)'))!;
  assert.ok(p0.length < 60, '最旧的项目记忆放不下，只列标题');
  assert.match(full, /\(p0\) \[项目进展\] 项目0/);
});

test('旧数据（没有类型和标题）也能正常显示', () => {
  const m = mk('m1', '偏好简洁的回复', null, 1);
  assert.equal(titleOf(m), '偏好简洁的回复');
  assert.equal(titleOf({ content: 'a'.repeat(100), title: null }).length, 41);
  assert.match(renderMemories([m]), /\(m1\) 偏好简洁的回复/);
});

test('recall 搜索：标题命中比正文命中靠前', () => {
  const all = [mk('a', '部署流程在 wiki 里', 'reference', 1, '部署'), mk('b', '上次部署出过问题', 'project', 5, '事故'), mk('c', '无关', 'user', 3)];
  assert.deepEqual(searchMemories(all, '部署').map((m) => m.id), ['a', 'b']);
  assert.deepEqual(searchMemories(all, '不存在'), []);
  assert.deepEqual(searchMemories(all, '  '), []);
});

test('写入清理：类型白名单、长度、敏感信息', () => {
  assert.equal(cleanMemory({ content: '  ' }), null);
  assert.equal(cleanMemory({ content: 'x', kind: 'bogus' })!.kind, null);
  assert.equal(cleanMemory({ content: 'x', kind: 'feedback' })!.kind, 'feedback');
  assert.equal(cleanMemory({ content: 'x'.repeat(900) })!.content.length, 500);
  assert.equal(cleanMemory({ content: 'x', title: 't'.repeat(90) })!.title!.length, 40);
  assert.ok(looksSensitive('我的密码是 hunter2222'));
  assert.ok(looksSensitive('key sk-abcdefghijklmnopqrstuvwxyz'));
  assert.ok(!looksSensitive('以后周报用表格'));
});
