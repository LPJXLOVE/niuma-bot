/** 窗口大小的读写（要访问数据库，所以和纯函数的 context-window.ts 分开，测试才不用起数据库） */
import { getSetting, setSetting } from '../lib/settings.js';

const windowKey = (providerId: string, modelId: string) => `ctxwin:${providerId}:${modelId}`;

/** 窗口大小：Bot 设置里写明的优先，其次是以前被截断时学到的；都没有就不处理（大窗口的云端模型不需要） */
export async function contextWindowOf(bot: { providerId?: string | null; modelId?: string | null; agentConfig?: { contextWindow?: number | null } }): Promise<number | null> {
  const set = bot.agentConfig?.contextWindow;
  if (typeof set === 'number' && set > 0) return set;
  if (!bot.providerId || !bot.modelId) return null;
  const v = await getSetting<number>(windowKey(bot.providerId, bot.modelId)).catch(() => null);
  return typeof v === 'number' && v > 0 ? v : null;
}

export async function rememberWindow(bot: { providerId?: string | null; modelId?: string | null }, window: number) {
  if (!bot.providerId || !bot.modelId) return;
  await setSetting(windowKey(bot.providerId, bot.modelId), window).catch(() => {});
}
