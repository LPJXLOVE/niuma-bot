'use client';
import { useState } from 'react';
import { api, findMediaPaths, kindOf, toolLabel } from '@/lib/api';
import { MediaGallery } from './media';
import { PageCard } from './page-card';
import { CheckIcon, ChevronIcon, XIcon } from './icons';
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
  if (name === 'use_skill' || name === 'save_skill' || name === 'create_routine') return input.name;
  if (name === 'publish_page') return input.title;
  if (name === 'delegate_task') return input.task;
  return '';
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

/** 工具调用：一行轻量的“活动”记录，点击展开输入输出。extrasOnly：只显示产出（网页报告、审阅卡片等） */
export function ToolCard({ name, input: rawInput, output: rawOutput, isError, pending, full, extrasOnly }: { name: string; input: unknown; output?: unknown; isError?: boolean; pending?: boolean; full?: FullSource; extrasOnly?: boolean }) {
  const [open, setOpen] = useState(false);
  const [loaded, setLoaded] = useState<{ input?: unknown; output?: unknown } | null>(null);
  const input = loaded?.input ?? rawInput;
  const output = loaded?.output ?? rawOutput;
  const toggle = () => {
    if (!open && full && !loaded) loadFull(full).then(setLoaded).catch(() => {});
    setOpen(!open);
  };
  const denied = (output as any)?.denied;
  const summary = summarize(name, input);
  const media = pending ? [] : producedMedia(name, input as any, output, !isError && !denied);
  return (
    <div className="max-w-[min(680px,85%)]">
      {!extrasOnly && <button onClick={toggle} className="group flex max-w-full items-center gap-1.5 rounded-full py-1 pr-2 pl-1 text-[13px] text-muted transition hover:bg-hover hover:text-fg">
        <span className={`flex size-5 shrink-0 items-center justify-center rounded-full ${pending ? '' : isError || denied ? 'bg-err/10 text-err' : 'bg-accent-soft text-accent'}`}>
          {pending ? <span className="size-3 animate-spin rounded-full border-2 border-muted/40 border-t-accent" /> : isError || denied ? <XIcon className="size-3" /> : <CheckIcon className="size-3" />}
        </span>
        <span className="shrink-0 font-medium">{toolLabel(name)}</span>
        {summary && <span className="truncate font-mono text-xs opacity-80">{summary}</span>}
        <ChevronIcon className={`size-3.5 shrink-0 opacity-0 transition group-hover:opacity-100 ${open ? 'rotate-90 opacity-100' : ''}`} />
      </button>}
      {name === 'publish_page' && (output as any)?.pageId && (
        <div className="mt-1 mb-1 ml-6">
          <PageCard id={(output as any).pageId} title={(output as any).title} version={(output as any).version} />
        </div>
      )}
      {name === 'request_review' && (output as any)?.reviewId && <ReviewCard id={(output as any).reviewId} />}
      {name === 'delegate_task' && (output as any)?.conversationId && (
        <a href={`/b/${(output as any).botId}?c=${(output as any).conversationId}`} className="mt-0.5 ml-7 inline-block text-xs text-accent hover:underline">
          查看 {(output as any).delegatedTo} 的进展 →
        </a>
      )}
      {media.length > 0 && !extrasOnly && (
        <div className="mt-1 mb-1 ml-6">
          <MediaGallery paths={media} compact />
        </div>
      )}
      {open && !extrasOnly && (
        <div className="mt-1 mb-2 ml-6 space-y-2 rounded-2xl border border-line bg-panel p-3 text-xs">
          <div>
            <div className="label">输入</div>
            <pre className="max-h-60 overflow-auto rounded-lg bg-code p-2 font-mono whitespace-pre-wrap">{pretty(input)}</pre>
          </div>
          {output !== undefined && (
            <div>
              <div className="label">输出</div>
              <pre className="max-h-80 overflow-auto rounded-lg bg-code p-2 font-mono whitespace-pre-wrap">{pretty(output)}</pre>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
