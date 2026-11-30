/**
 * 手机界面元素的状态（勾选、选中、不可用）：Android、iOS 共用的读取和标注规则。
 *
 * 原则：读得到的照实标出来；读不到的明说读不到。
 * 很多 App 的自定义控件（React Native、Flutter、自绘的对勾）不向系统报告选中状态，
 * 读数里沉默最容易被模型理解成「没选上」，于是反复回去核对。
 */
import type { MobileElement } from './types.js';

export interface ElementState {
  /** 是勾选类控件（复选框、开关、单选）：checked 才有意义 */
  checkable?: boolean;
  checked?: boolean;
  /** 选中（标签页、列表项等）；只记 true */
  selected?: boolean;
  /** 不可用（置灰） */
  disabled?: boolean;
}

/** 有些 App 把选中写在描述文字里（如小红书个人页的「已选定笔记」） */
export function selectedFromDesc(desc: string): boolean {
  if (!desc) return false;
  if (/未选|未勾选|unselected|not selected|unchecked/i.test(desc)) return false;
  return /已选定|已选中|已勾选|\bselected\b|\bchecked\b/i.test(desc);
}

/** 只保留有内容的字段，没有就返回 undefined（读数和存储都更干净） */
export function compactState(s: ElementState): ElementState | undefined {
  const out: ElementState = {};
  if (s.checkable) {
    out.checkable = true;
    out.checked = !!s.checked;
  }
  if (s.selected) out.selected = true;
  if (s.disabled) out.disabled = true;
  return Object.keys(out).length ? out : undefined;
}

/** 读数里的状态标记 */
export function stateFlags(s?: ElementState): string[] {
  if (!s) return [];
  const flags: string[] = [];
  if (s.checkable) flags.push(s.checked ? '已勾选' : '未勾选');
  if (s.selected) flags.push('已选中');
  if (s.disabled) flags.push('不可用');
  return flags;
}

/** 这一屏有没有任何元素报告了勾选 / 选中状态 */
export function reportsSelection(elements: MobileElement[]): boolean {
  return elements.some((e) => e.state?.checkable || e.state?.selected);
}

/**
 * 一屏都没有报告选中状态时，读数末尾说明这一点。
 * 有截图时以图为准；没截图时告诉模型去看图，而不是反复打开同一个界面核对。
 */
export function selectionNote(reported: boolean, hasImage: boolean): string {
  if (reported) return '';
  return hasImage
    ? '（这一屏没有元素报告勾选或选中状态：读数里没有「已勾选 / 已选中」不代表没选上。对勾、开关、高亮以附图为准，看图确认后就继续，不要反复打开核对。）'
    : '（这一屏没有元素报告勾选或选中状态：读数里没有「已勾选 / 已选中」不代表没选上。需要确认对勾、开关时用 mobile_screenshot 看图。）';
}
