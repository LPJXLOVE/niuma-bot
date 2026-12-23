import type { MobileDriver, MobileElement, MobileKey, MobileSnapshot } from './types.js';

export interface MobileRunTarget {
  text?: string;
  resourceId?: string;
  exact?: boolean;
  index?: number;
}

export interface MobileRunExpect {
  text?: string | string[];
  gone?: string;
  timeoutSec?: number;
}

export interface MobileRunStep {
  action: 'tap' | 'type' | 'swipe' | 'press_key' | 'open_app' | 'wait';
  ref?: number;
  target?: MobileRunTarget;
  x?: number;
  y?: number;
  label?: string;
  longPress?: boolean;
  text?: string;
  clear?: boolean;
  submit?: boolean;
  direction?: 'up' | 'down' | 'left' | 'right';
  x1?: number;
  y1?: number;
  x2?: number;
  y2?: number;
  durationMs?: number;
  key?: MobileKey;
  app?: string;
  waitMs?: number;
  expect?: MobileRunExpect;
}

export interface MobileRunStepResult {
  step: number;
  action: MobileRunStep['action'];
  ok: boolean;
  label?: string;
  detail?: string;
  error?: string;
  waitedMs?: number;
}

export interface MobileRunOutcome {
  ok: boolean;
  completed: number;
  total: number;
  results: MobileRunStepResult[];
  failed?: { step: number; action: MobileRunStep['action']; reason: string };
  snapshot?: MobileSnapshot;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** 在快照元素列表中按文字/描述/resourceId 查找目标元素 */
export function findMobileElement(elements: MobileElement[], target: MobileRunTarget): MobileElement | null {
  const wantText = target.text?.trim().toLowerCase();
  const wantId = target.resourceId?.trim().toLowerCase();
  if (!wantText && !wantId) return null;

  const exactMatches: MobileElement[] = [];
  const partialMatches: MobileElement[] = [];

  for (const el of elements) {
    const fields = [el.text, el.contentDesc, el.label].map((s) => (s ?? '').trim().toLowerCase()).filter(Boolean);
    const id = (el.resourceId ?? '').trim().toLowerCase();

    if (wantId) {
      const idOk = target.exact ? id === wantId : id.includes(wantId);
      if (!idOk) continue;
    }

    if (wantText) {
      const exactHit = fields.some((f) => f === wantText);
      if (exactHit) {
        exactMatches.push(el);
      } else if (!target.exact && fields.some((f) => f.includes(wantText))) {
        partialMatches.push(el);
      }
    } else {
      exactMatches.push(el);
    }
  }

  const pool = exactMatches.length ? exactMatches : partialMatches;
  if (!pool.length) return null;
  const idx = Math.max(0, Math.min(target.index ?? 0, pool.length - 1));
  return pool[idx] ?? null;
}

function checkExpect(snap: MobileSnapshot, expect: MobileRunExpect): boolean {
  const tree = snap.textTree ?? '';
  if (expect.text !== undefined) {
    const wants = (Array.isArray(expect.text) ? expect.text : [expect.text]).map((s) => s.trim()).filter(Boolean);
    if (wants.length && !wants.some((w) => tree.includes(w))) return false;
  }
  if (expect.gone?.trim()) {
    if (tree.includes(expect.gone.trim())) return false;
  }
  return true;
}

export async function executeMobileRun(opts: {
  driver: MobileDriver;
  steps: MobileRunStep[];
  screenSize: { width: number; height: number };
  getCachedElement: (ref: number) => MobileElement | undefined;
  onSnapshot?: (snap: MobileSnapshot) => void;
  finalSnapshot?: boolean;
  includeScreenshot?: boolean;
  pollIntervalMs?: number;
}): Promise<MobileRunOutcome> {
  const { driver, steps, screenSize, getCachedElement, onSnapshot } = opts;
  const pollMs = opts.pollIntervalMs ?? 500;
  const results: MobileRunStepResult[] = [];
  let latestSnap: MobileSnapshot | undefined;
  let dirtySinceSnap = false;

  const refreshSnap = async (includeScreenshot = false): Promise<MobileSnapshot> => {
    const snap = await driver.snapshot({ includeScreenshot });
    latestSnap = snap;
    dirtySinceSnap = false;
    onSnapshot?.(snap);
    return snap;
  };

  const resolveTargetElement = async (
    stepIndex: number,
    ref: number | undefined,
    target: MobileRunTarget | undefined,
  ): Promise<{ el?: MobileElement; error?: string }> => {
    if (ref !== undefined) {
      // 第 1 步优先查外部缓存；后续步骤若已操作过页面，从最新快照查
      const el = stepIndex === 0 && !latestSnap ? getCachedElement(ref) : latestSnap?.elements.find((e) => e.ref === ref) ?? getCachedElement(ref);
      if (!el) return { error: `找不到编号 [${ref}]，请改用 target.text 定位或先调用 mobile_snapshot` };
      return { el };
    }
    if (target) {
      // 最多重试等待 3 秒，兼容页面切换动画尚未渲染完成
      const deadline = Date.now() + 3000;
      while (true) {
        const snap = !latestSnap || dirtySinceSnap ? await refreshSnap(false) : latestSnap;
        const found = findMobileElement(snap.elements, target);
        if (found) return { el: found };
        if (Date.now() >= deadline) {
          const desc = target.text ?? target.resourceId ?? '';
          return { error: `当前屏幕找不到目标「${desc}」` };
        }
        await sleep(Math.min(pollMs, 400));
        dirtySinceSnap = true;
      }
    }
    return {};
  };

  for (let i = 0; i < steps.length; i++) {
    const s = steps[i];
    const stepNo = i + 1;
    try {
      if (s.action === 'tap') {
        let tx = s.x;
        let ty = s.y;
        let label = s.label;
        if (s.ref !== undefined || s.target) {
          const r = await resolveTargetElement(i, s.ref, s.target);
          if (r.error) {
            results.push({ step: stepNo, action: s.action, ok: false, error: r.error });
            return {
              ok: false,
              completed: i,
              total: steps.length,
              results,
              failed: { step: stepNo, action: s.action, reason: r.error },
              snapshot: opts.finalSnapshot !== false ? await refreshSnap(!!opts.includeScreenshot).catch(() => latestSnap) : latestSnap,
            };
          }
          if (r.el) {
            tx = r.el.center.x;
            ty = r.el.center.y;
            label = r.el.label || label;
          }
        }
        if (tx === undefined || ty === undefined) {
          const reason = 'tap 步骤需要提供 target、ref 或 (x, y) 坐标';
          results.push({ step: stepNo, action: s.action, ok: false, error: reason });
          return { ok: false, completed: i, total: steps.length, results, failed: { step: stepNo, action: s.action, reason }, snapshot: latestSnap };
        }
        if (s.longPress) await driver.longPress(tx, ty);
        else await driver.tap(tx, ty);
        dirtySinceSnap = true;
        results.push({ step: stepNo, action: s.action, ok: true, label, detail: `(${Math.round(tx)}, ${Math.round(ty)})` });
        if (!s.expect) await sleep(s.waitMs ?? 350);
      } else if (s.action === 'type') {
        if (s.text === undefined) {
          const reason = 'type 步骤缺少 text';
          results.push({ step: stepNo, action: s.action, ok: false, error: reason });
          return { ok: false, completed: i, total: steps.length, results, failed: { step: stepNo, action: s.action, reason }, snapshot: latestSnap };
        }
        let label = s.label;
        if (s.ref !== undefined || s.target) {
          const r = await resolveTargetElement(i, s.ref, s.target);
          if (r.error) {
            results.push({ step: stepNo, action: s.action, ok: false, error: r.error });
            return {
              ok: false,
              completed: i,
              total: steps.length,
              results,
              failed: { step: stepNo, action: s.action, reason: r.error },
              snapshot: opts.finalSnapshot !== false ? await refreshSnap(!!opts.includeScreenshot).catch(() => latestSnap) : latestSnap,
            };
          }
          if (r.el) {
            await driver.tap(r.el.center.x, r.el.center.y);
            label = r.el.label || label;
            await sleep(250);
          }
        }
        const res = await driver.typeText(s.text, { clear: s.clear, submit: s.submit });
        dirtySinceSnap = true;
        results.push({ step: stepNo, action: s.action, ok: true, label, detail: res.method });
        if (!s.expect) await sleep(s.waitMs ?? 200);
      } else if (s.action === 'swipe') {
        const w = latestSnap?.width || screenSize.width;
        const h = latestSnap?.height || screenSize.height;
        let sx = s.x1, sy = s.y1, ex = s.x2, ey = s.y2;
        if (s.direction) {
          if (s.direction === 'up') { sx = w * 0.5; sy = h * 0.72; ex = w * 0.5; ey = h * 0.25; }
          else if (s.direction === 'down') { sx = w * 0.5; sy = h * 0.28; ex = w * 0.5; ey = h * 0.75; }
          else if (s.direction === 'left') { sx = w * 0.8; sy = h * 0.5; ex = w * 0.2; ey = h * 0.5; }
          else if (s.direction === 'right') { sx = w * 0.2; sy = h * 0.5; ex = w * 0.8; ey = h * 0.5; }
        }
        if (sx === undefined || sy === undefined || ex === undefined || ey === undefined) {
          const reason = 'swipe 步骤需要 direction 或完整坐标 (x1, y1, x2, y2)';
          results.push({ step: stepNo, action: s.action, ok: false, error: reason });
          return { ok: false, completed: i, total: steps.length, results, failed: { step: stepNo, action: s.action, reason }, snapshot: latestSnap };
        }
        await driver.swipe(sx, sy, ex, ey, s.durationMs ?? 320);
        dirtySinceSnap = true;
        results.push({ step: stepNo, action: s.action, ok: true, detail: s.direction ?? `${Math.round(sx)},${Math.round(sy)}->${Math.round(ex)},${Math.round(ey)}` });
        if (!s.expect) await sleep(s.waitMs ?? 350);
      } else if (s.action === 'press_key') {
        if (!s.key) {
          const reason = 'press_key 步骤缺少 key';
          results.push({ step: stepNo, action: s.action, ok: false, error: reason });
          return { ok: false, completed: i, total: steps.length, results, failed: { step: stepNo, action: s.action, reason }, snapshot: latestSnap };
        }
        await driver.pressKey(s.key);
        dirtySinceSnap = true;
        results.push({ step: stepNo, action: s.action, ok: true, detail: s.key });
        if (!s.expect) await sleep(s.waitMs ?? 300);
      } else if (s.action === 'open_app') {
        if (!s.app) {
          const reason = 'open_app 步骤缺少 app';
          results.push({ step: stepNo, action: s.action, ok: false, error: reason });
          return { ok: false, completed: i, total: steps.length, results, failed: { step: stepNo, action: s.action, reason }, snapshot: latestSnap };
        }
        const r = await driver.openApp(s.app);
        dirtySinceSnap = true;
        results.push({ step: stepNo, action: s.action, ok: true, detail: r.packageName });
        if (!s.expect) await sleep(s.waitMs ?? 800);
      } else if (s.action === 'wait') {
        const ms = Math.min(Math.max(s.waitMs ?? 1000, 100), 15_000);
        if (!s.expect) await sleep(ms);
        results.push({ step: stepNo, action: s.action, ok: true, waitedMs: s.expect ? undefined : ms });
      }

      if (s.expect) {
        const timeoutMs = Math.min(Math.max((s.expect.timeoutSec ?? 8) * 1000, 500), 30_000);
        const start = Date.now();
        let matched = false;
        while (Date.now() - start <= timeoutMs) {
          const snap = await refreshSnap(false);
          if (checkExpect(snap, s.expect)) {
            matched = true;
            break;
          }
          await sleep(pollMs);
        }
        const waitedMs = Date.now() - start;
        const last = results[results.length - 1];
        if (last) last.waitedMs = waitedMs;
        if (!matched) {
          const wants = s.expect.text ? (Array.isArray(s.expect.text) ? s.expect.text.join(' / ') : s.expect.text) : '';
          const reason = wants
            ? `等待超时（${Math.round(waitedMs / 1000)}s）：屏幕未出现「${wants}」`
            : `等待超时（${Math.round(waitedMs / 1000)}s）：「${s.expect.gone}」仍未消失`;
          if (last) {
            last.ok = false;
            last.error = reason;
          }
          return {
            ok: false,
            completed: i,
            total: steps.length,
            results,
            failed: { step: stepNo, action: s.action, reason },
            snapshot: opts.finalSnapshot !== false ? await refreshSnap(!!opts.includeScreenshot).catch(() => latestSnap) : latestSnap,
          };
        }
      }
    } catch (e: any) {
      const reason = e?.message ?? String(e);
      results.push({ step: stepNo, action: s.action, ok: false, error: reason });
      return {
        ok: false,
        completed: i,
        total: steps.length,
        results,
        failed: { step: stepNo, action: s.action, reason },
        snapshot: opts.finalSnapshot !== false ? await refreshSnap(!!opts.includeScreenshot).catch(() => latestSnap) : latestSnap,
      };
    }
  }

  const finalSnap = opts.finalSnapshot !== false
    ? (!latestSnap || dirtySinceSnap || opts.includeScreenshot ? await refreshSnap(!!opts.includeScreenshot) : latestSnap)
    : latestSnap;

  return {
    ok: true,
    completed: steps.length,
    total: steps.length,
    results,
    snapshot: finalSnap,
  };
}
