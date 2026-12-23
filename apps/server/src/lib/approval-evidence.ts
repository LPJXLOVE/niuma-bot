/**
 * 审批依据：让用户判断「该不该批」时不用猜。
 * - intent：Bot 在这一步动手前说的话（它想做什么、为什么），由 run.ts 在流式输出时记下
 * - screenshot：网页 / 手机操作时，审批那一刻的画面（存成团队上传文件，网页上直接显示）
 * 拿不到就不附，绝不因为取依据失败而耽误审批本身。
 */
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { RunContext } from '../agent/approval.js';
import { db, schema } from '../db/index.js';
import { newId } from './id.js';
import { uploadsDir } from './paths.js';

export interface ApprovalEvidence {
  /** Bot 动手前说的话（截断） */
  intent?: string;
  /** 截图：团队上传文件（/api/uploads/:id/:name） */
  screenshot?: { id: string; name: string };
}

const INTENT_MAX = 600;
const intents = new Map<string, string>();

/** 新的一步开始：上一步说的话不再算这一步的意图 */
export function resetIntent(runId: string) {
  intents.delete(runId);
}

/** 记下 Bot 这一步正在说的话（只留最后一段） */
export function noteIntent(runId: string, text: string) {
  const next = (intents.get(runId) ?? '') + text;
  intents.set(runId, next.length > INTENT_MAX * 2 ? next.slice(-INTENT_MAX * 2) : next);
  if (intents.size > 1000) intents.delete(intents.keys().next().value!);
}

export function forgetIntent(runId: string) {
  intents.delete(runId);
}

export function currentIntent(runId: string): string | undefined {
  const t = (intents.get(runId) ?? '').replace(/\s+/g, ' ').trim();
  if (!t) return undefined;
  return t.length > INTENT_MAX ? `…${t.slice(-INTENT_MAX)}` : t;
}

/** 会改变网页 / 手机状态的操作：审批时附当时的画面 */
const BROWSER_ACTIONS = new Set(['browser_click', 'browser_click_xy', 'browser_type', 'browser_select', 'browser_drag', 'browser_upload', 'browser_press', 'browser_fill_secret', 'browser_download', 'browser_run_confirm']);
const MOBILE_ACTIONS = new Set(['mobile_run', 'mobile_tap', 'mobile_swipe', 'mobile_type', 'mobile_fill_secret', 'mobile_press_key', 'mobile_open_app', 'mobile_push_file']);
const SHOT_TIMEOUT_MS = 8_000;

export const wantsScreenshot = (toolName: string) => BROWSER_ACTIONS.has(toolName) || MOBILE_ACTIONS.has(toolName);

const withTimeout = <T>(p: Promise<T>, ms: number) =>
  Promise.race([p, new Promise<never>((_, rej) => setTimeout(() => rej(new Error('timeout')), ms))]);

async function saveShot(teamId: string, buf: Buffer, mediaType: string) {
  const id = newId('up');
  const name = `approval-${Date.now()}.${mediaType === 'image/jpeg' ? 'jpg' : 'png'}`;
  await mkdir(path.join(uploadsDir, id), { recursive: true });
  await writeFile(path.join(uploadsDir, id, name), buf);
  await db.insert(schema.uploads).values({ id, teamId, name, mediaType, size: buf.length });
  return { id, name };
}

type ScreenshotContext = Pick<RunContext, 'userId' | 'bot' | 'browserOwner'>;

async function browserShot({ userId, bot, browserOwner }: ScreenshotContext): Promise<{ buf: Buffer; mediaType: string } | null> {
  const { browserCall, browserBackend } = await import('../agent/tools/browser-backend.js');
  const r = await browserCall<{ base64?: string; path?: string }>(userId, { action: 'screenshot', owner: browserOwner ?? bot.id, profile: bot.agentConfig?.browserProfileId || 'default' }, SHOT_TIMEOUT_MS);
  // 云电脑的截图会在 /workspace/screenshots 留一份：这是审批用的，不是 Bot 的产物，删掉免得混进它的文件
  if (r?.path && /^\/workspace\/screenshots\/shot-\d+\.png$/.test(r.path) && (await browserBackend(userId)) !== 'local') {
    const { sandboxCall } = await import('../sandbox/index.js');
    await sandboxCall(userId, '/exec', { command: `rm -f '${r.path}'`, timeoutMs: 5_000 }, 10_000).catch(() => {});
  }
  return r?.base64 ? { buf: Buffer.from(r.base64, 'base64'), mediaType: 'image/png' } : null;
}

async function mobileShot(teamId: string, bot: { agentConfig?: any }, input: any): Promise<{ buf: Buffer; mediaType: string } | null> {
  const { createMobileDriver, resolveMobileDevice } = await import('../mobile/index.js');
  const { withMobileLock } = await import('../mobile/lock.js');
  const { compressMobileScreenshot } = await import('../mobile/visual.js');
  const dev = await resolveMobileDevice(teamId, { deviceId: input?.deviceId, botDeviceId: bot.agentConfig?.mobileDeviceId ?? null });
  const raw = await withMobileLock(dev.id, '审批截图', () => createMobileDriver(dev).screenshot());
  const c = await compressMobileScreenshot(raw).catch(() => null);
  return c ? { buf: Buffer.from(c.base64, 'base64'), mediaType: c.mediaType } : { buf: raw, mediaType: 'image/png' };
}

/** 截下审批那一刻的画面；拿不到（没开浏览器、扩展没开完整操作、超时…）就返回 undefined */
export async function captureScreenshot(ctx: ScreenshotContext, toolName: string, input: unknown) {
  if (!wantsScreenshot(toolName)) return undefined;
  try {
    const shot = await withTimeout(
      BROWSER_ACTIONS.has(toolName) ? browserShot(ctx) : mobileShot(ctx.bot.teamId, ctx.bot, input),
      SHOT_TIMEOUT_MS + 2_000,
    );
    return shot ? await saveShot(ctx.bot.teamId, shot.buf, shot.mediaType) : undefined;
  } catch (e: any) {
    console.warn('[approval-evidence] 截图失败', toolName, e?.message ?? e);
    return undefined;
  }
}

/** 用户拒绝时给 Bot 的话：写了「改成…」就原样转过去，让它照着改 */
export function denyMessage(note: string | undefined, fallback = '用户拒绝了这个操作，未执行。请换个方案或询问用户。') {
  return note ? `用户拒绝了这个操作，未执行。用户的话：「${note}」。请照用户说的调整后再继续，不要重复刚才被拒绝的操作。` : fallback;
}

export async function collectEvidence(ctx: ScreenshotContext & Pick<RunContext, 'runId'>, toolName: string, input: unknown): Promise<ApprovalEvidence | null> {
  // 先截图（要一两秒）再取意图：截图期间流式输出里这一步说的话也都记下来了
  const screenshot = await captureScreenshot(ctx, toolName, input);
  const intent = currentIntent(ctx.runId);
  return intent || screenshot ? { ...(intent ? { intent } : {}), ...(screenshot ? { screenshot } : {}) } : null;
}
