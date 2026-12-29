import './unit-env.js';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

// @ts-expect-error sandbox/browser-lifecycle.mjs is plain ESM
const {
  hasActiveVncViewer,
  hasEstablishedPortInProcNetTcp,
  resolveIdleMs,
  shouldCloseIdleSlot,
  shouldEnsureHeadedBrowser,
} = await import('../../../sandbox/browser-lifecycle.mjs');

const SAMPLE_PROC_NET_TCP_IDLE = [
  '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode',
  '   0: 00000000:17C0 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 12345',
  '   1: 0100007F:170C 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 12346',
].join('\n');

const SAMPLE_PROC_NET_TCP_ACTIVE_WS = [
  SAMPLE_PROC_NET_TCP_IDLE,
  '   2: 020012AC:17C0 010012AC:C350 01 00000000:00000000 02:00000000 00000000  1000        0 12347',
].join('\n');

describe('sandbox 浏览器按需启动与闲置自动回收策略', () => {
  it('resolveIdleMs：支持默认值、0 禁用以及最小 30s 保护', () => {
    assert.equal(resolveIdleMs(undefined, 900_000), 900_000);
    assert.equal(resolveIdleMs('', 900_000), 900_000);
    assert.equal(resolveIdleMs('abc', 900_000), 900_000);
    assert.equal(resolveIdleMs('0', 900_000), 0);
    assert.equal(resolveIdleMs('-5', 900_000), 0);
    assert.equal(resolveIdleMs('5000', 900_000), 30_000);
    assert.equal(resolveIdleMs('600000', 900_000), 600_000);
  });

  it('VNC 观看检测：区分 LISTEN（0A）与 ESTABLISHED（01），并支持 LiveView 轮询宽限期', () => {
    assert.equal(hasEstablishedPortInProcNetTcp(SAMPLE_PROC_NET_TCP_IDLE), false, '仅 LISTEN 不算有观看者');
    assert.equal(hasEstablishedPortInProcNetTcp(SAMPLE_PROC_NET_TCP_ACTIVE_WS), true, '6080 ESTABLISHED 判定为活跃 VNC');

    const now = 1_000_000;
    assert.equal(
      hasActiveVncViewer({ now, lastLiveViewAt: now - 10_000, readProcNet: () => SAMPLE_PROC_NET_TCP_IDLE }),
      true,
      '近期轮询过 list_spaces 视为活跃观看',
    );
    assert.equal(
      hasActiveVncViewer({ now, lastLiveViewAt: now - 60_000, readProcNet: () => SAMPLE_PROC_NET_TCP_IDLE }),
      false,
      '无轮询且无 ESTABLISHED 连接视为无人观看',
    );
    assert.equal(
      hasActiveVncViewer({ now, lastLiveViewAt: 0, readProcNet: () => SAMPLE_PROC_NET_TCP_ACTIVE_WS }),
      true,
      '直连 VNC 时即使未轮询也识别为活跃观看',
    );
  });

  it('按需启动：默认不主动拉起，只有有人看 VNC 或显式 eagerStart 时才补拉', () => {
    assert.equal(shouldEnsureHeadedBrowser({ headed: true, eagerStart: false, vncActive: false, anyAlive: false }), false);
    assert.equal(shouldEnsureHeadedBrowser({ headed: true, eagerStart: false, vncActive: true, anyAlive: false }), true);
    assert.equal(shouldEnsureHeadedBrowser({ headed: true, eagerStart: false, vncActive: true, anyAlive: true }), false);
    assert.equal(shouldEnsureHeadedBrowser({ headed: true, eagerStart: true, vncActive: false, anyAlive: false }), true);
    assert.equal(shouldEnsureHeadedBrowser({ headed: false, eagerStart: true, vncActive: true, anyAlive: false }), false);
  });

  it('闲置回收：无人看 VNC 时连同 default 一并回收；有人看 VNC 时只保护当前前台身份', () => {
    const now = 2_000_000;
    const idleMs = 15 * 60 * 1000;
    const defaultSlot = { id: 'default', ctx: {}, launching: null, lastUsedAt: now - idleMs - 1000 };
    const workSlot = { id: 'work', ctx: {}, launching: null, lastUsedAt: now - idleMs - 1000 };

    // 无人看 VNC：default 和其他身份都应收回
    assert.equal(shouldCloseIdleSlot({ slot: defaultSlot, now, idleMs, vncActive: false }), true);
    assert.equal(shouldCloseIdleSlot({ slot: workSlot, now, idleMs, vncActive: false }), true);

    // 有人看 VNC（默认前景为 default）：保护 default，但仍可回收闲置的 work
    assert.equal(shouldCloseIdleSlot({ slot: defaultSlot, now, idleMs, vncActive: true, frontProfile: null }), false);
    assert.equal(shouldCloseIdleSlot({ slot: workSlot, now, idleMs, vncActive: true, frontProfile: null }), true);

    // 有人看 VNC 且切到了 work：保护 work，可回收闲置的 default
    assert.equal(shouldCloseIdleSlot({ slot: workSlot, now, idleMs, vncActive: true, frontProfile: 'work' }), false);
    assert.equal(shouldCloseIdleSlot({ slot: defaultSlot, now, idleMs, vncActive: true, frontProfile: 'work' }), true);

    // 录制 / 录屏 / 人工接管 / 禁用回收 / 未超时：绝不回收
    assert.equal(shouldCloseIdleSlot({ slot: defaultSlot, now, idleMs, recordingOn: true }), false);
    assert.equal(shouldCloseIdleSlot({ slot: defaultSlot, now, idleMs, screenRecording: true }), false);
    assert.equal(shouldCloseIdleSlot({ slot: defaultSlot, now, idleMs, humanSession: true }), false);
    assert.equal(shouldCloseIdleSlot({ slot: defaultSlot, now, idleMs: 0 }), false);
    assert.equal(
      shouldCloseIdleSlot({ slot: { ...defaultSlot, lastUsedAt: now - 60_000 }, now, idleMs }),
      false,
    );
  });
});
