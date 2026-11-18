'use client';
import { DelegationCard } from './delegation-card';
import Link from 'next/link';
import { useRef, useState } from 'react';
import { api, findMediaPaths, kindOf, toolLabel } from '@/lib/api';
import { BotFile, MediaGallery } from './media';
import { PageCard } from './page-card';
import { CanvasChip } from './canvas-panel';
import { CheckIcon, ChevronIcon, CopyIcon, XIcon } from './icons';
import { ReviewCard } from './review-card';

export function summarize(name: string, input: any): string {
  if (!input || typeof input !== 'object') return '';
  if (name === 'bash') return input.command;
  if (name === 'browser_navigate') return input.url;
  if (name === 'browser_type') return input.text;
  if (input.path) return input.path;
  if (input.file_path) return input.file_path;
  if (input.pattern) return input.pattern;
  if (input.query) return input.query;
  if (input.url) return input.url;
  if (name === 'edit_files' && Array.isArray(input.changes)) return input.changes.map((c: any) => String(c.path).split('/').pop()).join(', ');
  if (input.description) return input.description;
  if (name === 'remember') return input.content;
  if (name === 'use_skill' || name === 'save_skill' || name === 'install_skill' || name === 'create_routine' || name === 'create_bot') return input.name;
  if (name === 'publish_page' || name === 'canvas_write') return input.title;
  if (name === 'canvas_edit') return `${input.edits?.length ?? 0} 处修改`;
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
export function failureOf(output: unknown, isError?: boolean): string | null {
  // 本机 Agent 的工具结果存成 JSON 文字：先解析
  let o = output as any;
  if (typeof o === 'string' && o.trimStart().startsWith('{')) {
    try {
      o = JSON.parse(o);
    } catch {
      // 不是 JSON，按文字处理
    }
  }
  if (o?.denied) return '未获批准';
  if (o && typeof o === 'object') {
    if (o.timedOut) return '超时';
    if (typeof o.exitCode === 'number' && o.exitCode !== 0) {
      const lines = firstLine(o.stderr || o.output || o.stdout);
      const msg = lines.reverse().find((l) => /error|fail|denied|not found|no such|cannot|无法|错误|失败/i.test(l)) ?? lines[0];
      return `退出码 ${o.exitCode}${msg ? ` · ${msg}` : ''}`;
    }
    if (typeof o.error === 'string') return firstLine(o.error)[0] ?? '失败';
  }
  if (isError) return firstLine(typeof o === 'string' ? o : JSON.stringify(o ?? ''))[0]?.slice(0, 200) ?? '失败';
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
  if (!ok) throw new Error('复制失败');
}

/** 复制按钮：只有图标，悬停提示「复制」，复制后短暂变成对勾 */
export function CopyButton({ text, label = '复制', className = '' }: { text: string; label?: string; className?: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      title={done ? '已复制' : label}
      aria-label={done ? '已复制' : label}
      className={`inline-flex items-center rounded-md p-1 text-muted transition hover:bg-hover hover:text-fg ${done ? 'text-ok hover:text-ok' : ''} ${className}`}
      onClick={() => copyText(text).then(() => { setDone(true); setTimeout(() => setDone(false), 1500); }).catch(() => {})}
    >
      {done ? <CheckIcon className="size-3.5" /> : <CopyIcon className="size-3.5" />}
    </button>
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

type DeliveryResult = { files?: { id: string; botId: string; path: string; sourcePath?: string; sourceRef?: string }[]; unavailable?: string[]; cloudFailures?: { path: string; message: string }[] };

export function readDeliveryResult(output: unknown): DeliveryResult | null {
  if (typeof output === 'string') {
    try { output = JSON.parse(output); } catch { return null; }
  }
  return output && typeof output === 'object' ? output as DeliveryResult : null;
}

/** 工具调用：一行轻量的“活动”记录，点击展开输入输出。extrasOnly：只显示产出（网页报告、审阅卡片等） */
export function ToolCard({ name, input: rawInput, output: rawOutput, isError, pending, full, extrasOnly, deliveryShown }: { name: string; input: unknown; output?: unknown; isError?: boolean; pending?: boolean; full?: FullSource; extrasOnly?: boolean; deliveryShown?: boolean }) {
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
  let delegation = isDelegation ? output as { botId?: string; conversationId?: string; runId?: string; delegatedTo?: string; transferredTo?: string } | null : null;
  if (typeof delegation === 'string') {
    try { delegation = JSON.parse(delegation); } catch { delegation = null; }
  }
  let asked = name === 'ask_bot' ? output as { from?: string; answer?: string; exchangeConversationId?: string; botId?: string } | null : null;
  if (typeof asked === 'string') {
    try { asked = JSON.parse(asked); } catch { asked = null; }
  }
  const delivered = name === 'deliver_files' && !deliveryShown ? readDeliveryResult(output) : null;
  let newBot = name === 'create_bot' ? output as { botId?: string; name?: string; created?: boolean; ready?: boolean } | null : null;
  if (typeof newBot === 'string') {
    try { newBot = JSON.parse(newBot); } catch { newBot = null; }
  }
  const failure = pending ? null : failureOf(output, isError);
  const summary = shortenPaths(summarize(name, input) ?? '');
  const media = pending ? [] : producedMedia(name, input as any, output, !failure);
  return (
    <div className="max-w-[min(680px,85%)]">
      {!extrasOnly && <button onClick={toggle} className="group flex max-w-full items-center gap-1.5 rounded-full py-1 pr-2 pl-1 text-[13px] text-muted transition hover:bg-hover hover:text-fg">
        <span className={`flex size-5 shrink-0 items-center justify-center rounded-full ${pending ? '' : failure ? 'bg-err/10 text-err' : 'bg-accent-soft text-accent'}`}>
          {pending ? <span className="size-3 animate-spin rounded-full border-2 border-muted/40 border-t-accent" /> : failure ? <XIcon className="size-3" /> : <CheckIcon className="size-3" />}
        </span>
        <span className="shrink-0 font-medium">{toolLabel(name)}</span>
        {summary && <span className="truncate font-mono text-xs opacity-80">{summary}</span>}
        <ChevronIcon className={`size-3.5 shrink-0 opacity-0 transition group-hover:opacity-100 ${open ? 'rotate-90 opacity-100' : ''}`} />
      </button>}
      {failure && !extrasOnly && !open && <div className="-mt-0.5 mb-0.5 ml-7 truncate text-xs text-err/90" title={failure}>{shortenPaths(failure)}</div>}
      {name === 'publish_page' && (output as any)?.pageId && (
        <div className="mt-1 mb-1 ml-6">
          <PageCard id={(output as any).pageId} title={(output as any).title} version={(output as any).version} />
        </div>
      )}
      {(name === 'canvas_write' || name === 'canvas_edit') && (output as any)?.pageId && (
        <div className="mt-1 mb-1 ml-6">
          <CanvasChip id={(output as any).pageId} title={(output as any).title} version={(output as any).version} live={wasPending.current} />
        </div>
      )}
      {Array.isArray(delivered?.files) && delivered.files.length > 0 && (
        <div className="mt-1 mb-1 ml-6 space-y-1">
          <div className="text-xs text-muted">已交付 {delivered.files.length} 个文件</div>
          <div className="flex flex-wrap gap-2">
            {delivered.files.map((file) => <BotFile key={file.id} path={file.path} ownerId={file.botId} compact />)}
          </div>
          {!!delivered.unavailable?.length && <div className="text-xs text-err">{delivered.unavailable.length} 个文件无法读取</div>}
        </div>
      )}
      {name === 'request_review' && (output as any)?.reviewId && <ReviewCard id={(output as any).reviewId} />}
      {asked?.answer && (
        <div className="mt-1 mb-1 ml-6">
          <AskAnswer from={asked.from ?? '队友'} answer={asked.answer} href={asked.botId && asked.exchangeConversationId ? `/b/${asked.botId}?c=${asked.exchangeConversationId}` : undefined} />
        </div>
      )}
      {!failure && newBot?.botId && /^bot_[a-z0-9]+$/.test(newBot.botId) && (
        <div className="my-1 ml-6 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-xl border border-line px-3 py-2 text-sm">
          <span className="font-medium">{newBot.name}</span>
          <span className="text-xs text-muted">{newBot.created ? '已创建' : '已有同名 Bot'}{!newBot.ready && ' · 待配置模型'}</span>
          {newBot.ready && <Link href={`/b/${newBot.botId}`} className="text-accent">打开对话</Link>}
          <Link href={`/b/${newBot.botId}?settings=基本设置`} className="text-accent">{newBot.ready ? '设置' : '配置模型'}</Link>
        </div>
      )}
      {delegation?.botId && delegation.conversationId && (
        <div className="mt-1 mb-1 ml-6">
          <DelegationCard runId={delegation.runId} botId={delegation.botId} conversationId={delegation.conversationId} name={delegation.delegatedTo ?? delegation.transferredTo} task={task} onOpenTask={full?.callMsg ? loadDetails : undefined} />
        </div>
      )}
      {media.length > 0 && !extrasOnly && (
        <div className="mt-1 mb-1 ml-6">
          <MediaGallery paths={media} compact />
        </div>
      )}
      {open && !extrasOnly && (
        <div className="mt-1 mb-2 ml-6 space-y-2 rounded-2xl border border-line bg-panel p-3 text-xs">
          <div>
            <div className="flex items-center justify-between"><span className="label">输入</span><CopyButton text={pretty(input)} /></div>
            <pre className="max-h-60 overflow-auto rounded-lg bg-code p-2 font-mono whitespace-pre-wrap">{pretty(input)}</pre>
          </div>
          {output !== undefined && (
            <div>
              <div className="flex items-center justify-between"><span className="label">输出</span><CopyButton text={pretty(output)} /></div>
              <pre className="max-h-80 overflow-auto rounded-lg bg-code p-2 font-mono whitespace-pre-wrap">{pretty(output)}</pre>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/** 问队友（ask_bot）得到的回答：直接显示在提问方的对话里 */
function AskAnswer({ from, answer, href }: { from: string; answer: string; href?: string }) {
  const [all, setAll] = useState(false);
  const long = answer.length > 280;
  return (
    <div className="max-w-md rounded-2xl border border-line bg-panel px-3 py-2 text-[13px]">
      <div className="mb-0.5 flex items-center gap-2 text-xs text-muted">
        <span><span className="font-medium text-fg">{from}</span> 回答</span>
        {href && <Link href={href} className="ml-auto text-accent hover:underline">查看问答 →</Link>}
      </div>
      <div className="whitespace-pre-wrap">{long && !all ? `${answer.slice(0, 280)}…` : answer}</div>
      {long && <button type="button" className="mt-0.5 text-xs text-muted hover:text-fg" onClick={() => setAll(!all)}>{all ? '收起' : '展开全部'}</button>}
    </div>
  );
}
