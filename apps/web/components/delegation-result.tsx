import { getLocale, translate, type Locale } from '@/lib/i18n/core';
import { chatMessages } from '@/lib/i18n/locales/chat';

export interface ReturnedDelegation {
  conversationId?: string;
  runId?: string;
  botId?: string;
  name: string;
  status: '已完成' | '失败' | '已停止';
  text: string;
}

export function delegationStatusLabel(status: ReturnedDelegation['status'], locale: Locale = getLocale()): string {
  const key = status === '失败' ? 'delegation.status.failed' : status === '已停止' ? 'delegation.status.stopped' : 'delegation.status.done';
  return translate(chatMessages, key, undefined, locale);
}

/** 内部回传只进入进度详情，主对话显示上游 Bot 的答复。 */
export function readDelegationResults(text: string): ReturnedDelegation[] | null {
  const parts = text.startsWith('【委派结果汇总】') ? text.split('\n<!-- next -->\n').slice(1) : [text];
  const returned = parts.flatMap((part): ReturnedDelegation[] => {
    const header = part.match(/^【委派结果：([^\n]+?)】(?:（(失败|已停止)）)?\n?/);
    if (!header) return [];
    const child = part.match(/<!-- child:([^:\s]+):([^:\s]+)(?::([^:\s]+))? -->\s*$/);
    const body = part.slice(header[0].length, child?.index).replace(/^<!-- task-title: [^\n]+ -->\n/, '').trim();
    return [{ botId: child?.[1], conversationId: child?.[2], runId: child?.[3], name: header[1],
      status: (header[2] as '失败' | '已停止' | undefined) ?? '已完成', text: body }];
  });
  if (returned.length) return returned;

  const fanout = text.match(/^【成员回复：[^\n]+ 的并行任务】\n*([\s\S]*)$/);
  if (!fanout || !/^### .+/m.test(fanout[1])) return null;
  const members = fanout[1];
  const marker = /<!-- thread:([^:\s]+):([^\s]+) -->/g;
  let start = 0;
  const parseMember = (part: string, botId?: string, conversationId?: string): ReturnedDelegation[] => {
    const header = part.trim().match(/^### ([^\n]+?)((?:（失败）|（已停止）))?\n([\s\S]*)$/);
    if (!header) return [];
    return [{ botId, conversationId, name: header[1], status: header[2] === '（失败）' ? '失败' : header[2] === '（已停止）' ? '已停止' : '已完成', text: header[3].trim() }];
  };
  const results: ReturnedDelegation[] = [];
  for (const thread of members.matchAll(marker)) {
    results.push(...parseMember(members.slice(start, thread.index), thread[1], thread[2]));
    start = thread.index + thread[0].length;
  }
  return start ? results : members.split(/\n(?=### )/).flatMap((part) => parseMember(part));
}
