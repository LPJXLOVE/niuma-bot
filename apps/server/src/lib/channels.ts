import type { NotificationKind } from '@openbot/contracts';
import type { schema } from '../db/index.js';

export type ChannelRunStatus = 'succeeded' | 'failed' | 'cancelled';
export type ChannelApprovalStatus = 'approved' | 'denied' | 'expired';

export interface ChannelNotificationPayload {
  kind: NotificationKind;
  title: string;
  body: string;
  botName: string;
  conversationId: string | null;
  approvalId?: string;
  noAlways?: boolean;
  findings?: { id: string; title: string }[];
}

export interface ChannelAdapter {
  readonly id: string;
  /** 启动长连接或轮询监听器（由 Worker 通道主节点调用），返回停止函数 */
  startListener?: () => (() => void | Promise<void>) | Promise<() => void | Promise<void>>;
  /** 推送通知 / 审批卡片到外部渠道 */
  onNotify?: (teamId: string, payload: ChannelNotificationPayload) => Promise<void>;
  /** 任务结束时向对应外部聊天回传最终结果 */
  onRunEnded?: (
    conversationId: string,
    bot: typeof schema.bots.$inferSelect,
    status: ChannelRunStatus,
    reply: string,
    error?: string,
  ) => Promise<void>;
  /** 审批已处理时刷新或收起外部渠道里的审批按钮/卡片 */
  onApprovalResolved?: (teamId: string, approvalId: string, status: ChannelApprovalStatus) => Promise<void>;
}

const builtInAdapters: ChannelAdapter[] = [
  {
    id: 'telegram',
    startListener: async () => {
      const { startTelegramManager } = await import('./telegram/poller.js');
      return startTelegramManager();
    },
    onNotify: async (teamId, payload) => {
      const { telegramNotify } = await import('./telegram/service.js');
      await telegramNotify(teamId, payload);
    },
    onRunEnded: async (conversationId, bot, status, reply, error) => {
      const { telegramRunEnded } = await import('./telegram/service.js');
      await telegramRunEnded(conversationId, bot, status, reply, error);
    },
    onApprovalResolved: async (teamId, approvalId, status) => {
      const { telegramApprovalResolved } = await import('./telegram/service.js');
      await telegramApprovalResolved(teamId, approvalId, status);
    },
  },
  {
    id: 'feishu',
    startListener: async () => {
      // 测试环境用模拟的飞书接口，只测事件回调方式
      if (process.env.NODE_ENV === 'test') return () => {};
      const { startFeishuManager } = await import('./feishu/ws.js');
      return startFeishuManager();
    },
    onNotify: async (teamId, payload) => {
      const { feishuNotify } = await import('./feishu/service.js');
      await feishuNotify(teamId, payload);
    },
    onRunEnded: async (conversationId, bot, status, reply, error) => {
      const { feishuRunEnded } = await import('./feishu/service.js');
      await feishuRunEnded(conversationId, bot, status, reply, error);
    },
    onApprovalResolved: async (teamId, approvalId, status) => {
      const { feishuApprovalResolved } = await import('./feishu/service.js');
      await feishuApprovalResolved(teamId, approvalId, status);
    },
  },
  {
    id: 'wecom',
    onNotify: async (teamId, payload) => {
      const { wecomNotify } = await import('./wecom/service.js');
      await wecomNotify(teamId, payload);
    },
    onRunEnded: async (conversationId, bot, status, reply, error) => {
      const { wecomRunEnded } = await import('./wecom/service.js');
      await wecomRunEnded(conversationId, bot, status, reply, error);
    },
    onApprovalResolved: async (teamId, approvalId, status) => {
      const { wecomApprovalResolved } = await import('./wecom/service.js');
      await wecomApprovalResolved(teamId, approvalId, status);
    },
  },
  {
    id: 'slack',
    startListener: async () => {
      const { startSlackManager } = await import('./slack/socket.js');
      return startSlackManager();
    },
    onNotify: async (teamId, payload) => {
      const { slackNotify } = await import('./slack/service.js');
      await slackNotify(teamId, payload);
    },
    onRunEnded: async (conversationId, bot, status, reply, error) => {
      const { slackRunEnded } = await import('./slack/service.js');
      await slackRunEnded(conversationId, bot, status, reply, error);
    },
    onApprovalResolved: async (teamId, approvalId, status) => {
      const { slackApprovalResolved } = await import('./slack/service.js');
      await slackApprovalResolved(teamId, approvalId, status);
    },
  },
  {
    id: 'imessage',
    startListener: async () => {
      const { pollImessage } = await import('./imessage.js');
      // iMessage：每几秒读一次本机「信息」的新消息（没有配置、没有权限时什么都不做）
      let busy = false;
      const timer = setInterval(async () => {
        if (busy) return;
        busy = true;
        await pollImessage().catch((e) => console.error('[imessage]', e?.message ?? e));
        busy = false;
      }, Number(process.env.IMESSAGE_POLL_MS || 5000));
      return () => clearInterval(timer);
    },
    onNotify: async (_teamId, payload) => {
      const { imessageNotify } = await import('./imessage.js');
      await imessageNotify({
        kind: payload.kind,
        title: payload.title,
        body: payload.body,
        botName: payload.botName,
        conversationId: payload.conversationId,
      });
    },
    onRunEnded: async (conversationId, bot, status, reply, error) => {
      const { imessageRunEnded } = await import('./imessage.js');
      await imessageRunEnded(conversationId, bot, status, reply, error);
    },
  },
];

const adapters: ChannelAdapter[] = [...builtInAdapters];

export function listChannelAdapters(): readonly ChannelAdapter[] {
  return adapters;
}

/** 注册自定义渠道适配器（返回取消注册函数，便于扩展与测试隔离） */
export function registerChannelAdapter(adapter: ChannelAdapter): () => void {
  const idx = adapters.findIndex((a) => a.id === adapter.id);
  if (idx >= 0) adapters[idx] = adapter;
  else adapters.push(adapter);
  return () => {
    const i = adapters.indexOf(adapter);
    if (i >= 0) adapters.splice(i, 1);
  };
}

/** 启动所有带监听器的渠道，返回统一停止函数 */
export async function startAllChannelListeners(list: readonly ChannelAdapter[] = adapters): Promise<() => Promise<void>> {
  const stoppers: { id: string; stop: () => void | Promise<void> }[] = [];
  for (const adapter of list) {
    if (!adapter.startListener) continue;
    try {
      const stop = await adapter.startListener();
      stoppers.push({ id: adapter.id, stop });
    } catch (e) {
      console.error(`[${adapter.id}] start failed:`, e);
    }
  }
  return async () => {
    for (const { id, stop } of stoppers) {
      try {
        await stop();
      } catch (e) {
        console.error(`[${id}] stop failed:`, e);
      }
    }
  };
}

export async function notifyChannels(teamId: string, payload: ChannelNotificationPayload, list: readonly ChannelAdapter[] = adapters): Promise<void> {
  for (const adapter of list) {
    if (!adapter.onNotify) continue;
    try {
      await adapter.onNotify(teamId, payload);
    } catch (e) {
      console.error(`[${adapter.id}]`, e);
    }
  }
}

export async function notifyChannelsRunEnded(
  conversationId: string,
  bot: typeof schema.bots.$inferSelect,
  status: ChannelRunStatus,
  reply: string,
  error?: string,
  list: readonly ChannelAdapter[] = adapters,
): Promise<void> {
  for (const adapter of list) {
    if (!adapter.onRunEnded) continue;
    try {
      await adapter.onRunEnded(conversationId, bot, status, reply, error);
    } catch (e) {
      console.error(`[${adapter.id}]`, e);
    }
  }
}

export async function notifyChannelsApprovalResolved(
  teamId: string,
  approvalId: string,
  status: ChannelApprovalStatus,
  list: readonly ChannelAdapter[] = adapters,
): Promise<void> {
  for (const adapter of list) {
    if (!adapter.onApprovalResolved) continue;
    try {
      await adapter.onApprovalResolved(teamId, approvalId, status);
    } catch {
      /* ignore */
    }
  }
}
