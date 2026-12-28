'use client';
import Link from 'next/link';
import { useId, useState } from 'react';
import { findMediaPaths, isLocalRef, kindOf, uploadUrl, type Attachment, type ConversationDetail, type RunArtifact, type RunStat, type SecretRequest, type StoredMessage, type UserForm } from '@/lib/api';
import { getLocale, translate, useI18n, useMessages, type Locale } from '@/lib/i18n';
import { chatMessages } from '@/lib/i18n/locales/chat';
import { BotContext, FileChip, Lightbox, MediaGallery, MediaPreview, type LightboxItem } from './media';
import { Avatar } from './avatar';
import { Tooltip } from './tooltip';

export interface Speaker { id: string; name: string; avatar: string }
import { ClockIcon, BoltIcon, CheckIcon, ChevronIcon } from './icons';
import { Markdown } from './markdown';
import { useMe } from './me';
import { FeedbackBar, type Feedback } from './learning';
import { buildResumePrompt, hasCheckpointProgress, splitFinal, Turn, type Step } from './turn';
import { CopyButton, readDelegationTarget } from './tool-card';
import { readDelegationResults, type ReturnedDelegation } from './delegation-result';
import { DelegationToggle } from './delegation-card';
import { EditIcon, QuoteIcon, RefreshIcon } from './icons';

function unwrapOutput(o: any): { value: unknown; isError: boolean } {
  if (!o || typeof o !== 'object' || !('type' in o)) return { value: o, isError: false };
  const isError = o.type === 'error-text' || o.type === 'error-json';
  if (o.type === 'content') return { value: (o.value ?? []).map((p: any) => (p.type === 'text' ? p.text : `[${p.mediaType ?? p.type}]`)).join('\n'), isError };
  return { value: o.value, isError };
}

const userText = (content: any): string => (typeof content === 'string' ? content : (content ?? []).filter((p: any) => p.type === 'text').map((p: any) => p.text ?? '').join(''));

/** 用户消息里的附件（openbot-upload://<id>/<name>） */
function userAttachments(content: any): Attachment[] {
  if (!Array.isArray(content)) return [];
  return content.flatMap((p: any) => {
    const ref: string | undefined = p.type === 'image' ? p.image : p.type === 'file' ? p.data : undefined;
    const m = typeof ref === 'string' ? /^openbot-upload:\/\/([^/]+)\/(.+)$/.exec(ref) : null;
    return m ? [{ id: m[1], name: decodeURIComponent(m[2]), mediaType: p.mediaType ?? '', size: 0 }] : [];
  });
}

export function timeLabel(iso: string, locale: Locale = getLocale()) {
  const d = new Date(iso);
  const now = new Date();
  const time = d.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit', hour12: false });
  const days = Math.floor((new Date(now.toDateString()).getTime() - new Date(d.toDateString()).getTime()) / 86400000);
  if (days === 0) return translate(chatMessages, 'msg.todayTime', { time }, locale);
  if (days === 1) return translate(chatMessages, 'msg.yesterdayTime', { time }, locale);
  return translate(chatMessages, 'msg.dateTime', { month: d.getMonth() + 1, day: d.getDate(), time }, locale);
}

export function TimeDivider({ iso }: { iso: string }) {
  const { locale } = useI18n();
  return <div className="py-2 text-center text-xs text-muted">{timeLabel(iso, locale)}</div>;
}

function RoutinePromptBox({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  const body = text.trim();
  if (!body) return null;
  const lines = body.split('\n');
  const collapsible = body.length > 120 || lines.length > 2;
  if (!collapsible) {
    return (
      <div className="mx-auto mt-1 max-w-[80%] rounded-2xl border border-dashed border-line px-3.5 py-2 text-[13px] whitespace-pre-wrap text-muted">
        {body}
      </div>
    );
  }
  const preview = lines.find((l) => l.trim())?.trim() ?? body.slice(0, 100);
  return (
    <div className="mx-auto mt-1 max-w-[80%] rounded-2xl border border-dashed border-line text-[13px] text-muted">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="flex w-full items-center gap-2 px-3.5 py-2 text-left transition hover:text-fg"
      >
        <span className="min-w-0 flex-1 truncate">{preview}</span>
        <ChevronIcon className={`size-3.5 shrink-0 transition ${open ? 'rotate-90' : ''}`} />
      </button>
      {open && (
        <div className="border-t border-dashed border-line/70 px-3.5 py-2 whitespace-pre-wrap break-words">
          {body}
        </div>
      )}
    </div>
  );
}

export function SystemLine({ icon, children }: { icon?: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className="flex items-center justify-center gap-1.5 py-1 text-xs text-muted">
      {icon}
      <span className="truncate">{children}</span>
    </div>
  );
}

function ReceivedDelegation({ sender, kind, text, source }: { sender: string; kind: string; text: string; source?: string }) {
  const tc = useMessages(chatMessages);
  const [open, setOpen] = useState(false);
  const id = useId();
  const kindText = kind === '转交' ? tc('msg.kind.transferred') : kind === '委派' ? tc('msg.kind.delegated') : kind;
  return (
    <>
      <SystemLine icon={<BoltIcon className="size-3.5 shrink-0" />}>
        <span className="inline-flex max-w-full items-center gap-1 align-middle">
          <span className="min-w-0 truncate">{tc('msg.delegatedTask', { sender, kind: kindText })}</span>
          {source && <Link className="shrink-0 text-accent hover:underline" href={source}>{tc('msg.viewSourceArrow')}</Link>}
          {text && <DelegationToggle open={open} controls={id} onClick={() => setOpen(!open)} />}
        </span>
      </SystemLine>
      {text && <div id={id} hidden={!open} className="mx-auto mt-1 max-w-[80%] rounded-2xl border border-dashed border-line px-3.5 py-2 text-[13px] whitespace-pre-wrap text-muted [overflow-wrap:anywhere]">{text}</div>}
    </>
  );
}

export function MessageList({ messages, speakers, busyBotIds, authors, feedback, onRegenerate, onRetry, onResume, onFormFallbackSend, onEdit, onQuote, editingId, delegatedFrom, askedFrom, userForms, secretRequests, runStats, runArtifacts, workdirSnapshots }: {
  workdirSnapshots?: string[];
  userForms?: UserForm[];
  secretRequests?: SecretRequest[];
  runStats?: Record<string, RunStat>;
  runArtifacts?: Record<string, RunArtifact[]>;
  delegatedFrom?: ConversationDetail['delegatedFrom']; askedFrom?: ConversationDetail['askedFrom']; messages: StoredMessage[]; speakers?: Map<string, Speaker>; busyBotIds?: Set<string>; authors?: Record<string, string>; feedback?: Record<string, Feedback>; onRegenerate?: () => void;
  /** 编辑自己发的消息并重新发送 */ onEdit?: (messageId: string, text: string) => void;
  /** 把这段内容引用到输入框 */ onQuote?: (text: string) => void;
  editingId?: string | null;
  /** 没做完时「再试一次」（群聊按各 Bot 最新失败轮独立触发，透传目标 botId / runId） */ onRetry?: (target?: { botId?: string; runId?: string }) => void;
  /** 中途中断且已有实质进展时「从断点继续」（群聊透传目标 botId / runId） */ onResume?: (prompt: string, target?: { botId?: string; runId?: string }) => void;
  /** 超时/跳过表单补填后作为消息继续发送 */ onFormFallbackSend?: (text: string) => void | Promise<void>;
}) {
  const { locale } = useI18n();
  const tc = useMessages(chatMessages);
  const me = useMe();
  const results = new Map<string, { value: unknown; isError: boolean; msgId: string; truncated: boolean }>();
  for (const m of messages) {
    if (m.role !== 'tool') continue;
    // 按「哪一轮 + 编号」匹配：Codex 每轮都从 item_1 开始编号，只看编号会串到别的轮
    for (const p of m.content.content ?? []) if (p.type === 'tool-result') results.set(`${m.runId}:${p.toolCallId}`, { ...unwrapOutput(p.output), msgId: m.id, truncated: !!p.truncated });
  }

  // 每轮回复的最后一条（下一条不是助理消息）显示 👍/👎
  const visible = messages.filter((m) => m.role !== 'tool');
  // 结果卡出现后，发起记录留在活动详情里，已回传的进度卡可以直接隐藏。
  const delegationResultMessages = new Set<string>();
  const returnedRuns = new Map<string, ReturnedDelegation>();
  const returnedCalls = new Map<string, ReturnedDelegation>();
  const unlinkedResults = new Map<string, ReturnedDelegation[]>();
  const launchedRuns = new Set<string>();
  const pendingByThread = new Map<string, { key: string; runId?: string }[]>();
  const transfersByBot = new Map<string, { key: string; runId?: string }[]>();
  for (const message of messages) {
    if (message.role === 'tool') {
      for (const part of message.content.content ?? []) {
        if (part.type !== 'tool-result') continue;
        const key = `${message.runId}:${part.toolCallId}`;
        const target = readDelegationTarget(part.toolName, results.get(key)?.value);
        if (!target?.conversationId) continue;
        const delivery = { key, runId: target.runId };
        if (target.runId) launchedRuns.add(target.runId);
        const pending = pendingByThread.get(target.conversationId) ?? [];
        pending.push(delivery);
        pendingByThread.set(target.conversationId, pending);
        if (part.toolName === 'transfer_task' && target.botId) {
          const transfers = transfersByBot.get(target.botId) ?? [];
          transfers.push(delivery);
          transfersByBot.set(target.botId, transfers);
        }
      }
    } else if (message.role === 'assistant') {
      const runId = message.content.transferredRunId;
      const transferred: ReturnedDelegation = { name: speakers?.get(message.authorBotId ?? '')?.name ?? tc('msg.takeoverBotFallback'), status: '已完成', text: '' };
      if (typeof runId === 'string') {
        returnedRuns.set(runId, transferred);
      } else if (message.authorBotId && typeof message.content.content === 'string'
        && /^（这件事已转交给「[^\n]+」，下面是 ta 的结果）\n/.test(message.content.content)) {
        const pending = transfersByBot.get(message.authorBotId)?.find((item) =>
          !returnedCalls.has(item.key) && (!item.runId || !returnedRuns.has(item.runId)));
        if (pending) returnedCalls.set(pending.key, transferred);
      }
    } else if (message.role === 'user') {
      const returned = readDelegationResults(userText(message.content.content));
      if (!returned) continue;
      delegationResultMessages.add(message.id);
      for (const result of returned) {
        if (result.runId && launchedRuns.has(result.runId)) {
          returnedRuns.set(result.runId, result);
          continue;
        }
        // 旧回传只有子对话 ID，匹配该对话最早一条尚未回传的委派。
        const pending = !result.runId && result.conversationId
          ? pendingByThread.get(result.conversationId)?.find((item) =>
            !returnedCalls.has(item.key) && (!item.runId || !returnedRuns.has(item.runId)))
          : undefined;
        if (pending) {
          returnedCalls.set(pending.key, result);
        } else if (message.runId) {
          const unlinked = unlinkedResults.get(message.runId) ?? [];
          unlinked.push(result);
          unlinkedResults.set(message.runId, unlinked);
        }
      }
    }
  }
  const formsByMessage = new Map<string, UserForm[]>();
  if (userForms?.length) {
    const lastByRun = new Map<string, string>();
    const callMessages = new Map<string, string>();
    for (const message of visible) {
      if (message.role !== 'assistant' || !message.runId) continue;
      lastByRun.set(message.runId, message.id);
      const parts = message.content.content;
      if (!Array.isArray(parts)) continue;
      for (const part of parts) {
        if (part.type === 'tool-call' && (part.toolName === 'request_user_form' || part.toolName === 'AskUserQuestion')) {
          callMessages.set(`${message.runId}:${part.toolCallId}`, message.id);
        }
      }
    }
    for (const form of userForms) {
      const id = callMessages.get(`${form.runId}:${form.toolCallId}`) ?? lastByRun.get(form.runId);
      if (id) formsByMessage.set(id, [...formsByMessage.get(id) ?? [], form]);
    }
  }
  const secretsByMessage = new Map<string, SecretRequest[]>();
  if (secretRequests?.length) {
    const lastByRun = new Map<string, string>();
    const callMessages = new Map<string, string>();
    for (const message of visible) {
      if (message.role !== 'assistant' || !message.runId) continue;
      lastByRun.set(message.runId, message.id);
      const parts = message.content.content;
      if (!Array.isArray(parts)) continue;
      for (const part of parts) {
        if (part.type === 'tool-call' && part.toolName === 'request_secret') {
          callMessages.set(`${message.runId}:${part.toolCallId}`, message.id);
        }
      }
    }
    for (const req of secretRequests) {
      const id = callMessages.get(`${req.runId}:${req.toolCallId}`) ?? lastByRun.get(req.runId);
      if (id) secretsByMessage.set(id, [...secretsByMessage.get(id) ?? [], req]);
    }
  }
  const turnEnd = new Set(visible.filter((m, i) => m.role === 'assistant' && visible[i + 1]?.role !== 'assistant' && userText(m.content.content).trim()).map((m) => m.id));

  let lastTime = 0;
  let lastSpeaker: string | null = null;
  let lastUserTime = 0;
  // 最后一轮回复才能重新生成；群聊里按每个 Bot 各自最新一轮独立判断是否允许重试
  const lastVisible = visible[visible.length - 1];
  const lastMsgByBot = new Map<string, StoredMessage>();
  if (speakers) {
    for (const m of visible) {
      if (m.role === 'assistant' && m.authorBotId) lastMsgByBot.set(m.authorBotId, m);
    }
  }
  const out: React.ReactNode[] = [];
  // 连续的助理消息（同一个说话的 Bot）合成一轮
  let group: StoredMessage[] = [];

  const flush = () => {
    if (!group.length) return;
    const msgs = group;
    group = [];
    const first = msgs[0];
    const t = new Date(first.createdAt).getTime();
    const divider = t - lastTime > 15 * 60 * 1000 ? <TimeDivider iso={first.createdAt} /> : null;
    lastTime = new Date(msgs[msgs.length - 1].createdAt).getTime();
    const who = speakers && first.authorBotId ? speakers.get(first.authorBotId) : undefined;
    const showWho = !!who && who.id !== lastSpeaker;
    if (who) lastSpeaker = who.id;
    const steps: Step[] = [];
    for (const m of msgs) {
      const c = m.content.content;
      const parts: any[] = typeof c === 'string' ? [{ type: 'text', text: c }] : (c ?? []);
      for (const p of parts) {
        if (p.type === 'text' && p.text?.trim()) steps.push({ kind: 'text', text: p.text });
        else if (p.type === 'reasoning' && p.text) steps.push({ kind: 'reasoning', text: p.text });
        else if (p.type === 'tool-call') {
          const key = `${m.runId}:${p.toolCallId}`;
          const r = results.get(key);
          const target = readDelegationTarget(p.toolName, r?.value);
          const delegationResult = returnedCalls.get(key) ?? (target?.runId ? returnedRuns.get(target.runId) : undefined);
          const truncated = !!p.truncated || !!r?.truncated;
          steps.push({
            kind: 'tool',
            id: p.toolCallId,
            name: p.toolName,
            input: p.input,
            output: r?.value,
            isError: r?.isError,
            delegationResult,
            full: truncated ? { toolCallId: p.toolCallId, callMsg: p.truncated ? m.id : undefined, resultMsg: r?.truncated ? r.msgId : undefined } : undefined,
          });
        }
      }
    }
    const end = msgs.find((m) => turnEnd.has(m.id));
    const runIds = [...new Set(msgs.map((m) => m.runId).filter((id): id is string => !!id))];
    const turnStat: RunStat | null = runStats && runIds.length
      ? runIds.reduce<RunStat | null>((acc, id) => {
          const st = runStats[id];
          if (!st) return acc;
          if (!acc) return { ...st };
          return {
            inputTokens: acc.inputTokens + st.inputTokens,
            cachedInputTokens: acc.cachedInputTokens + st.cachedInputTokens,
            outputTokens: acc.outputTokens + st.outputTokens,
            costUsd: acc.costUsd != null || st.costUsd != null ? (acc.costUsd ?? 0) + (st.costUsd ?? 0) : null,
            durationMs: acc.durationMs != null || st.durationMs != null ? (acc.durationMs ?? 0) + (st.durationMs ?? 0) : null,
          };
        }, null)
      : null;
    const turnArtifacts: RunArtifact[] = runArtifacts && runIds.length
      ? runIds.flatMap((id) => runArtifacts[id] ?? [])
      : [];
    const durationMs = turnStat?.durationMs ?? (lastUserTime ? lastTime - lastUserTime : null);
    const body = (
      <div key={first.id} className="space-y-1.5">
        {divider}
        {showWho && (
          <div className="flex items-center gap-1.5 pt-1 text-xs font-medium text-muted">
            <Avatar id={who!.id} emoji={who!.avatar} size={20} /> {who!.name}
          </div>
        )}
        <Turn steps={steps} durationMs={durationMs} runStat={turnStat} turnArtifacts={turnArtifacts} userForms={msgs.flatMap((message) => formsByMessage.get(message.id) ?? [])}
          secretRequests={msgs.flatMap((message) => secretsByMessage.get(message.id) ?? [])}
          delegationResults={runIds.flatMap((id) => unlinkedResults.get(id) ?? [])}
          onFormFallbackSend={onFormFallbackSend} />
        {(() => {
          const finalText = splitFinal(steps).final.map((x) => (x.kind === 'text' ? x.text : '')).join('\n\n').trim();
          const lastMsgText = userText(msgs[msgs.length - 1]?.content.content).trim();
          const isLast = msgs.includes(lastVisible);
          const isLastOfBot = !!(who && lastMsgByBot.get(who.id) && msgs.includes(lastMsgByBot.get(who.id)!));
          const botIdle = !who || !busyBotIds?.has(who.id);
          const canOfferRetry = speakers ? (isLastOfBot && botIdle) : isLast;
          const ended = /^⚠️ 任务(失败|已停止)/.test(lastMsgText) || /(?:^|\n)⚠️ 任务(失败|已停止)/.test(finalText);
          const failedRunId = [...msgs].reverse().find((m) => m.runId)?.runId ?? undefined;
          const target = who || failedRunId ? { botId: who?.id, runId: failedRunId } : undefined;
          const retry = canOfferRetry && ended
            ? (onRegenerate ?? (onRetry ? () => onRetry(target) : undefined))
            : undefined;
          const canResume = canOfferRetry && ended && !!onResume && hasCheckpointProgress(steps);
          if (canResume || retry) {
            return (
              <div className="flex flex-wrap items-center gap-2 pl-0.5">
                {canResume && (
                  <button
                    type="button"
                    onClick={() => onResume(buildResumePrompt(steps, locale), target)}
                    className="inline-flex items-center gap-1 rounded-full bg-accent px-3 py-1 text-xs font-medium text-white transition hover:brightness-95"
                  >
                    {tc('msg.resumeFromCheckpoint')}
                  </button>
                )}
                {retry && (
                  <button type="button" onClick={retry} className="inline-flex items-center gap-1 rounded-full border border-line px-2.5 py-1 text-xs text-muted transition hover:bg-hover hover:text-fg">
                    <RefreshIcon className="size-3.5" />{canResume ? tc('msg.retryFromScratch') : finalText.includes('已停止') ? tc('msg.rerun') : tc('msg.tryAgain')}
                  </button>
                )}
              </div>
            );
          }
          if (ended) return null;
          if (!finalText && !(isLast && onRegenerate) && !(feedback && end)) return null;
          return (
            <div className="flex flex-wrap items-center gap-0.5 pl-0.5">
              {finalText && <CopyButton text={finalText} />}
              {finalText && onQuote && <MsgAction title={tc('msg.quoteToInput')} onClick={() => onQuote(finalText)}><QuoteIcon className="size-3.5" /></MsgAction>}
              {isLast && onRegenerate && (
                <MsgAction title={tc('msg.regenerate')} onClick={onRegenerate}><RefreshIcon className="size-3.5" /></MsgAction>
              )}
              {feedback && end && <FeedbackBar messageId={end.id} initial={feedback[end.id]} />}
            </div>
          );
        })()}
      </div>
    );
    // 群聊里每个 Bot 的文件在它自己的工作区
    out.push(who ? <BotContext.Provider key={first.id} value={who.id}>{body}</BotContext.Provider> : body);
  };

  for (const m of messages) {
    if (m.role === 'tool') continue;
    if (delegationResultMessages.has(m.id)) {
      flush();
      lastSpeaker = null;
      lastUserTime = new Date(m.createdAt).getTime();
      continue;
    }
    if (m.role === 'assistant') {
      if (group.length && group[0].authorBotId !== m.authorBotId) flush();
      group.push(m);
      continue;
    }
    flush();
    const el = (() => {
        const t = new Date(m.createdAt).getTime();
        const divider = t - lastTime > 15 * 60 * 1000 ? <TimeDivider iso={m.createdAt} /> : null;
        lastTime = t;
        lastUserTime = t;
        if (m.role === 'user') {
          const text = userText(m.content.content);
          // 群聊：交接、交回和提示
          const back = text.match(/^【交回：(.+?) → (.+?)】/);
          if (back) {
            lastSpeaker = null;
            return (
              <div key={m.id}>
                {divider}
                <SystemLine icon={<BoltIcon className="size-3.5" />}>{tc('msg.handoffBack', { from: back[1], to: back[2] })}</SystemLine>
              </div>
            );
          }
          const handoff = text.match(/^【交接：(.+?) → (.+?)】([\s\S]*)$/);
          if (handoff || text.startsWith('【群聊提示】')) {
            lastSpeaker = null;
            return (
              <div key={m.id}>
                {divider}
                <SystemLine icon={<BoltIcon className="size-3.5" />}>
                  {handoff ? tc('msg.handoffTo', { from: handoff[1], to: handoff[2], note: handoff[3].slice(0, 80) }) : text.replace('【群聊提示】', '')}
                </SystemLine>
              </div>
            );
          }
          // 别的 Bot 来问问题（问答对话）：只显示问题本身，背景说明不摆出来
          const asked = text.match(/^【来自 (.+?) 的问题】\n?([\s\S]*)$/);
          if (asked) {
            lastSpeaker = null;
            const question = asked[2].split(/\n\n（/)[0].trim();
            const src = askedFrom ? (askedFrom.kind === 'group' ? `/g/${askedFrom.conversationId}` : `/b/${askedFrom.botId}?c=${askedFrom.conversationId}`) : null;
            return (
              <div key={m.id}>
                {divider}
                <SystemLine icon={<BoltIcon className="size-3.5" />}>
                  {tc('msg.askedBy', { sender: asked[1] })}
                  {src && <Link className="ml-1.5 text-accent hover:underline" href={src}>{tc('msg.viewSourceArrow')}</Link>}
                </SystemLine>
                <div className="mx-auto mt-1 max-w-[80%] rounded-2xl border border-dashed border-line px-3.5 py-2 text-[13px] text-muted"><Markdown text={question} /></div>
              </div>
            );
          }
          // 委派任务超过了等待时间：进展报告
          const progress = text.match(/^【委派进度：(.+?)】([\s\S]*?)(?:\n*<!-- child:([^:]+):(\S+) -->)?\s*$/);
          if (progress) {
            lastSpeaker = null;
            return (
              <div key={m.id}>
                {divider}
                <SystemLine icon={<ClockIcon className="size-3.5" />}>
                  {progress[1]} {progress[2].replace(/任务 ID：\S+。/, '').split('。')[0].trim()}
                  {progress[3] && <Link className="ml-1.5 text-accent hover:underline" href={`/b/${progress[3]}?c=${progress[4]}`}>{progress[2].includes('等待用户补充信息') ? tc('msg.fillInfoArrow') : tc('welcome.viewArrow')}</Link>}
                </SystemLine>
              </div>
            );
          }
          const review = text.match(/^【审阅结果：(.+?)】(通过|需要修改)（(.+?)）\n?([\s\S]*?)\n\n/);
          if (review) {
            lastSpeaker = null;
            const decision = review[2] === '通过' ? tc('msg.reviewDecision.approved') : tc('msg.reviewDecision.changes');
            return (
              <div key={m.id}>
                {divider}
                <SystemLine icon={<CheckIcon className="size-3.5" />}>{tc('msg.reviewResult', { reviewer: review[3], title: review[1], decision })}</SystemLine>
                {review[4].trim() && <div className="mx-auto mt-1 max-w-[80%] rounded-2xl border border-dashed border-line px-3.5 py-2 text-[13px] whitespace-pre-wrap text-muted">{review[4].trim()}</div>}
              </div>
            );
          }
          const routine = text.match(/^【定时任务：(.+?)】\n?([\s\S]*)$/);
          const delegated = text.match(/^【来自 (.+?) 的(委派|转交)任务】\n?([\s\S]*)$/);
          if (routine || delegated) {
            return (
              <div key={m.id}>
                {divider}
                {routine && <>
                  <SystemLine icon={<ClockIcon className="size-3.5" />}>
                    {`${routine[2].startsWith('（收到邮件）') ? tc('msg.trigger.email') : routine[2].startsWith('（到了你约定的时间）') ? tc('msg.trigger.once') : routine[2].startsWith('（Webhook 触发）') ? tc('msg.trigger.webhook') : tc('msg.trigger.routine')} · ${routine[1]}`}
                  </SystemLine>
                  <RoutinePromptBox text={routine[2].replace(/^（(收到邮件|到了你约定的时间|Webhook 触发|测试运行)）\n?/, '')} />
                </>}
                {delegated && <ReceivedDelegation sender={delegated[1]} kind={delegated[2]} text={delegated[3].trim()}
                  source={delegatedFrom && (delegatedFrom.kind === 'group' ? `/g/${delegatedFrom.conversationId}` : `/b/${delegatedFrom.botId}?c=${delegatedFrom.conversationId}`)} />}
                {userAttachments(m.content.content).length > 0 && (
                  <div className="mt-2 flex flex-wrap justify-center gap-2">
                    {userAttachments(m.content.content).map((a) => {
                      const src = uploadUrl(a.id, a.name);
                      const byName = kindOf(a.name);
                      const k = byName === 'markdown' || byName === 'text' ? byName : kindOf(a.mediaType || a.name);
                      return k === 'file' ? <FileChip key={a.id} name={a.name} href={src} /> : <MediaPreview key={a.id} src={src} name={a.name} kind={k} downloadSrc={k === 'markdown' || k === 'text' ? uploadUrl(a.id, a.name, true) : undefined} compact />;
                    })}
                  </div>
                )}
              </div>
            );
          }
          lastSpeaker = null;
          const shown = text.replace(/^【用户调用了技能 \/(\S+)[^】]*】\n?(<skill[\s\S]*?<\/skill>\n*)?/, '/$1 ');
          return (
            <div key={m.id}>
              {divider}
              {m.authorUserId && m.authorUserId !== me && authors?.[m.authorUserId] && <div className="pt-1 pr-1 text-right text-xs font-medium text-muted">{authors[m.authorUserId]}</div>}
              <div className={`group/msg ${editingId === m.id ? 'opacity-50' : ''}`}>
                <UserBubble text={shown} attachments={userAttachments(m.content.content)} />
                {shown.trim() && (
                  <div className="flex justify-end gap-0.5 pt-0.5 opacity-0 transition group-hover/msg:opacity-100 focus-within:opacity-100">
                    <CopyButton text={shown} />
                    {onQuote && <MsgAction title={tc('msg.quoteToInput')} onClick={() => onQuote(shown)}><QuoteIcon className="size-3.5" /></MsgAction>}
                    {onEdit && !shown.startsWith('/') && <MsgAction title={tc('msg.editAndResend')} onClick={() => onEdit(m.id, shown)}><EditIcon className="size-3.5" /></MsgAction>}
                  </div>
                )}
              </div>
            </div>
          );
        }

        return null;
    })();
    if (el) out.push(el);
  }
  flush();
  return <>{out}</>;
}

function MsgAction({ title, onClick, children }: { title: string; onClick: () => void; children: React.ReactNode }) {
  return (
    <Tooltip label={title}>
      <button type="button" aria-label={title} onClick={onClick} className="inline-flex size-6 items-center justify-center rounded-md text-muted transition hover:bg-hover hover:text-fg">
        {children}
      </button>
    </Tooltip>
  );
}

export function UserBubble({ text, attachments = [], localPreviews }: { text: string; attachments?: Attachment[]; localPreviews?: Record<string, string> }) {
  const [lightboxIdx, setLightboxIdx] = useState<number | null>(null);
  const imageAtts = attachments.filter((a) => kindOf(a.name) !== 'markdown' && kindOf(a.mediaType || a.name) === 'image');
  const lightboxItems: LightboxItem[] = imageAtts.map((a) => ({
    src: localPreviews?.[a.id] ?? uploadUrl(a.id, a.name),
    downloadSrc: uploadUrl(a.id, a.name, true),
    name: a.name,
    kind: 'image',
  }));
  return (
    <div className="flex flex-col items-end gap-1.5">
      {attachments.length > 0 && (
        <div className="flex max-w-[80%] flex-wrap justify-end gap-2">
          {attachments.map((a) => {
            const src = localPreviews?.[a.id] ?? uploadUrl(a.id, a.name);
            const byName = kindOf(a.name);
            const k = byName === 'markdown' || byName === 'text' ? byName : kindOf(a.mediaType || a.name);
            const imgIdx = k === 'image' ? imageAtts.findIndex((x) => x.id === a.id) : -1;
            return k === 'file' ? (
              <FileChip key={a.id} name={a.name} href={src} size={a.size || undefined} />
            ) : (
              <MediaPreview
                key={a.id}
                src={src}
                name={a.name}
                kind={k}
                downloadSrc={uploadUrl(a.id, a.name, true)}
                compact
                onImageOpen={imgIdx >= 0 && lightboxItems.length > 1 ? () => setLightboxIdx(imgIdx) : undefined}
              />
            );
          })}
        </div>
      )}
      {text.trim() && <div className="max-w-[min(560px,80%)] rounded-[20px] rounded-br-md bg-accent px-3.5 py-2 whitespace-pre-wrap text-white">{text}</div>}
      {lightboxIdx !== null && lightboxItems.length > 0 && (
        <Lightbox
          src={lightboxItems[lightboxIdx].src}
          items={lightboxItems}
          initialIndex={lightboxIdx}
          onClose={() => setLightboxIdx(null)}
        />
      )}
    </div>
  );
}

/** 回复里已经包含本地媒体 Markdown 链接（如 `[成片.mp4](file:///...)`），Markdown 渲染器会直接展示，无需再从反引号路径重复猜测 */
function hasInlineLocalMediaLink(text: string): boolean {
  for (const m of text.matchAll(/!?\[[^\]]*\]\(([^)\s]+)\)/g)) {
    const href = m[1].replace(/^file:\/\/(?:localhost)?/i, '').replace(/#.*$/, '');
    if (isLocalRef(href)) {
      const k = kindOf(href);
      if (k !== 'file' && k !== 'markdown') return true;
    }
  }
  return false;
}

export function BotBubble({ text, streaming, deliveredPaths }: { text: string; streaming?: boolean; deliveredPaths?: ReadonlyMap<string, string> }) {
  // 本轮已经通过 deliver_files 明确提交了交付物，或正文已用 Markdown 链接内联展示媒体时，
  // 不再从反引号/裸路径猜测额外渲染一份媒体预览，避免重复
  const files = streaming || (deliveredPaths && deliveredPaths.size > 0) || hasInlineLocalMediaLink(text) ? [] : findMediaPaths(text);
  return (
    <div className="flex flex-col items-start gap-1.5">
      <div className={`max-w-[min(680px,85%)] rounded-[20px] rounded-bl-md bg-bubble px-3.5 py-2 `}>
        <Markdown text={text} deliveredPaths={deliveredPaths} streaming={streaming} />
      </div>
      <MediaGallery paths={files} inferred />
    </div>
  );
}

export function Reasoning({ text }: { text: string }) {
  const tc = useMessages(chatMessages);
  return (
    <details className="max-w-[min(680px,85%)] text-[13px] text-muted">
      <summary className="cursor-pointer py-1 select-none">{tc('msg.reasoning')}</summary>
      <div className="mt-1 border-l-2 border-line pl-3 whitespace-pre-wrap">{text}</div>
    </details>
  );
}

/** 切换对话、历史消息还没到的时候用灰色气泡占位，避免整块空白再突然弹出 */
export function ThreadSkeleton() {
  const tc = useMessages(chatMessages);
  const rows: { mine?: boolean; w: string; h: string }[] = [
    { mine: true, w: 'w-48', h: 'h-9' }, { w: 'w-[min(520px,80%)]', h: 'h-20' }, { mine: true, w: 'w-64', h: 'h-9' }, { w: 'w-[min(420px,70%)]', h: 'h-14' },
  ];
  return (
    <div className="space-y-3 pt-2" role="status" aria-label={tc('msg.loadingConversation')}>
      {rows.map((r, i) => (
        <div key={i} className={`flex ${r.mine ? 'justify-end' : 'justify-start'}`}>
          <div className={`${r.w} ${r.h} rounded-[20px] ${r.mine ? 'rounded-br-md' : 'rounded-bl-md'} bg-active/70 motion-safe:animate-pulse`} style={{ animationDelay: `${i * 120}ms` }} />
        </div>
      ))}
    </div>
  );
}
