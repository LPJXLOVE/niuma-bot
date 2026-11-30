/**
 * 独立看图检查：Bot 卡住时换一个观察者。
 *
 * 同一个观察者在同一段上下文里反复看，得不到新信息（它已经形成了「还没确认」的判断）。
 * 这里用一次全新的模型调用——不带任何对话历史、不知道任务是什么——只看当前截图，
 * 如实描述哪些选项看起来是选中的、有没有弹窗或报错。结果交给卡住的 Bot 作参考。
 */
import { generateText, type LanguageModel } from 'ai';

export interface ScreenImage {
  data: string;
  mediaType: string;
  /** 来自哪个工具（mobile_snapshot / mobile_screenshot / browser_*） */
  toolName: string;
}

/** 最近几次工具调用里最新的一张界面截图；太久以前的不算（画面可能已经变了） */
export function latestScreenImage(steps: Array<{ content?: any[] }>, within = 6): ScreenImage | null {
  const results: any[] = [];
  for (const st of steps) for (const p of st.content ?? []) if (p?.type === 'tool-result') results.push(p);
  for (const p of results.slice(-within).reverse()) {
    const o = p.output;
    if (!o || typeof o !== 'object') continue;
    if (typeof o.screenshotBase64 === 'string' && o.screenshotBase64) return { data: o.screenshotBase64, mediaType: o.mediaType ?? 'image/jpeg', toolName: p.toolName };
    if (typeof o.base64 === 'string' && o.base64) return { data: o.base64, mediaType: o.mediaType ?? 'image/png', toolName: p.toolName };
  }
  return null;
}

export const INSPECT_SYSTEM = '你是独立的界面检查员。只根据截图如实描述看到的东西，不猜测，不给操作建议。';

const INSPECT_PROMPT = [
  '这是一张手机或网页界面的截图（彩色编号框是自动叠加的标注，不属于界面本身）。请逐项列出：',
  '1. 所有带勾选框、单选圈、开关、对勾、高亮的选项，以及每一项看起来是否被选中（例如：右侧有黑色对勾 = 选中；空心圆 = 未选中）；',
  '2. 有没有弹窗、提示条、报错、加载中；',
  '3. 最显眼的几个按钮及它们是否看起来可点（置灰 = 不可点）。',
  '看不清的就写「看不清」。用短句，不超过 200 字。',
].join('\n');

/** 看一张截图；失败、超时都返回 null（检查只是参考，不能影响任务本身） */
export async function inspectScreen(
  model: LanguageModel,
  img: ScreenImage,
  opts: { abortSignal?: AbortSignal; timeoutMs?: number; onLanguageModelCallEnd?: (e: any) => void } = {},
): Promise<string | null> {
  const timeout = AbortSignal.timeout(opts.timeoutMs ?? 45_000);
  const signal = opts.abortSignal ? AbortSignal.any([opts.abortSignal, timeout]) : timeout;
  try {
    const r = await generateText({
      model,
      system: INSPECT_SYSTEM,
      messages: [{ role: 'user', content: [{ type: 'text', text: INSPECT_PROMPT }, { type: 'image', image: img.data, mediaType: img.mediaType }] }],
      maxOutputTokens: 500,
      abortSignal: signal,
      maxRetries: 1,
      ...(opts.onLanguageModelCallEnd ? { onLanguageModelCallEnd: opts.onLanguageModelCallEnd } : {}),
    } as any);
    const text = r.text.trim();
    return text ? text.slice(0, 1200) : null;
  } catch (e: any) {
    console.error('[visual-check]', e?.message ?? e);
    return null;
  }
}

/** 拼到进展提醒后面 */
export function withInspection(message: string, seen: string): string {
  return `${message}\n\n【独立看图结果】另一个观察者只看了当前这张截图（不知道你的任务），描述如下：\n${seen}\n这是参考：跟你的判断不一样时，以截图上实际看到的为准；确认了就继续往下做。`;
}
