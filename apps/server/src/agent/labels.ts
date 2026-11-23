/**
 * 编号 → 按钮文字。审批策略靠它判断「点这个会不会付款、删除、提交」，所以它必须和页面真实情况一致。
 *
 * - 云电脑：每次快照都重新编号，编号 7 上一次是「搜索」、这一次可能是「删除」，所以每次快照都清空重建。
 * - 浏览器扩展：编号稳定（快照里带 refEpoch，标识这一份编号属于哪个页面文档）。旧编号可能不在最新快照里
 *   （元素滚出去、被收起），但它还能被点到，所以同一个页面文档内要**合并**而不是清空，否则「删除」按钮会因为
 *   查不到文字被当成普通点击放行。页面刷新或跳转后 refEpoch 变了，旧编号全部作废，清空重建。
 */
export interface LabelStore { labels: Map<string, string>; epoch?: string }

export function learnLabels(store: LabelStore, snapshot: { interactiveElements?: unknown; refEpoch?: unknown } | null | undefined): boolean {
  const list = snapshot?.interactiveElements;
  if (typeof list !== 'string') return false;
  const epoch = typeof snapshot?.refEpoch === 'string' && snapshot.refEpoch ? snapshot.refEpoch : undefined;
  if (!epoch || epoch !== store.epoch) store.labels.clear();
  store.epoch = epoch;
  for (const line of list.split('\n')) {
    const m = line.match(/^\[([\d.]+)\] \S+ "(.*?)"/);
    if (m) store.labels.set(m[1], m[2]);
  }
  return true;
}
