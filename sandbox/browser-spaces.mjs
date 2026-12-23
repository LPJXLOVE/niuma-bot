/**
 * ego-lite 同款「Isolated Spaces（多独立窗口隔离）」核心模块：
 * - 同一个 BrowserContext（100% 继承已有登录态 Cookie / LocalStorage / IndexedDB，零冷登录）
 * - 为并发的 Bot / 子任务通过 CDP Target.createTarget({ newWindow: true }) 开独立 Chromium 窗口
 * - 并发或人工接管期间禁止 bringToFront() 抢焦点，所有点击/输入/截图走 Target 级后台 CDP 静默执行
 * - 仅在单任务常规观看或人工接管（wake）时才将目标窗口置顶
 */

export const isSubtaskOwner = (owner) => typeof owner === 'string' && owner.includes(':sub:');

/** 统计当前 BrowserContext 中正在持有存活页面的独立 owner 数量 */
export function countLiveOwners(slot) {
  if (!slot?.owned) return 0;
  let n = 0;
  for (const [, pg] of slot.owned.entries()) {
    if (pg && !pg.isClosed()) n++;
  }
  return n;
}

/** 是否应为该 owner 创建独立 Space 窗口（子任务或已有其他并发 owner 时启用） */
export function shouldUseIsolatedWindow(slot, owner) {
  if (!owner) return false;
  if (isSubtaskOwner(owner)) return true;
  if (!slot?.owned) return false;
  for (const [k, pg] of slot.owned.entries()) {
    if (k !== owner && pg && !pg.isClosed()) return true;
  }
  return false;
}

/**
 * 是否允许把当前操作窗口抢到 X11 / Chromium 前台焦点：
 * - wake（人工接管/用户主动查看）：永远允许
 * - 人工接管进行中（humanTakingOver）：禁止后台 Bot 抢走用户焦点
 * - 多 owner 并发或子任务：禁止抢焦点，避免乒乓打断与 visibilityState=hidden
 * - 单 Bot 常规运行：保持实时画面可见
 */
export function shouldStealFocus({ action, headed, slot, owner, humanTakingOver = false }) {
  if (!headed) return false;
  if (action === 'wake') return true;
  if (humanTakingOver) return false;
  if (!owner) return false;
  if (isSubtaskOwner(owner)) return false;
  return countLiveOwners(slot) <= 1;
}

const createLocks = new WeakMap();

/**
 * 在同一个 BrowserContext 内通过 CDP Target.createTarget({ newWindow: true }) 创建独立 Chromium 窗口，
 * 继承全部登录态但不共享前台 Active Tab。若运行环境不支持则平滑降级回 ctx.newPage()。
 * 按 BrowserContext 串行化窗口创建（每次仅 ~30ms），彻底杜绝多子任务并发创建窗口时抢到同一个 Page 对象。
 */
export async function createIsolatedWindowPage(ctx, basePage, opts = {}) {
  const width = opts.width ?? 1280;
  const height = opts.height ?? 800;
  const background = opts.background ?? true;

  if (!ctx || !basePage || basePage.isClosed()) {
    return ctx.newPage();
  }

  const prev = createLocks.get(ctx) ?? Promise.resolve();
  let release;
  const gate = new Promise((r) => { release = r; });
  createLocks.set(ctx, prev.then(() => gate));
  await prev;

  let cdp = null;
  try {
    const before = new Set(ctx.pages());
    cdp = await ctx.newCDPSession(basePage);
    const info = await cdp.send('Target.getTargetInfo').catch(() => null);
    const browserContextId = info?.targetInfo?.browserContextId;
    const waitPage = ctx.waitForEvent('page', {
      predicate: (pg) => !before.has(pg) && !pg.__obClaimedSpace,
      timeout: 5_000,
    });
    const created = await cdp.send('Target.createTarget', {
      url: 'about:blank',
      newWindow: true,
      width,
      height,
      background,
      ...(browserContextId ? { browserContextId } : {}),
    });
    const pg = await waitPage;
    pg.__obClaimedSpace = true;
    pg.__obSpaceWindow = true;
    pg.__obTargetId = created?.targetId ?? null;
    return pg;
  } catch {
    const pg = await ctx.newPage();
    pg.__obClaimedSpace = true;
    return pg;
  } finally {
    await cdp?.detach().catch(() => {});
    release();
  }
}
