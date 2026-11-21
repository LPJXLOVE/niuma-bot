import test from 'node:test';
import assert from 'node:assert/strict';
import { isStaleSessionFailure } from '../src/lib/stale-session.js';

test('Claude Code：No conversation found 视为会话失效', () => {
  assert.equal(isStaleSessionFailure({ resumed: true, stderr: 'No conversation found with session ID: abc', failure: 'x', engine: 'claude-code' }), true);
});

test('Claude Code：error_during_execution 且一轮未跑 视为会话失效', () => {
  assert.equal(isStaleSessionFailure({ resumed: true, failure: 'Claude Code 执行失败（error_during_execution）', engine: 'claude-code', turns: 0 }), true);
  assert.equal(isStaleSessionFailure({ resumed: true, failure: 'Claude Code 执行失败（error_during_execution）', engine: 'claude-code', turns: 3 }), false);
});

test('没有续接会话时不判定为失效，普通错误也不判定', () => {
  assert.equal(isStaleSessionFailure({ resumed: false, stderr: 'No conversation found', failure: 'x' }), false);
  assert.equal(isStaleSessionFailure({ resumed: true, failure: '429 rate limit', engine: 'codex' }), false);
});
