import './unit-env.js';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { parseShell } from '../src/lib/shell-parse.js';
import { decide } from '../src/lib/policy.js';
import { applyProposal, cleanInstructions, parseClassification } from '../src/lib/rule-classifier.js';

const bot: any = { approvalMode: 'smart', alwaysAllow: [], approvalRules: [] };

test('命令解析：分隔、管道、重定向、包装命令', () => {
  const p = parseShell('cd a && make 2>/dev/null | tee out.txt');
  assert.equal(p.failed, false);
  assert.deepEqual(p.commands.map((c) => c.argv[0]), ['cd', 'make', 'tee']);
  assert.deepEqual(parseShell('echo hi > /etc/x').commands[0].writes, ['/etc/x']);
  const w = parseShell('sudo env A=1 rm -rf x');
  assert.deepEqual(w.commands[0].argv, ['rm', '-rf', 'x']);
  const n = parseShell(`bash -c "echo $(whoami); ls"`);
  assert.ok(n.commands.some((c) => c.argv[0] === 'whoami'));
});

test('命令解析：看不懂就报失败', () => {
  for (const c of ['echo "x', "echo 'x", 'echo $(ls', '(ls', 'echo hi >', 'cat <(ls)']) assert.equal(parseShell(c).failed, true, c);
});

test('smart：解析失败要问；藏在 bash -c / xargs / eval 里的危险命令要问', () => {
  assert.equal(decide(bot, 'bash', { command: 'echo "x' }).action, 'ask');
  assert.match(decide(bot, 'bash', { command: 'echo "x' }).reason, /无法解析/);
  assert.equal(decide(bot, 'bash', { command: `bash -c 'rm -rf x'` }).action, 'ask');
  assert.equal(decide(bot, 'bash', { command: 'ls | xargs rm' }).action, 'ask');
  assert.equal(decide(bot, 'bash', { command: 'eval "$X"' }).action, 'ask');
  assert.equal(decide(bot, 'bash', { command: 'npm test 2>&1 | tail -5' }).action, 'allow');
  assert.equal(decide(bot, 'Bash', { command: 'git status && ls -la' }).action, 'allow');
  assert.equal(decide(bot, 'Bash', { command: 'git status && npm i' }).action, 'ask');
});

test('分类器输出：声称命中的允许规则必须真的存在', () => {
  const allow = ['允许往 staging 部署'];
  const ok = parseClassification('{"decision":"allow","reason":"是 staging","applied_rule":"允许往 STAGING 部署"}', allow);
  assert.equal(ok.decision, 'allow');
  assert.equal(ok.appliedRule, '允许往 staging 部署');
  assert.equal(parseClassification('{"decision":"allow","reason":"x","applied_rule":"随便编的"}', allow).decision, 'unsure');
  assert.equal(parseClassification('{"decision":"allow","reason":"x"}', allow).decision, 'unsure');
  assert.equal(parseClassification('not json', allow).decision, 'unsure');
});

test('分类器输出：起草规则；replaces 必须是现有规则', () => {
  const allow = ['允许部署到 staging'];
  const c = parseClassification('{"decision":"block","reason":"prod","proposed_allow_rule":"允许部署到 staging 和 dev","replaces":"允许部署到 staging","irreversible":true}', allow);
  assert.equal(c.proposedRule, '允许部署到 staging 和 dev');
  assert.equal(c.replaces, '允许部署到 staging');
  assert.equal(c.irreversible, true);
  assert.equal(parseClassification('{"decision":"unsure","reason":"?","proposed_allow_rule":"A","replaces":"不存在"}', allow).replaces, undefined);
  // allow 的时候不再起草
  assert.equal(parseClassification('{"decision":"allow","reason":"?","applied_rule":"允许部署到 staging","proposed_allow_rule":"A"}', allow).proposedRule, undefined);
});

test('保存起草的规则：替换、追加、去重、上限 20', () => {
  assert.deepEqual(applyProposal(['A', 'B'], 'B2', 'B'), ['A', 'B2']);
  assert.deepEqual(applyProposal(['A'], 'C'), ['A', 'C']);
  assert.equal(applyProposal(['A'], 'a'), null);
  assert.equal(applyProposal(Array.from({ length: 20 }, (_, i) => `r${i}`), 'new'), null);
  assert.equal(applyProposal([], '   '), null);
  assert.equal(cleanInstructions(['  a ', 'A', '', 5, 'x'.repeat(1500)]).length, 2);
  assert.equal(cleanInstructions(['x'.repeat(1500)])[0].length, 1000);
});


import { redis } from '../src/lib/redis.js';
after(() => { redis.disconnect(); });
