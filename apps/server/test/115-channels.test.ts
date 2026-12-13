import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  listChannelAdapters,
  notifyChannels,
  notifyChannelsApprovalResolved,
  notifyChannelsRunEnded,
  registerChannelAdapter,
  startAllChannelListeners,
  type ChannelAdapter,
} from '../src/lib/channels.js';

describe('统一 IM ChannelAdapter 注册中心', () => {
  it('内置注册了全部 5 个官方渠道且支持动态注册/卸载', () => {
    const ids = listChannelAdapters().map((a) => a.id);
    for (const expected of ['telegram', 'feishu', 'wecom', 'slack', 'imessage']) {
      assert.ok(ids.includes(expected), `缺少内置渠道 ${expected}`);
    }
    const unregister = registerChannelAdapter({ id: 'custom-test-channel' });
    assert.ok(listChannelAdapters().some((a) => a.id === 'custom-test-channel'));
    unregister();
    assert.ok(!listChannelAdapters().some((a) => a.id === 'custom-test-channel'));
  });

  it('单个渠道报错不会阻断其余渠道的通知、回调与监听器清理', async () => {
    const events: string[] = [];
    const adapters: ChannelAdapter[] = [
      {
        id: 'broken',
        startListener: () => () => {
          events.push('stop:broken');
          throw new Error('stop boom');
        },
        onNotify: async () => { throw new Error('notify boom'); },
        onRunEnded: async () => { throw new Error('runEnded boom'); },
        onApprovalResolved: async () => { throw new Error('approval boom'); },
      },
      {
        id: 'healthy',
        startListener: () => {
          events.push('start:healthy');
          return () => { events.push('stop:healthy'); };
        },
        onNotify: async (teamId, p) => { events.push(`notify:${teamId}:${p.title}`); },
        onRunEnded: async (convId, _bot, status, reply) => { events.push(`end:${convId}:${status}:${reply}`); },
        onApprovalResolved: async (teamId, id, status) => { events.push(`approve:${teamId}:${id}:${status}`); },
      },
    ];

    const stopAll = await startAllChannelListeners(adapters);
    await notifyChannels('team_1', { kind: 'done', title: '完成', body: 'ok', botName: 'B', conversationId: 'c1' }, adapters);
    await notifyChannelsRunEnded('c1', {} as any, 'succeeded', 'hello', undefined, adapters);
    await notifyChannelsApprovalResolved('team_1', 'ap_1', 'approved', adapters);
    await stopAll();

    assert.deepEqual(events, [
      'start:healthy',
      'notify:team_1:完成',
      'end:c1:succeeded:hello',
      'approve:team_1:ap_1:approved',
      'stop:broken',
      'stop:healthy',
    ]);
  });
});
