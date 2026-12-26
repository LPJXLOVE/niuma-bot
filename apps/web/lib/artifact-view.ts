/**
 * 产物列表去重与分层：
 * - 过滤被云端副本替代的本机重复项、合并 /workspace/deliveries/ 与工作区同名重复项
 * - 区分「成品交付物」（网页、图片、视频、音频、HTML/MD/PDF/ZIP 等）与「过程/数据文件」（.json/.log/.yaml 等）
 */

const PROCESS_EXT = /\.(?:json|jsonl|ndjson|log|ya?ml|toml|lock|map|tmp|bak|ini|cfg)$/i;

export function isProcessArtifact(item: { kind: string; tier?: string | null; title: string; path?: string | null; pinned?: boolean }): boolean {
  if (item.pinned) return false;
  if (item.tier === 'working') return true;
  if (item.kind === 'page' || item.kind === 'link') return false;
  return PROCESS_EXT.test(item.path ?? item.title);
}

const isDeliveryPath = (p?: string | null) => !!p && p.startsWith('/workspace/deliveries/');

export function dedupeArtifacts<
  T extends {
    id: string;
    kind: string;
    botId: string | null;
    conversationId: string | null;
    title: string;
    path: string | null;
    sourcePath?: string | null;
    pinned?: boolean;
    updatedAt?: string;
  },
>(items: T[]): T[] {
  const copyKey = (e: T, path: string) => JSON.stringify([e.conversationId, e.botId, path]);
  const cloudSources = new Set(
    items.flatMap((e) => (e.sourcePath && e.path?.startsWith('/workspace/') ? [copyKey(e, e.sourcePath)] : [])),
  );
  const withoutLocalDup = items.filter((e) => !(!e.pinned && e.path && cloudSources.has(copyKey(e, e.path))));

  const byBotName = new Map<string, T>();
  const out: T[] = [];
  for (const item of withoutLocalDup) {
    if (item.kind !== 'file' || item.pinned) {
      out.push(item);
      continue;
    }
    const key = `${item.botId ?? ''}::${item.title.toLowerCase()}`;
    const prev = byBotName.get(key);
    if (!prev) {
      byBotName.set(key, item);
      out.push(item);
      continue;
    }
    // 同 Bot 同名文件：若其中一个是 /workspace/deliveries/ 副本，或者一个是本机路径一个是云端路径，合并保留优先的一份
    const deliveryPair = isDeliveryPath(item.path) !== isDeliveryPath(prev.path);
    const crossLocation =
      !!item.path &&
      !!prev.path &&
      item.path.startsWith('/workspace/') !== prev.path.startsWith('/workspace/');
    if (deliveryPair || crossLocation) {
      const preferNew =
        (isDeliveryPath(item.path) && !isDeliveryPath(prev.path)) ||
        (crossLocation && !!item.path?.startsWith('/workspace/') && !prev.path?.startsWith('/workspace/'));
      if (preferNew) {
        const idx = out.indexOf(prev);
        if (idx >= 0) out[idx] = item;
        byBotName.set(key, item);
      }
      continue;
    }
    out.push(item);
  }
  return out;
}
