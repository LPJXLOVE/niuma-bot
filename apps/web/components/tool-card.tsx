'use client';
import { DelegationCard } from './delegation-card';
import Link from 'next/link';
import { useEffect, useId, useRef, useState } from 'react';
import { api, findMediaPaths, kindOf, toolLabel } from '@/lib/api';
import { getLocale, translate, useI18n, useMessages, type Locale } from '@/lib/i18n';
import { chatMessages } from '@/lib/i18n/locales/chat';
import { BotContext, BotFile, MediaGallery, useBotId } from './media';
import { PageCard } from './page-card';
import { ChangeSetCard } from './change-set';
import { CanvasChip } from './canvas-panel';
import { CheckIcon, ChevronIcon, CopyIcon, GroupChatIcon, XIcon } from './icons';
import { Tooltip } from './tooltip';
import { ReviewCard } from './review-card';
import { Markdown } from './markdown';
import { delegationStatusLabel, type ReturnedDelegation } from './delegation-result';

/** 识别本机引擎通过 read_file / Read / view_file 读取原生 SKILL.md 的调用，运行时直接显性展示为“使用技能” */
export function detectSkillRead(name: string, input: any): string | null {
  if (!input || typeof input !== 'object') return null;
  if (name !== 'read_file' && name !== 'Read' && name !== 'view_file' && name !== 'cloud_read_file') return null;
  const p = typeof input.path === 'string' ? input.path : typeof input.file_path === 'string' ? input.file_path : typeof input.Path === 'string' ? input.Path : '';
  if (!p) return null;
  const m = /(?:^|[\\/])skills[\\/]([^\\/]+)[\\/]SKILL\.md$/i.exec(p.trim());
  return m ? m[1] : null;
}

export function summarize(name: string, input: any, locale: Locale = getLocale()): string {
  if (!input || typeof input !== 'object') return '';
  if (name === 'bash') return input.command;
  if (name === 'browser_navigate') return input.url;
  if (name === 'browser_type') return input.text;
  if (name === 'browser_wait') {
    const parts: string[] = [];
    if (Array.isArray(input.until) && input.until.length) parts.push(input.until.join(' / '));
    else if (typeof input.text === 'string' && input.text) parts.push(input.text);
    if (typeof input.gone === 'string' && input.gone) parts.push(`-${input.gone}`);
    if (typeof input.xhr === 'string' && input.xhr) parts.push(`xhr:${input.xhr}`);
    if (!parts.length && typeof input.ms === 'number') parts.push(`${Math.round(input.ms / 1000)}s`);
    const limit = typeof input.timeoutSec === 'number' ? ` (≤${input.timeoutSec}s)` : '';
    return parts.length ? `${parts.join(' · ')}${limit}` : limit.trim();
  }
  if (input.path) return input.path;
  if (input.file_path) return input.file_path;
  if (input.pattern) return input.pattern;
  if (input.query) return input.query;
  if (input.url) return input.url;
  if (name === 'edit_files' && Array.isArray(input.changes)) return input.changes.map((c: any) => String(c.path).split('/').pop()).join(', ');
  if (input.description) return input.description;
  if (name === 'remember') return input.content;
  if (name === 'Skill') return input.skill ?? input.name ?? '';
  if (name === 'use_skill' || name === 'save_skill' || name === 'install_skill' || name === 'create_routine' || name === 'create_bot') return input.name;
  if (name === 'publish_page' || name === 'canvas_write' || name === 'create_group' || name === 'propose_changes') return input.title;
  if (name === 'canvas_edit') return translate(chatMessages, 'tool.canvasEdits', { n: input.edits?.length ?? 0 }, locale);
  if (name === 'ask_bot') return input.question;
  return '';
}

/** 摘要里的长路径缩短：家目录写成 ~，本机 Agent 的工作目录写成 . */
export function shortenPaths(s: string): string {
  return s
    .replace(/[^\s'"=]*\/data\/agents\/bot_[a-z0-9]+(\/|(?=[\s'"]|$))/g, './')
    .replace(/(?:\/Users|\/home)\/[^/\s'"]+\//g, '~/');
}

const firstLine = (s: unknown) =>
  String(s ?? '')
    .split('\n')
    .map((x) => x.trim())
    .filter(Boolean);

/** 这一步失败了吗、为什么：命令看退出码和最后的报错，其他看 error 字段 */
export function failureOf(output: unknown, isError?: boolean, locale: Locale = getLocale()): string | null {
  // 本机 Agent 的工具结果存成 JSON 文字：先解析
  let o = output as any;
  if (typeof o === 'string' && o.trimStart().startsWith('{')) {
    try {
      o = JSON.parse(o);
    } catch {
      // 不是 JSON，按文字处理
    }
  }
  if (o?.denied) return translate(chatMessages, 'tool.denied', undefined, locale);
  if (o && typeof o === 'object') {
    if (o.timedOut) return translate(chatMessages, 'tool.timedOut', undefined, locale);
    if (typeof o.exitCode === 'number' && o.exitCode !== 0) {
      const lines = firstLine(o.stderr || o.output || o.stdout);
      const msg = lines.reverse().find((l) => /error|fail|denied|not found|no such|cannot|无法|错误|失败/i.test(l)) ?? lines[0];
      return `${translate(chatMessages, 'tool.exitCode', { code: o.exitCode }, locale)}${msg ? ` · ${msg}` : ''}`;
    }
    if (typeof o.error === 'string') return firstLine(o.error)[0] ?? translate(chatMessages, 'tool.failed', undefined, locale);
  }
  if (isError) return firstLine(typeof o === 'string' ? o : JSON.stringify(o ?? ''))[0]?.slice(0, 200) ?? translate(chatMessages, 'tool.failed', undefined, locale);
  return null;
}

/** 复制到剪贴板；用局域网 IP 打开（非 HTTPS）时没有 clipboard 接口，退回到旧办法 */
export async function copyText(text: string) {
  if (window.isSecureContext && navigator.clipboard) {
    try {
      // 有的环境里 writeText 既不成功也不报错：1 秒没结果就换旧办法
      await Promise.race([navigator.clipboard.writeText(text), new Promise((_, no) => setTimeout(() => no(new Error('timeout')), 1000))]);
      return;
    } catch {
      // 继续用旧办法
    }
  }
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  const ok = document.execCommand('copy');
  ta.remove();
  if (!ok) throw new Error(translate(chatMessages, 'tool.copyFailed'));
}

/** 复制按钮：只有图标，悬停提示「复制」，复制后短暂变成对勾 */
export function CopyButton({ text, label, className = '' }: { text: string; label?: string; className?: string }) {
  const { t } = useI18n();
  const [done, setDone] = useState(false);
  const tip = done ? t('copied') : (label ?? t('copy'));
  return (
    <Tooltip label={tip} open={done}>
      <button
        type="button"
        aria-label={tip}
        className={`inline-flex size-6 items-center justify-center rounded-md text-muted transition hover:bg-hover hover:text-fg ${done ? 'text-ok hover:text-ok' : ''} ${className}`}
        onClick={() => copyText(text).then(() => { setDone(true); setTimeout(() => setDone(false), 1500); }).catch(() => {})}
      >
        {done ? <CheckIcon className="size-3.5" /> : <CopyIcon className="size-3.5" />}
      </button>
    </Tooltip>
  );
}

const pretty = (v: unknown) => (typeof v === 'string' ? v : JSON.stringify(v, null, 2));

const SCREENSHOT = /screenshot/i;
const WRITERS = new Set(['write_file', 'Write', 'edit_files']);
/** 工具产生的媒体文件：截图类看输出，写文件类看输入 */
function producedMedia(name: string, input: any, output: unknown, ok: boolean): string[] {
  if (!ok) return [];
  if (SCREENSHOT.test(name)) {
    const p = (output as any)?.path;
    return typeof p === 'string' ? [p] : findMediaPaths(typeof output === 'string' ? output : JSON.stringify(output ?? ''));
  }
  // 生成的图片：直接显示在对话里
  if (name === 'generate_image') {
    const p = (output as any)?.path;
    return typeof p === 'string' ? [p] : [];
  }
  if (WRITERS.has(name)) {
    const paths: string[] = [input?.path, input?.file_path, ...(Array.isArray(input?.changes) ? input.changes.map((c: any) => c.path) : [])].filter(Boolean);
    return paths.filter((p) => kindOf(p) !== 'file');
  }
  return [];
}

/** 输入或输出在网页版里被截断了：展开时从这些消息取完整内容 */
export interface FullSource { toolCallId: string; callMsg?: string; resultMsg?: string }

async function loadFull(f: FullSource): Promise<{ input?: unknown; output?: unknown }> {
  const pick = async (id: string | undefined, type: string) => {
    if (!id) return undefined;
    const m = await api<any>(`/api/messages/${id}/full`);
    return (m.content?.content ?? []).find((p: any) => p.type === type && p.toolCallId === f.toolCallId);
  };
  const [call, result] = await Promise.all([pick(f.callMsg, 'tool-call'), pick(f.resultMsg, 'tool-result')]);
  const out = result?.output;
  return { input: call?.input, output: out && typeof out === 'object' && 'value' in out ? out.value : out };
}

type DeliveryMeta = { width?: number; height?: number; durationSec?: number; hasVideo?: boolean; hasAudio?: boolean; summary?: string };
type DeliveryResult = { files?: { id: string; botId: string; path: string; sourcePath?: string; sourceRef?: string; meta?: DeliveryMeta }[]; unavailable?: string[]; invalid?: { path: string; reason: string }[]; warnings?: string[]; cloudFailures?: { path: string; message: string }[] };

export function readDeliveryResult(output: unknown): DeliveryResult | null {
  if (typeof output === 'string') {
    const cleaned = output.replace(/^(?:Created At:[^\n]*\nCompleted At:[^\n]*\n)+/, '').trim();
    try { output = JSON.parse(cleaned); } catch { return null; }
  }
  return output && typeof output === 'object' ? output as DeliveryResult : null;
}

interface DelegationTarget {
  botId?: string;
  conversationId?: string;
  runId?: string;
  delegatedTo?: string;
  transferredTo?: string;
}

export function readDelegationTarget(name: string, output: unknown): DelegationTarget | null {
  if (name !== 'delegate_task' && name !== 'transfer_task') return null;
  if (typeof output === 'string') {
    try { output = JSON.parse(output); } catch { return null; }
  }
  return output && typeof output === 'object' ? output as DelegationTarget : null;
}

/** 工具调用：一行轻量的“活动”记录，点击展开输入输出。extrasOnly：只显示产出（网页报告、审阅卡片等） */
/** 工具结果里的「删除前备份」记录（本机 Agent 的结果是 JSON 文字，先解析） */
function undoOf(output: unknown): { id?: string; items?: { path: string; type: string }[] } | undefined {
  let o = output as any;
  if (typeof o === 'string' && o.trimStart().startsWith('{')) {
    try { o = JSON.parse(o); } catch { o = null; }
  }
  return o?.undo;
}
/** 删除过、可以撤销：折叠起来的步骤里也要让「撤销删除」露在外面 */
export const hasUndo = (output: unknown) => !!undoOf(output)?.id;

/** 删除前备份过的命令：显示备份了什么，可以一键撤销（把文件搬回原处） */
function UndoChip({ output }: { output: unknown }) {
  const { isEn } = useI18n();
  const tc = useMessages(chatMessages);
  const u = undoOf(output);
  const [state, setState] = useState<{ busy?: boolean; done?: string; error?: string }>({});
  if (!u?.id || !Array.isArray(u.items) || !u.items.length) return null;
  const sep = isEn ? ', ' : '、';
  const names = u.items.map((i) => i.path.replace(/^\/workspace\//, '')).slice(0, 3).join(sep) + (u.items.length > 3 ? tc('tool.undoMore', { n: u.items.length }) : '');
  async function restore() {
    setState({ busy: true });
    try {
      const r = await api<{ restored: { path: string; renamed: boolean }[] }>(`/api/undo/${u!.id}`, { method: 'POST' });
      const renamed = r.restored.filter((x) => x.renamed).length;
      setState({
        done: renamed
          ? tc('tool.undoRestoredRenamed', { n: r.restored.length, renamed })
          : tc('tool.undoRestored', { n: r.restored.length }),
      });
    } catch (e: any) {
      setState({ error: e?.message ?? tc('tool.undoFailed') });
    }
  }
  return (
    <div className="mt-0.5 mb-1 ml-7 flex flex-wrap items-center gap-x-2 text-xs text-muted">
      <span className="min-w-0 truncate" title={u.items.map((i) => i.path).join('\n')}>{tc('tool.backedUpBeforeDelete', { names })}</span>
      {state.done ? <span className="text-ok">{state.done}</span> : state.error ? <span className="text-err">{state.error}</span> : (
        <button className="rounded-md px-1.5 py-0.5 text-accent hover:bg-hover disabled:opacity-50" disabled={state.busy} onClick={restore}>{state.busy ? tc('tool.restoring') : tc('tool.undoDelete')}</button>
      )}
    </div>
  );
}

export function ToolCard({ name, input: rawInput, output: rawOutput, isError, pending, full, extrasOnly, deliveryShown, delegationResult }: { name: string; input: unknown; output?: unknown; isError?: boolean; pending?: boolean; full?: FullSource; extrasOnly?: boolean; deliveryShown?: boolean; delegationResult?: ReturnedDelegation }) {
  const { locale, isEn } = useI18n();
  const tc = useMessages(chatMessages);
  // 这次工具调用是不是在眼前发生的（刚从「执行中」变成「完成」）：是的话 Canvas 自动在侧边打开
  const wasPending = useRef(false);
  if (pending) wasPending.current = true;
  const [open, setOpen] = useState(false);
  const [loaded, setLoaded] = useState<{ input?: unknown; output?: unknown } | null>(null);
  const input = loaded?.input ?? rawInput;
  const output = loaded?.output ?? rawOutput;
  const loadDetails = () => {
    if (full && !loaded) loadFull(full).then(setLoaded).catch(() => {});
  };
  const toggle = () => {
    if (!open) loadDetails();
    setOpen(!open);
  };
  const isDelegation = name === 'delegate_task' || name === 'transfer_task';
  const taskInput = isDelegation ? (input as { task?: unknown } | null)?.task : undefined;
  const task = typeof taskInput === 'string' ? taskInput : undefined;
  const target = readDelegationTarget(name, output);
  const delegation = delegationResult ? null : target;
  const resolvedDelegation = delegationResult && {
    ...delegationResult,
    name: target?.delegatedTo ?? target?.transferredTo ?? delegationResult.name,
    botId: delegationResult.botId ?? target?.botId,
    conversationId: delegationResult.conversationId ?? target?.conversationId,
  };
  const delivered = name === 'deliver_files' && !deliveryShown ? readDeliveryResult(output) : null;
  let deliveredLink: { title?: string; url?: string; description?: string } | null = null;
  if (name === 'deliver_link' && !pending && !deliveryShown) {
    let raw: any = output;
    if (raw && typeof raw === 'object' && raw.type === 'text' && typeof raw.value === 'string') raw = raw.value;
    if (typeof raw === 'string') {
      try { raw = JSON.parse(raw); } catch { raw = null; }
    }
    if (raw && typeof raw === 'object' && raw.ok && typeof raw.url === 'string') {
      deliveredLink = { title: raw.title, url: raw.url, description: raw.description };
    }
  }
  let newBot = name === 'create_bot' ? output as { botId?: string; name?: string; created?: boolean; ready?: boolean } | null : null;
  if (typeof newBot === 'string') {
    try { newBot = JSON.parse(newBot); } catch { newBot = null; }
  }
  let newGroup: { groupId?: string; title?: string; members?: { id: string; name: string; ready?: boolean }[]; started?: boolean; routine?: { name?: string; trigger?: string }; unreadyMembers?: string[] } | null = null;
  if (name === 'create_group') {
    let raw: any = output;
    if (raw && typeof raw === 'object' && raw.type === 'text' && typeof raw.value === 'string') raw = raw.value;
    if (typeof raw === 'string') {
      try { raw = JSON.parse(raw); } catch { raw = null; }
    }
    if (raw && typeof raw === 'object') newGroup = raw;
  }
  const failure = pending ? null : failureOf(output, isError, locale);
  const readSkillName = detectSkillRead(name, input);
  const displayLabel = readSkillName ? toolLabel('use_skill', locale) : toolLabel(name, locale);
  const summary = readSkillName ?? shortenPaths(summarize(name, input, locale) ?? '');
  const media = pending ? [] : producedMedia(name, input as any, output, !failure);
  const sep = isEn ? ', ' : '、';
  return (
    <div className="max-w-[min(680px,85%)]">
      {!extrasOnly && <button onClick={toggle} className="group flex max-w-full items-center gap-1.5 rounded-full py-1 pr-2 pl-1 text-[13px] text-muted transition hover:bg-hover hover:text-fg">
        <span className={`flex size-5 shrink-0 items-center justify-center rounded-full ${pending ? '' : failure ? 'bg-err/10 text-err' : 'bg-accent-soft text-accent'}`}>
          {pending ? <span className="size-3 animate-spin rounded-full border-2 border-muted/40 border-t-accent" /> : failure ? <XIcon className="size-3" /> : <CheckIcon className="size-3" />}
        </span>
        <span className="shrink-0 font-medium">{displayLabel}</span>
        {resolvedDelegation && <span className="min-w-0 truncate">{resolvedDelegation.name}</span>}
        {resolvedDelegation && <span className={`shrink-0 text-xs ${resolvedDelegation.status === '失败' ? 'text-err' : 'text-muted'}`}>{delegationStatusLabel(resolvedDelegation.status, locale)}</span>}
        {summary && !resolvedDelegation && <span className="truncate font-mono text-xs opacity-80">{summary}</span>}
        <ChevronIcon className={`size-3.5 shrink-0 opacity-0 transition group-hover:opacity-100 ${open ? 'rotate-90 opacity-100' : ''}`} />
      </button>}
      {failure && !extrasOnly && !open && <div className="-mt-0.5 mb-0.5 ml-7 truncate text-xs text-err/90" title={failure}>{shortenPaths(failure)}</div>}
      {!pending && <UndoChip output={output} />}
      {deliveredLink?.url && (
        <div className="mt-1 mb-1 ml-6">
          <a
            href={deliveredLink.url}
            target="_blank"
            rel="noopener noreferrer"
            className="flex max-w-md items-start gap-2.5 rounded-2xl border border-line bg-panel px-3.5 py-2.5 text-xs transition hover:border-accent/50 hover:bg-hover/40"
          >
            <span className="mt-0.5 shrink-0 text-sm">🔗</span>
            <span className="min-w-0 flex-1 space-y-0.5">
              <span className="block truncate font-medium text-fg">{deliveredLink.title || deliveredLink.url}</span>
              {deliveredLink.description && <span className="line-clamp-2 block text-muted">{deliveredLink.description}</span>}
              <span className="block truncate font-mono text-[11px] text-accent">{deliveredLink.url}</span>
            </span>
          </a>
        </div>
      )}
      {name === 'publish_page' && (output as any)?.pageId && (
        <div className="mt-1 mb-1 ml-6">
          <PageCard id={(output as any).pageId} title={(output as any).title} version={(output as any).version} />
        </div>
      )}
      {name === 'propose_changes' && (output as any)?.changeSetId && (
        <div className="mt-1 mb-1 ml-6">
          <ChangeSetCard id={(output as any).changeSetId} />
        </div>
      )}
      {(name === 'canvas_write' || name === 'canvas_edit') && (output as any)?.pageId && (
        <div className="mt-1 mb-1 ml-6">
          <CanvasChip id={(output as any).pageId} title={(output as any).title} version={(output as any).version} live={wasPending.current} />
        </div>
      )}
      {Array.isArray(delivered?.files) && delivered.files.length > 0 && (
        <div className="mt-1 mb-1 ml-6 space-y-1">
          <div className="text-xs text-muted">{tc('tool.deliveredCount', { n: delivered.files.length })}</div>
          <div className="flex flex-wrap gap-2">
            {delivered.files.map((file) => <BotFile key={file.id} path={file.path} ownerId={file.botId} compact />)}
          </div>
          {!!delivered.unavailable?.length && <div className="text-xs text-err">{tc('turn.unavailableFiles', { n: delivered.unavailable.length })}</div>}
        </div>
      )}
      {name === 'request_review' && (output as any)?.reviewId && <ReviewCard id={(output as any).reviewId} />}
      {!failure && newBot?.botId && /^bot_[a-z0-9]+$/.test(newBot.botId) && (
        <div className="my-1 flex max-w-full flex-wrap items-center gap-x-2 gap-y-1 px-1.5 py-1 text-[13px]">
          <span className="inline-flex min-w-0 items-center gap-1.5">
            <CheckIcon className="size-3.5 shrink-0 text-ok" />
            <span className="truncate font-medium" title={newBot.name}>{newBot.name ?? 'Bot'}</span>
          </span>
          <span className="shrink-0 text-xs text-muted">{newBot.created ? tc('tool.botCreated') : tc('tool.botExists')}</span>
          {!newBot.ready && <span className="shrink-0 text-xs text-warn">{tc('tool.modelPending')}</span>}
          <span className="inline-flex shrink-0 items-center gap-2 text-xs">
            {newBot.ready && <Link href={`/b/${newBot.botId}`} className="rounded-sm font-medium text-accent hover:underline focus-visible:outline-2 focus-visible:outline-accent">{tc('tool.openChat')}</Link>}
            <Link href={`/b/${newBot.botId}?settings=基本设置`} className={`rounded-sm hover:underline focus-visible:outline-2 focus-visible:outline-accent ${newBot.ready ? 'text-muted hover:text-fg' : 'font-medium text-accent'}`}>
              {newBot.ready ? tc('tool.settings') : tc('tool.goSettings')}
            </Link>
          </span>
        </div>
      )}
      {!failure && newGroup?.groupId && /^conv_[a-z0-9]+$/.test(newGroup.groupId) && (
        <div className="my-1 flex max-w-full flex-wrap items-center gap-x-2 gap-y-1 rounded-xl border border-line bg-panel px-3 py-2 text-[13px]">
          <span className="inline-flex min-w-0 items-center gap-1.5">
            <GroupChatIcon className="size-4 shrink-0 text-accent" />
            <span className="truncate font-medium" title={newGroup.title}>{newGroup.title ?? tc('tool.groupFallback')}</span>
          </span>
          {Array.isArray(newGroup.members) && newGroup.members.length > 0 && (
            <span className="min-w-0 truncate text-xs text-muted" title={newGroup.members.map((m) => m.name).join(sep)}>
              {newGroup.members.map((m) => m.name).join(sep)}
            </span>
          )}
          {newGroup.routine && <span className="shrink-0 rounded-full bg-accent-soft px-1.5 py-0.5 text-[11px] text-accent" title={newGroup.routine.trigger}>{tc('tool.routineSet')}</span>}
          {newGroup.started && <span className="shrink-0 rounded-full bg-accent-soft px-1.5 py-0.5 text-[11px] text-accent">{tc('tool.discussionStarted')}</span>}
          {!!newGroup.unreadyMembers?.length && <span className="shrink-0 text-xs text-warn">{tc('tool.someModelsPending')}</span>}
          <Link href={`/g/${newGroup.groupId}`} className="ml-auto shrink-0 rounded-sm text-xs font-medium text-accent hover:underline focus-visible:outline-2 focus-visible:outline-accent">
            {tc('tool.enterGroupArrow')}
          </Link>
        </div>
      )}
      {delegation?.botId && delegation.conversationId && (
        <div className="my-1">
          <DelegationCard runId={delegation.runId} botId={delegation.botId} conversationId={delegation.conversationId} name={delegation.delegatedTo ?? delegation.transferredTo} task={task} onOpenTask={full?.callMsg ? loadDetails : undefined} />
        </div>
      )}
      {media.length > 0 && !extrasOnly && (
        <div className="mt-1 mb-1 ml-6">
          <MediaGallery paths={media} compact />
        </div>
      )}
      {open && !extrasOnly && (
        <div className={`mt-1 mb-2 ml-6 space-y-2 text-xs ${resolvedDelegation ? 'border-l border-line pl-2.5' : 'rounded-2xl border border-line bg-panel p-3'}`}>
          {resolvedDelegation && <DelegationResultBody result={resolvedDelegation} />}
          <div>
            <div className="flex items-center justify-between"><span className="label">{tc('tool.input')}</span><CopyButton text={pretty(input)} /></div>
            <pre className="max-h-60 overflow-auto rounded-lg bg-code p-2 font-mono whitespace-pre-wrap">{pretty(input)}</pre>
          </div>
          {output !== undefined && (
            <div>
              <div className="flex items-center justify-between"><span className="label">{tc('tool.output')}</span><CopyButton text={pretty(output)} /></div>
              <pre className="max-h-80 overflow-auto rounded-lg bg-code p-2 font-mono whitespace-pre-wrap">{pretty(output)}</pre>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export function DelegationResultBody({ result }: { result: ReturnedDelegation }) {
  const tc = useMessages(chatMessages);
  const currentBotId = useBotId();
  const href = result.botId && result.conversationId ? `/b/${result.botId}?c=${result.conversationId}` : undefined;
  return (
    <div className="space-y-1 [overflow-wrap:anywhere]">
      {result.text && <BotContext.Provider value={result.botId ?? currentBotId}><Markdown text={result.text} /></BotContext.Provider>}
      {href && <Link href={href} className="inline-block text-accent hover:underline">{tc('tool.viewSubthreadArrow')}</Link>}
    </div>
  );
}

interface TeammateAnswer {
  answer: string;
  from?: string;
  exchangeConversationId?: string;
  botId?: string;
}

function readTeammateAnswer(output: unknown): TeammateAnswer | null {
  if (typeof output === 'string') {
    try { output = JSON.parse(output); } catch { return null; }
  }
  const result = output as Partial<TeammateAnswer> | null | undefined;
  return typeof result?.answer === 'string' && result.answer.trim() ? result as TeammateAnswer : null;
}

export function TeammateAnswers({ replies }: { replies: { id: string; output?: unknown; full?: FullSource }[] }) {
  const { t } = useI18n();
  const tc = useMessages(chatMessages);
  const [open, setOpen] = useState(false);
  const groupId = useId();
  const answers = replies.flatMap(({ id, output, full }, index) => {
    const answer = readTeammateAnswer(output);
    return answer ? [{ key: `${id}:${index}`, answer, full }] : [];
  });
  if (!answers.length) return null;

  return (
    <section aria-label={tc('tool.teammateAnswers')} className="my-1 max-w-[min(680px,85%)]">
      <button type="button" aria-expanded={open} aria-controls={groupId} onClick={() => setOpen(!open)}
        className="group inline-flex items-center gap-2 rounded-md px-1.5 py-1 text-xs text-muted hover:bg-hover hover:text-fg focus-visible:outline-2 focus-visible:outline-accent">
        <span>{tc('tool.teammateAnswersCount', { n: answers.length })}</span>
        <span className="group-hover:underline">{open ? t('collapse') : tc('page.view')}</span>
      </button>
      <div id={groupId} hidden={!open} className="mt-1 divide-y divide-line rounded-xl border border-line bg-panel">
        {open && answers.map(({ key, answer, full }) => <AskAnswer key={key} initial={answer} full={full} single={answers.length === 1} />)}
      </div>
    </section>
  );
}

function AskAnswer({ initial, full, single }: { initial: TeammateAnswer; full?: FullSource; single: boolean }) {
  const { t } = useI18n();
  const tc = useMessages(chatMessages);
  const [expanded, setExpanded] = useState(false);
  const [loaded, setLoaded] = useState<TeammateAnswer | null>(null);
  const detailId = useId();
  const showDetails = single || expanded;
  const { from, answer, botId, exchangeConversationId } = loaded ?? initial;
  const href = botId && exchangeConversationId ? `/b/${botId}?c=${exchangeConversationId}` : undefined;
  const resultMsg = full?.resultMsg;
  const toolCallId = full?.toolCallId;

  useEffect(() => {
    if (!showDetails || loaded || !resultMsg || !toolCallId) return;
    let current = true;
    loadFull({ toolCallId, resultMsg }).then(({ output }) => {
      if (current) setLoaded(readTeammateAnswer(output));
    }).catch(() => {});
    return () => { current = false; };
  }, [showDetails, loaded, resultMsg, toolCallId]);

  return (
    <div className="px-3.5 py-2.5 text-[13px]">
      <div className="flex items-center gap-2 text-muted">
        <span className="min-w-0 truncate"><span className="font-medium text-fg">{from ?? tc('tool.teammateFallback')}</span>{tc('tool.answeredBy')}</span>
        {!single && <button type="button" aria-expanded={expanded} aria-controls={detailId}
          className="ml-auto shrink-0 rounded-sm text-xs text-accent hover:underline focus-visible:outline-2 focus-visible:outline-accent"
          onClick={() => setExpanded(!expanded)}>
          {expanded ? t('collapse') : tc('tool.expandAnswer')}
        </button>}
      </div>
      <div id={detailId} hidden={!showDetails}>
        {showDetails && <div className="mt-2 space-y-2 border-t border-line pt-2">
          <div className="whitespace-pre-wrap [overflow-wrap:anywhere]">{answer}</div>
          {href && <Link href={href} className="inline-block text-xs text-accent hover:underline">{tc('tool.viewExchangeArrow')}</Link>}
        </div>}
      </div>
    </div>
  );
}
