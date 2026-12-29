import './unit-env.js';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { resolveBrowserMutexScope } from '../src/agent/tools/browser-backend.js';

describe('resolveBrowserMutexScope', () => {
  it('云电脑下不同 owner 的常规操作互不阻塞（各自独立 scope）', () => {
    const a = resolveBrowserMutexScope('cloud', { action: 'wait', owner: 'bot-a', profile: 'default' });
    const b = resolveBrowserMutexScope('cloud', { action: 'click', owner: 'bot-b', profile: 'default' });
    const a2 = resolveBrowserMutexScope('cloud', { action: 'snapshot', owner: 'bot-a', profile: 'default' });
    assert.equal(a, 'default:owner:bot-a');
    assert.equal(b, 'default:owner:bot-b');
    assert.equal(a, a2);
    assert.notEqual(a, b);
  });

  it('云电脑下 list_spaces 只读不加锁，wake / takeover_end / delete_profile 与无 owner 按 profile 加锁', () => {
    assert.equal(resolveBrowserMutexScope('cloud', { action: 'list_spaces', owner: 'bot-a' }), null);
    assert.equal(resolveBrowserMutexScope('cloud', { action: 'wake', owner: 'bot-a', profile: 'p1' }), 'p1');
    assert.equal(resolveBrowserMutexScope('cloud', { action: 'takeover_end', owner: 'bot-a', profile: 'p1' }), 'p1');
    assert.equal(resolveBrowserMutexScope('cloud', { action: 'delete_profile', owner: 'bot-a', profile: 'p1' }), 'p1');
    assert.equal(resolveBrowserMutexScope('cloud', { action: 'click', profile: 'p1' }), 'p1');
  });

  it('本机 Chrome 扩展模式仍按 profile 全局串行', () => {
    const a = resolveBrowserMutexScope('local', { action: 'click', owner: 'bot-a', profile: 'default' });
    const b = resolveBrowserMutexScope('local', { action: 'wait', owner: 'bot-b', profile: 'default' });
    assert.equal(a, 'default');
    assert.equal(b, 'default');
  });
});
