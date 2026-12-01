import './unit-env.js';
import assert from 'node:assert/strict';
import { it } from 'node:test';
import { checkDelegationAllowed } from '../src/agent/tools/builtin.js';
import { teamContext } from '../src/agent/prompt.js';

it('指挥链硬守卫：专业 Bot 不能反向 delegate_task 或 transfer_task 给主协调者', () => {
  const d = checkDelegationAllowed({ callerIsPrimary: false, targetIsPrimary: true, targetName: 'Chief of Staff', transfer: false });
  assert.equal(d.ok, false);
  if (!d.ok) {
    assert.match(d.error, /主协调者/);
    assert.match(d.error, /request_human_takeover/);
    assert.match(d.error, /ask_bot/);
  }
  const t = checkDelegationAllowed({ callerIsPrimary: false, targetIsPrimary: true, targetName: 'Chief of Staff', transfer: true });
  assert.equal(t.ok, false);
});

it('指挥链放行：主 Bot 派活给专业 Bot、专业 Bot 派活给平级专业 Bot 均允许', () => {
  assert.deepEqual(
    checkDelegationAllowed({ callerIsPrimary: true, targetIsPrimary: false, targetName: '科技博主', transfer: false }),
    { ok: true },
  );
  assert.deepEqual(
    checkDelegationAllowed({ callerIsPrimary: false, targetIsPrimary: false, targetName: 'Claude 视频剪辑', transfer: false }),
    { ok: true },
  );
});

it('teamContext 对专业 Bot 明确标注主协调者身份与同源浏览器边界', () => {
  const ctx = teamContext(
    [
      { id: 'bot_cos', name: 'Chief of Staff', role: '统筹分派', ready: true, isPrimary: true },
      { id: 'bot_edit', name: 'Claude 视频剪辑', role: '负责视频剪辑', ready: true, isPrimary: false },
    ],
    'user',
    false,
    false,
    true,
  );
  assert.match(ctx, /Chief of Staff（bot_cos｜主协调者·不接一线执行）/);
  assert.match(ctx, /共用同一台云电脑浏览器/);
  assert.match(ctx, /request_human_takeover/);
});
