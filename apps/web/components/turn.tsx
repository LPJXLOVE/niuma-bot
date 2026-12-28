'use client';
import { activityParts, friendlyError, writtenPaths } from '@/lib/activity';
import { kindOf, mediaUrl, type RunArtifact, type RunStat, type SecretRequest, type UserForm } from '@/lib/api';
import { getLocale, translate, useI18n, useMessages, type Locale } from '@/lib/i18n';
import { chatMessages } from '@/lib/i18n/locales/chat';
import { AudioPlayer, BotFile, FileChip, ImageCard, Lightbox, useBotId, VideoCard, type LightboxItem } from './media';
import { delegationStatusLabel, type ReturnedDelegation } from './delegation-result';
import { useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { UserFormCard } from './user-form';
import { SecretRequestCard } from './secret-request-card';
import { ChevronIcon } from './icons';
import { BotBubble, Reasoning } from './messages';
import { hasUndo, DelegationResultBody, failureOf, readDeliveryResult, TeammateAnswers, ToolCard, type FullSource } from './tool-card';
import { Elapsed, extractPlan, liveDoing, RunAvatar, RunLine, RunProgress, type RunInfo } from './run-status';
import { CloudCopiesContext, CloudUploadAction, cloudCopyKey, type CloudCopy } from './cloud-artifacts';
import { DeliveryLinkCard, type DeliveryLinkItem } from './delivery-link-card';
import { useCanvas } from './canvas-panel';
import { PageCard } from './page-card';

/**
 * 一轮回复 = 过程（中途的说明、思考、工具调用）+ 最终回复。
 * 过程默认折叠成一行摘要，最终回复用完整气泡；运行中时过程展开，只显示最近几步。
 */
export type Step =
  | { kind: 'text'; text: string }
  | { kind: 'reasoning'; text: string }
  | { kind: 'tool'; id: string; name: string; input: unknown; output?: unknown; isError?: boolean; pending?: boolean; full?: FullSource; delegationResult?: ReturnedDelegation };

/** 实时事件里的片段（对话页、群聊页共用） */
export type LiveSeg =
  | { kind: 'text'; text: string }
  | { kind: 'reasoning'; text: string }
  | { kind: 'tool'; id: string; name: string; input: unknown; output?: unknown; isError?: boolean; done: boolean };

export const liveSteps = (segs: LiveSeg[]): Step[] => segs.map((s) => (s.kind === 'tool' ? { kind: 'tool', id: s.id, name: s.name, input: s.input, output: s.output, isError: s.isError, pending: !s.done } : s));

export function hasCheckpointProgress(steps: Step[]): boolean {
  const { process } = splitFinal(steps);
  return process.some((s) => s.kind === 'tool');
}

export function buildResumePrompt(steps: Step[], locale: Locale = getLocale()): string {
  const tc = (key: keyof typeof chatMessages & string, vars?: Record<string, string | number>) => translate(chatMessages, key, vars, locale);
  const sep = locale === 'en' ? ', ' : '、';
  const { process } = splitFinal(steps);
  const plan = extractPlan(process);
  const lines = [tc('turn.resumeIntro')];
  if (plan?.length) {
    const done = plan.filter((p) => p.status === 'done').map((p) => p.text);
    const remaining = plan.filter((p) => p.status !== 'done').map((p) => p.text);
    if (done.length) lines.push(tc('turn.resumeDone', { items: done.join(sep) }));
    if (remaining.length) lines.push(tc('turn.resumeRemaining', { items: remaining.join(sep) }));
  } else {
    const tools = process.filter((s): s is Extract<Step, { kind: 'tool' }> => s.kind === 'tool');
    const parts = activityParts(tools.map((t) => ({ name: t.name, input: t.input, output: t.output, failed: !t.pending && !!failureOf(t.output, t.isError, locale) })), locale);
    if (parts.length) lines.push(tc('turn.resumeExecuted', { items: parts.slice(-5).join(' · ') }));
  }
  return lines.join('\n');
}

/** 最后一个工具调用 / 思考之后的文字是最终回复，前面的都算过程 */
export function splitFinal(steps: Step[]): { process: Step[]; final: Step[] } {
  let i = steps.length;
  while (i > 0 && steps[i - 1].kind === 'text') i--;
  return { process: steps.slice(0, i), final: steps.slice(i) };
}

/** 这些工具的产出（网页报告、审阅、委派、改动单回执和回滚按钮）折叠时也要看得到 */
const KEEP_VISIBLE = new Set(['publish_page', 'generate_image', 'canvas_write', 'canvas_edit', 'deliver_files', 'deliver_link', 'request_review', 'create_bot', 'create_group', 'propose_changes']);

function summary(process: Step[], locale: Locale) {
  const tools = process.filter((s): s is Extract<Step, { kind: 'tool' }> => s.kind === 'tool');
  const failedSet = new Set(tools.filter((t) => !t.pending && failureOf(t.output, t.isError, locale)).map((t) => t.id));
  const parts = activityParts(tools.map((t) => ({ name: t.name, input: t.input, output: t.output, failed: failedSet.has(t.id) })), locale);
  // 末尾连续失败了几步：中途偶尔失败是常态（grep 没匹配、文件不存在后换办法），连续失败才说明可能卡住了
  let failStreak = 0;
  for (let i = tools.length - 1; i >= 0; i--) {
    if (tools[i].pending) continue;
    if (!failedSet.has(tools[i].id)) break;
    failStreak++;
  }
  return { steps: tools.length, parts: parts.length > 3 ? [...parts.slice(0, 3), '…'] : parts, failed: failedSet.size, failStreak };
}

/** 进行中连续失败到这么多步才提示用户看一眼 */
const STUCK_STREAK = 3;

const duration = (ms: number, locale: Locale) => (
  ms < 60_000
    ? translate(chatMessages, 'turn.durSec', { n: Math.max(1, Math.round(ms / 1000)) }, locale)
    : ms < 3600_000
      ? translate(chatMessages, 'turn.durMin', { n: Math.round(ms / 60_000) }, locale)
      : translate(chatMessages, 'turn.durHour', { n: (ms / 3600_000).toFixed(1) }, locale)
);

function StepView({ s, deliveryShown }: { s: Step; deliveryShown?: boolean }) {
  if (s.kind === 'reasoning') return <Reasoning text={s.text} />;
  if (s.kind === 'text') return s.text.trim() ? <div className="max-w-[min(680px,85%)] py-0.5 pl-1 text-[13px] whitespace-pre-wrap text-muted">{s.text.trim()}</div> : null;
  return <ToolCard name={s.name} input={s.input} output={s.output} isError={s.isError} pending={s.pending} full={s.full} deliveryShown={deliveryShown} delegationResult={s.delegationResult} />;
}

/** 运行中只显示最近这么多步 */
const LIVE_TAIL = 6;
type DeliveryFile = { botId: string; path: string; sourcePath?: string | null; sourceRef?: string; meta?: { summary?: string } };
type DeliveryLink = DeliveryLinkItem;
type DeliveryPage = { id: string; title: string; version?: number; canvas: boolean };
const basename = (path: string) => path.split('/').pop() || path;

function readDeliveredLinks(output: unknown): DeliveryLink[] {
  let raw: any = output;
  if (raw && typeof raw === 'object' && raw.type === 'text' && typeof raw.value === 'string') raw = raw.value;
  if (typeof raw === 'string') {
    try { raw = JSON.parse(raw); } catch { return []; }
  }
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.links)) return [];
  return raw.links.filter((x: any): x is DeliveryLink => Boolean(x && typeof x.url === 'string' && /^https?:\/\//i.test(x.url)));
}
const deliveryKey = ({ botId, path }: DeliveryFile) => `${botId}:${path}`;
const deliveryOrder = { video: 0, image: 1, html: 2, audio: 2, markdown: 3, text: 3, pdf: 3, file: 5 };
const deliveryRank = (path: string) => /\.zip$/i.test(path) ? 4 : deliveryOrder[kindOf(path)];

function turnFiles(process: Step[], final: Step[], botId: string | null, copies: ReadonlyMap<string, CloudCopy>, turnArtifacts?: RunArtifact[]) {
  const tools = process.filter((step): step is Extract<Step, { kind: 'tool' }> => step.kind === 'tool');
  const writes = writtenPaths(tools.map((tool) => ({ name: tool.name, input: tool.input, failed: !!failureOf(tool.output, tool.isError) })));
  const delivered = new Map<string, DeliveryFile>();
  const deliveredLinks = new Map<string, DeliveryLink>();
  const deliveredPages = new Map<string, DeliveryPage>();
  const deliverySteps = new Set<string>();
  const unavailable = new Set<string>();
  const local = new Map<string, string | undefined>();
  const hasTruthSource = Boolean(turnArtifacts && turnArtifacts.length > 0);
  if (hasTruthSource) {
    // 单一事实源：优先使用后端 artifacts 表按 runId 查出的 deliverable 成果，确保与成果库 100% 同步
    for (const a of turnArtifacts!) {
      if (a.kind === 'page') {
        deliveredPages.set(a.id, { id: a.id, title: a.title, version: a.version, canvas: Boolean(a.canvas) });
      } else if (a.kind === 'link' && a.url && /^https?:\/\//i.test(a.url)) {
        deliveredLinks.set(a.url, { id: a.id, title: a.title, url: a.url, description: a.description || undefined });
      } else if (a.kind === 'file' && a.path) {
        const owner = a.botId ?? botId ?? '';
        if (owner) delivered.set(deliveryKey({ botId: owner, path: a.path }), { botId: owner, path: a.path, sourcePath: a.sourcePath });
      }
    }
    for (const tool of tools) {
      if (tool.pending) continue;
      if (
        tool.name === 'deliver_files' ||
        tool.name === 'deliver_link' ||
        tool.name === 'publish_page' ||
        tool.name === 'canvas_write' ||
        tool.name === 'canvas_edit' ||
        tool.name === 'cloud_task' ||
        tool.name === 'run_subtask' ||
        tool.name === 'run_subtasks'
      ) {
        deliverySteps.add(tool.id);
        const result = readDeliveryResult(tool.output);
        for (const failure of result?.cloudFailures ?? []) local.set(failure.path, failure.message);
      }
    }
  } else {
    // 兼容旧历史轮次（run_id 字段上线前未入库关联的运行）
    let lastDeliverSucceeded = false;
    for (const tool of tools) {
      if (tool.pending) continue;
      if (tool.name === 'publish_page' || tool.name === 'canvas_write' || tool.name === 'canvas_edit') {
        const out = tool.output as any;
        if (out?.pageId) {
          deliveredPages.set(out.pageId, {
            id: out.pageId,
            title: out.title || 'Page',
            version: out.version,
            canvas: tool.name !== 'publish_page' || Boolean(out.canvas),
          });
          deliverySteps.add(tool.id);
        }
        continue;
      }
      if (tool.name === 'deliver_link') {
        let raw: any = tool.output;
        if (raw && typeof raw === 'object' && raw.type === 'text' && typeof raw.value === 'string') raw = raw.value;
        if (typeof raw === 'string') { try { raw = JSON.parse(raw); } catch { raw = null; } }
        if (raw?.ok && typeof raw.url === 'string' && /^https?:\/\//i.test(raw.url)) {
          deliveredLinks.set(raw.url, { id: raw.id, title: raw.title, url: raw.url, description: raw.description });
          deliverySteps.add(tool.id);
        }
        continue;
      }
      if (tool.name === 'run_subtask' || tool.name === 'run_subtasks') {
        const subLinks = readDeliveredLinks(tool.output);
        for (const link of subLinks) deliveredLinks.set(link.url, link);
        if (subLinks.length) deliverySteps.add(tool.id);
      }
      if (tool.name !== 'deliver_files' && tool.name !== 'cloud_task' && tool.name !== 'run_subtask' && tool.name !== 'run_subtasks') continue;
      const result = readDeliveryResult(tool.output);
      if (!result?.files?.length && !result?.cloudFailures?.length && !result?.unavailable?.length) continue;
      for (const file of result.files ?? []) delivered.set(deliveryKey(file), file);
      for (const failure of result.cloudFailures ?? []) local.set(failure.path, failure.message);
      for (const path of result.unavailable ?? []) unavailable.add(path);
      if (tool.name === 'deliver_files') {
        lastDeliverSucceeded = Boolean(result.files?.length) && !(result.unavailable?.length);
      }
      deliverySteps.add(tool.id);
    }
    // 同轮后续重试已成功交付且无缺失，清掉前面失败尝试留下的旧 unavailable 告警
    if (lastDeliverSucceeded && delivered.size > 0) unavailable.clear();
  }

  const reply = final.map((step) => step.kind === 'text' ? step.text : '').join('\n');
  if (botId) {
    // 旧回复可能只给了绝对路径。只有明确引用的文件才提供补传入口。
    for (const match of reply.matchAll(/\x60(\/[^\x60\n]+)\x60|\]\(<(\/[^>\n]+)>\)|(?<![\w:/])(\/(?:Users|home)\/[^\s\x60'"()<>|（）【】，。；、:：]+\.[a-z0-9]{1,10})(?=[\s\x60'"()<>|（）【】，。；、:：]|$)/gi)) {
      const path = match[1] ?? match[2] ?? match[3];
      if (!path.startsWith('/workspace/') && /\.[a-z0-9]{1,10}$/i.test(path) && !local.has(path)) local.set(path, undefined);
    }
    for (const [key, file] of delivered) {
      if (file.botId !== botId) continue;
      if (file.sourcePath) local.delete(file.sourcePath);
      if (!file.path.startsWith('/') || file.path.startsWith('/workspace/')) continue;
      const existing = copies.get(cloudCopyKey(botId, file.path));
      if (existing) delivered.delete(key);
      if (!local.has(file.path)) local.set(file.path, undefined);
    }
    for (const path of local.keys()) {
      const copy = copies.get(cloudCopyKey(botId, path));
      if (copy) {
        delivered.set(deliveryKey(copy), copy);
        local.delete(path);
      }
    }
  }

  const files = Array.from(delivered.values());
  // 正式交付物已经过过程文件过滤，直接统一呈现，不再用脆弱的文件名文本匹配拆分主次
  const primary = [...files];
  const additional: DeliveryFile[] = [];

  // 旧对话打包交付时，项目中的单独一份 Markdown 也可以直接预览。
  if (botId && primary.some((file) => /\.zip$/i.test(file.path)) && !files.some((file) => kindOf(file.path) === 'markdown')) {
    const notes = writes.filter((path) => kindOf(path) === 'markdown' && primary.some((file) => {
      const dir = path.slice(0, path.lastIndexOf('/') + 1);
      return file.botId === botId && dir && file.path.startsWith(dir);
    }));
    if (notes.length === 1) primary.push({ botId, path: notes[0] });
  }
  primary.sort((a, b) => deliveryRank(a.path) - deliveryRank(b.path));

  const localFiles = [...primary, ...additional].filter((file) => file.botId === botId);
  const paths = new Map(localFiles.map((file) => [file.path, file.path]));
  for (const file of localFiles) {
    if (file.sourcePath) paths.set(file.sourcePath, file.path);
    if (file.sourceRef) paths.set(file.sourceRef, file.path);
    const name = basename(file.path);
    if (localFiles.filter((other) => basename(other.path) === name).length === 1) {
      paths.set(name, file.path);
      paths.set(`./${name}`, file.path);
    }
  }
  for (const path of unavailable) {
    if (paths.has(path)) unavailable.delete(path);
  }
  return { primary, additional, pages: Array.from(deliveredPages.values()), links: Array.from(deliveredLinks.values()), paths, deliverySteps, local, unavailable: unavailable.size, work: writes.filter((path) => !paths.has(path)) };
}

function fmtTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/, '')}k`;
  return String(n);
}

function fmtCost(usd: number | null | undefined): string | null {
  if (usd == null || usd <= 0) return null;
  if (usd < 0.01) return '<$0.01';
  return `$${usd.toFixed(2)}`;
}

function formatRunStat(stat: RunStat | null | undefined, locale: Locale): { compact: string; detail: string } | null {
  if (!stat) return null;
  const total = stat.inputTokens + stat.outputTokens;
  if (total <= 0 && !stat.costUsd) return null;
  const cost = fmtCost(stat.costUsd);
  const cachePct = stat.inputTokens > 0 && stat.cachedInputTokens > 0 ? Math.min(100, Math.round((stat.cachedInputTokens / stat.inputTokens) * 100)) : 0;
  const compact = [total > 0 ? `${fmtTokens(total)} tok` : null, cost].filter(Boolean).join(' · ');
  const detail = [
    stat.inputTokens > 0
      ? (cachePct > 0
          ? translate(chatMessages, 'turn.statInputCached', { n: fmtTokens(stat.inputTokens), pct: cachePct }, locale)
          : translate(chatMessages, 'turn.statInput', { n: fmtTokens(stat.inputTokens) }, locale))
      : null,
    stat.outputTokens > 0 ? translate(chatMessages, 'turn.statOutput', { n: fmtTokens(stat.outputTokens) }, locale) : null,
    cost,
  ].filter(Boolean).join(' · ');
  return compact ? { compact, detail } : null;
}

/** 汇报计划进度的工具（和 extractPlan 认得的一致） */
const PLAN_TOOLS = new Set(['update_plan', 'TodoWrite', 'todo_list']);

export function Turn({ steps, live, durationMs, runStat, turnArtifacts, streaming, runInfo, userForms, secretRequests, delegationResults = [], onFormFallbackSend }: { steps: Step[]; live?: boolean; durationMs?: number | null; runStat?: RunStat | null; turnArtifacts?: RunArtifact[]; streaming?: boolean; runInfo?: RunInfo; userForms?: UserForm[]; secretRequests?: SecretRequest[]; delegationResults?: ReturnedDelegation[]; onFormFallbackSend?: (text: string) => void | Promise<void> }) {
  const { locale } = useI18n();
  const tc = useMessages(chatMessages);
  const { process, final } = splitFinal(steps);
  const botId = useBotId();
  const { copies, upload } = useContext(CloudCopiesContext);
  const delivery = live ? null : turnFiles(process, final, botId, copies, turnArtifacts);
  const [open, setOpen] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const meaningful = delegationResults.length > 0 || process.some((s) => s.kind !== 'text' || s.text.trim());
  const s = summary(process, locale);
  // 中间步骤失败但最后做完了是常态，只有这一轮最终失败才标红
  const runFailed = final.some((x) => x.kind === 'text' && /^⚠️ 任务失败：/.test(x.text.trim()));
  // 进行中也要让这些工具卡片一直挂着：Canvas 靠「执行中 → 完成」的瞬间在侧边自动打开；执行中的卡片本身不显示内容
  const kept = process.filter((x): x is Extract<Step, { kind: 'tool' }> => x.kind === 'tool' && (KEEP_VISIBLE.has(x.name) || hasUndo(x.output)) && (live || !x.pending));
  const teammateReplies = process.filter((x): x is Extract<Step, { kind: 'tool' }> => x.kind === 'tool' && x.name === 'ask_bot' && !x.pending);
  const tail = live && !showAll ? process.slice(-LIVE_TAIL) : process;
  const hidden = process.length - tail.length;

  return (
    <div className="space-y-1.5">
      {meaningful &&
        (live ? (
          <div>
            <button onClick={() => setOpen(!open)} className="group flex max-w-full items-center gap-2 rounded-full py-1 pr-2.5 pl-1.5 text-[13px] text-muted transition hover:bg-hover hover:text-fg" aria-expanded={open}>
              <RunAvatar info={runInfo} />
              <span className="min-w-0 truncate">{liveDoing(process, runInfo, final.some((x) => x.kind === 'text' && x.text.trim()), locale)}</span>
              {s.failStreak >= STUCK_STREAK && <span className="shrink-0 text-warn">{tc('turn.stuckHint')}</span>}
              <Elapsed startedAt={runInfo?.startedAt} />
              <ChevronIcon className={`size-3.5 shrink-0 transition ${open ? 'rotate-90' : ''}`} />
            </button>
            <RunProgress steps={process} info={runInfo} onInspect={() => setOpen((v) => !v)} />
            {open && (
              <div className="mt-1 space-y-1 border-l-2 border-line pl-2.5">
                {hidden > 0 && (
                  <button className="py-0.5 text-xs text-muted hover:text-fg" onClick={() => setShowAll(true)}>
                    {tc('turn.earlierSteps', { n: hidden })}
                  </button>
                )}
                {tail.map((x, i) => <StepView key={i} s={x} />)}
              </div>
            )}
          </div>
        ) : (
          <div>
            {(() => {
              const statView = formatRunStat(runStat, locale);
              return (
                <>
                  <button
                    onClick={() => setOpen(!open)}
                    title={statView ? tc('turn.usageTitle', { detail: statView.detail }) : undefined}
                    className="group flex max-w-full items-center gap-1.5 rounded-full py-1 pr-2.5 pl-1.5 text-[13px] text-muted transition hover:bg-hover hover:text-fg"
                    aria-expanded={open}
                  >
                    <ChevronIcon className={`size-3.5 shrink-0 transition ${open ? 'rotate-90' : ''}`} />
                    <span className={`shrink-0 ${runFailed ? 'text-err' : ''}`}>
                      {runFailed ? tc('turn.statusFailed') : s.steps > 0 || delegationResults.length > 0 ? tc('turn.statusDone') : tc('turn.statusThought')}
                    </span>
                    {durationMs ? <span className="shrink-0">· {duration(durationMs, locale)}</span> : null}
                  </button>
                  {open && <div className="mt-1 space-y-1 border-l-2 border-line pl-2.5">{process.map((x, i) => <StepView key={i} s={x} deliveryShown={x.kind === 'tool' && delivery?.deliverySteps.has(x.id)} />)}
                    {delegationResults.map((result, i) => <details key={result.runId ?? result.conversationId ?? i} className="pl-1 text-[13px] text-muted">
                      <summary className="cursor-pointer py-1">{result.name} · {delegationStatusLabel(result.status, locale)}</summary>
                      <div className="pl-3 text-xs"><DelegationResultBody result={result} /></div>
                    </details>)}
                    {statView && <div className="pt-1 pl-1 text-[11px] tabular-nums text-muted/80">{tc('turn.usageTitle', { detail: statView.detail })}</div>}
                  </div>}
                </>
              );
            })()}
          </div>
        ))}
      {!open && kept.filter((t) => !delivery?.deliverySteps.has(t.id)).map((t) => <ToolCard key={t.id} name={t.name} input={t.input} output={t.output} isError={t.isError} pending={t.pending} full={t.full} extrasOnly />)}
      <TeammateAnswers replies={teammateReplies} />
      {!meaningful && runInfo?.waitingForInput && <RunLine info={runInfo} />}
      {userForms?.map((form) => <UserFormCard key={form.id} form={form} onFallbackSend={onFormFallbackSend} />)}
      {secretRequests?.map((req) => <SecretRequestCard key={req.id} request={req} />)}
      {final.map((x, i) => {
        if (x.kind !== 'text' || !x.text.trim()) return null;
        const fail = /^⚠️ 任务(?:失败：([\s\S]*)|已停止)$/.exec(x.text.trim());
        if (fail) return <RunEnded key={i} error={fail[1]} />;
        return <BotBubble key={i} text={x.text} streaming={streaming && i === final.length - 1} deliveredPaths={delivery?.paths} />;
      })}
      {/* 交付物放在回复下面：先看结论，再看产出（网页/Canvas、外链与文件全部收口在唯一交付物区块） */}
      {delivery && (delivery.pages.length > 0 || delivery.links.length > 0 || delivery.primary.length > 0) && (
        <DeliveryFiles
          pages={delivery.pages}
          links={delivery.links}
          files={delivery.primary}
          additional={delivery.additional}
          unavailable={delivery.unavailable}
          local={delivery.local}
          upload={botId && upload ? (p) => upload(botId, p) : undefined}
        />
      )}
      {botId && upload && delivery && [...delivery.local]
        .filter(([path, failure]) => !!failure && !delivery.primary.some((f) => f.path === path) && !delivery.additional.some((f) => f.path === path))
        .map(([path, failure]) => <CloudUploadAction key={path} path={path} failure={failure} upload={() => upload(botId, path)} />)}
      {delivery && <ProducedFiles paths={delivery.work} collapsed={delivery.primary.length > 0 || delivery.links.length > 0 || delivery.pages.length > 0} />}
    </div>
  );
}

function InlineUploadButton({ failure, onUpload }: { failure?: string; onUpload: () => Promise<void> }) {
  const tc = useMessages(chatMessages);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(failure);
  return (
    <button
      type="button"
      title={error ? tc('turn.cloudUploadFailedTitle', { error }) : tc('turn.localOnlyTitle')}
      disabled={busy}
      className={`shrink-0 text-[11px] hover:underline disabled:opacity-50 ${error ? 'text-err' : 'text-accent'}`}
      onClick={async () => {
        setBusy(true);
        try { await onUpload(); } catch (e) { setError(e instanceof Error ? e.message : tc('turn.retryLater')); }
        finally { setBusy(false); }
      }}
    >
      {busy ? tc('turn.uploading') : error ? tc('turn.retryUpload') : tc('turn.uploadCloud')}
    </button>
  );
}

function DeliveryMediaCard({
  file,
  localState,
  onUpload,
  fillGrid,
  onImageOpen,
}: {
  file: DeliveryFile;
  localState?: { failure?: string };
  onUpload?: () => Promise<void>;
  fillGrid?: boolean;
  onImageOpen?: () => void;
}) {
  const media = kindOf(file.path);
  const name = basename(file.path);
  const src = mediaUrl(file.botId, file.path);
  const dl = mediaUrl(file.botId, file.path, true);
  const [broken, setBroken] = useState(false);
  const uploadBtn = localState && onUpload ? <InlineUploadButton failure={localState.failure} onUpload={onUpload} /> : undefined;

  if (media === 'video' && !broken) {
    return (
      <VideoCard
        src={src}
        name={name}
        downloadSrc={dl}
        summary={file.meta?.summary}
        extraActions={uploadBtn}
        maxHeightClass="max-h-80"
        onError={() => setBroken(true)}
      />
    );
  }

  if (media === 'image' && !broken) {
    return (
      <ImageCard
        src={src}
        name={name}
        downloadSrc={dl}
        summary={file.meta?.summary}
        extraActions={uploadBtn}
        showFooter
        fillGrid={fillGrid}
        imgClassName={fillGrid ? 'size-full object-cover' : 'block max-h-60 w-auto max-w-full object-contain'}
        onOpen={onImageOpen}
        onError={() => setBroken(true)}
      />
    );
  }

  if (media === 'audio' && !broken) {
    return (
      <AudioPlayer
        src={src}
        name={name}
        downloadSrc={dl}
        summary={file.meta?.summary}
        extraActions={uploadBtn}
        onError={() => setBroken(true)}
      />
    );
  }

  return (
    <div className="min-w-0 max-w-full space-y-1">
      <BotFile path={file.path} ownerId={file.botId} compact />
      {uploadBtn && <div className="flex items-center gap-2 px-1 text-xs">{uploadBtn}</div>}
    </div>
  );
}

function DeliveryCanvasPill({ page }: { page: DeliveryPage }) {
  const { openId, open } = useCanvas();
  const active = openId === page.id;
  return (
    <button
      type="button"
      onClick={() => open(page.id)}
      className={`group inline-flex max-w-full items-center gap-2 rounded-xl border px-3 py-1.5 text-xs transition ${
        active ? 'border-accent bg-accent-soft text-accent' : 'border-line/80 bg-panel text-fg hover:border-accent/45 hover:bg-hover/40'
      }`}
    >
      <svg className="size-3.5 shrink-0 text-muted group-hover:text-accent" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <rect x="3" y="3" width="18" height="18" rx="2" />
        <path d="M9 3v18" />
        <path d="M14 9h4" />
        <path d="M14 14h4" />
      </svg>
      <span className="truncate font-medium">{page.title}</span>
      <span className="shrink-0 text-[11px] text-muted">Canvas{page.version && page.version > 1 ? ` v${page.version}` : ''}</span>
    </button>
  );
}

function DeliveryFiles({
  pages,
  links,
  files,
  additional,
  unavailable,
  local,
  upload,
}: {
  pages: DeliveryPage[];
  links: DeliveryLink[];
  files: DeliveryFile[];
  additional: DeliveryFile[];
  unavailable: number;
  local?: ReadonlyMap<string, string | undefined>;
  upload?: (path: string) => Promise<void>;
}) {
  const tc = useMessages(chatMessages);
  const [batchBusy, setBatchBusy] = useState(false);
  const [lightboxIdx, setLightboxIdx] = useState<number | null>(null);
  const videos = files.filter((f) => kindOf(f.path) === 'video');
  const images = files.filter((f) => kindOf(f.path) === 'image');
  const audios = files.filter((f) => kindOf(f.path) === 'audio');
  const others = files.filter((f) => {
    const k = kindOf(f.path);
    return k !== 'video' && k !== 'image' && k !== 'audio';
  });
  const imageItems: LightboxItem[] = images.map((f) => ({
    src: mediaUrl(f.botId, f.path),
    downloadSrc: mediaUrl(f.botId, f.path, true),
    name: basename(f.path),
    kind: 'image',
  }));
  // 仅在云端同步失败时提示重试，正常本机/云端交付物对用户保持一致体验，不暴露存储位置细节
  const failedPaths = upload && local ? [...files, ...additional].map((f) => f.path).filter((p) => !!local.get(p)) : [];
  const failedStateOf = (p: string) => (local?.get(p) ? { failure: local.get(p) } : undefined);

  const staticPages = pages.filter((p) => !p.canvas);
  const canvasPages = pages.filter((p) => p.canvas);
  const totalCount = pages.length + links.length + files.length + additional.length;
  const compactItems: Array<
    | { kind: 'canvas'; key: string; page: DeliveryPage }
    | { kind: 'link'; key: string; link: DeliveryLink }
    | { kind: 'file'; key: string; file: DeliveryFile }
  > = [
    ...canvasPages.map((page) => ({ kind: 'canvas' as const, key: `canvas:${page.id}`, page })),
    ...links.map((link) => ({ kind: 'link' as const, key: `link:${link.url}`, link })),
    ...others.map((file) => ({ kind: 'file' as const, key: `file:${deliveryKey(file)}`, file })),
  ];
  const COMPACT_VISIBLE_LIMIT = 6;
  const visibleCompact = compactItems.slice(0, COMPACT_VISIBLE_LIMIT);
  const overflowCompact = compactItems.slice(COMPACT_VISIBLE_LIMIT);
  const renderCompact = (item: (typeof compactItems)[number]) =>
    item.kind === 'canvas' ? (
      <DeliveryCanvasPill key={item.key} page={item.page} />
    ) : item.kind === 'link' ? (
      <DeliveryLinkCard key={item.key} link={item.link} />
    ) : (
      <DeliveryMediaCard key={item.key} file={item.file} localState={failedStateOf(item.file.path)} onUpload={upload ? () => upload(item.file.path) : undefined} />
    );

  return (
    <section aria-label={tc('turn.deliverables')} className="mt-1.5 max-w-[min(680px,95%)] space-y-2.5 border-t border-line/50 pt-2.5 pb-1 pl-0.5">
      <div className="flex items-center justify-between gap-2">
        <div className="text-xs font-medium text-muted">{tc('turn.deliverablesCount', { n: totalCount })}</div>
        {upload && failedPaths.length > 1 && (
          <button
            type="button"
            disabled={batchBusy}
            className="text-xs text-err hover:underline disabled:opacity-50"
            onClick={async () => {
              setBatchBusy(true);
              try {
                for (const p of failedPaths) await upload(p).catch(() => {});
              } finally {
                setBatchBusy(false);
              }
            }}
          >
            {batchBusy ? tc('turn.retrying') : tc('turn.retryCloudSync', { n: failedPaths.length })}
          </button>
        )}
      </div>
      {/* 第 1 层：直接可消费的视觉/音频媒体与网页报告预览 */}
      {staticPages.length > 0 && (
        <div className="flex flex-wrap items-start gap-2">
          {staticPages.map((p) => (
            <PageCard key={p.id} id={p.id} title={p.title} version={p.version} />
          ))}
        </div>
      )}
      {videos.length > 0 && (
        <div className="flex flex-wrap items-start gap-2">
          {videos.map((f) => (
            <DeliveryMediaCard key={deliveryKey(f)} file={f} localState={failedStateOf(f.path)} onUpload={upload ? () => upload(f.path) : undefined} />
          ))}
        </div>
      )}
      {images.length > 0 && (
        <div className={images.length >= 2 ? `grid gap-2 ${images.length === 2 ? 'grid-cols-2 max-w-lg' : 'grid-cols-2 sm:grid-cols-3'}` : 'flex flex-wrap items-start gap-2'}>
          {images.map((f, idx) => (
            <DeliveryMediaCard
              key={deliveryKey(f)}
              file={f}
              fillGrid={images.length >= 2}
              localState={failedStateOf(f.path)}
              onUpload={upload ? () => upload(f.path) : undefined}
              onImageOpen={imageItems.length > 1 ? () => setLightboxIdx(idx) : undefined}
            />
          ))}
        </div>
      )}
      {audios.length > 0 && (
        <div className="flex flex-col gap-2">
          {audios.map((f) => (
            <DeliveryMediaCard key={deliveryKey(f)} file={f} localState={failedStateOf(f.path)} onUpload={upload ? () => upload(f.path) : undefined} />
          ))}
        </div>
      )}
      {/* 第 2 层：统一紧凑胶囊行（外链 + 文档/压缩包同排同高） */}
      {visibleCompact.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5">
          {visibleCompact.map(renderCompact)}
        </div>
      )}
      {(overflowCompact.length > 0 || additional.length > 0) && (
        <details>
          <summary className="w-fit cursor-pointer rounded-lg px-2 py-1 text-xs text-muted hover:bg-hover hover:text-fg">
            {tc('turn.otherDeliverables', { n: overflowCompact.length + additional.length })}
          </summary>
          <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
            {overflowCompact.map(renderCompact)}
            {additional.map((f) => (
              <DeliveryMediaCard key={deliveryKey(f)} file={f} localState={failedStateOf(f.path)} onUpload={upload ? () => upload(f.path) : undefined} />
            ))}
          </div>
        </details>
      )}
      {unavailable > 0 && <div className="text-xs text-err">{tc('turn.unavailableFiles', { n: unavailable })}</div>}
      {lightboxIdx !== null && imageItems.length > 0 && (
        <Lightbox
          src={imageItems[lightboxIdx].src}
          items={imageItems}
          initialIndex={lightboxIdx}
          onClose={() => setLightboxIdx(null)}
        />
      )}
    </section>
  );
}

/** 这一轮没做完：失败（说清原因，原始错误放详情里）或被停止 */
function RunEnded({ error }: { error?: string }) {
  const { locale } = useI18n();
  const tc = useMessages(chatMessages);
  const [open, setOpen] = useState(false);
  if (error === undefined) return <div className="pl-1 text-[13px] text-muted">{tc('turn.stopped')}</div>;
  return (
    <div className="mr-auto w-full max-w-[min(680px,85%)] rounded-2xl border border-err/30 bg-err/5 px-3.5 py-2 text-sm">
      <div className="text-err">{tc('turn.unfinished', { reason: friendlyError(error, locale) })}</div>
      <button type="button" className="mt-0.5 text-xs text-muted hover:text-fg" onClick={() => setOpen(!open)}>{open ? tc('turn.hideDetails') : tc('turn.details')}</button>
      {open && <pre className="mt-1 max-h-48 overflow-auto rounded-lg bg-code p-2 font-mono text-xs whitespace-pre-wrap text-muted">{error}</pre>}
    </div>
  );
}

const INLINE_FILE_LIMIT = 3;
const VIEWABLE_OUTPUT = /\.(?:html?|pdf|md|markdown|txt|json|jsonl|csv|tsv|ya?ml|toml|xml|log|sh|py|tsx?|jsx?|sql|docx?|xlsx?|pptx?|mp4|mov|webm|mp3|wav|png|jpe?g|gif|webp|svg|zip)$/i;

/** 工具记录里的文件包含交付物和中间文件，先展示更适合直接查看的格式。 */
function ProducedFiles({ paths, collapsed }: { paths: string[]; collapsed: boolean }) {
  const tc = useMessages(chatMessages);
  const botId = useBotId();
  const [expanded, setExpanded] = useState(false);
  const files = paths.filter((path) => !/(?:^|\/)(?:node_modules|\.git)\//.test(path));
  if (!files.length || !botId) return null;

  const viewable = files.filter((path) => VIEWABLE_OUTPUT.test(path));
  const ordered = [...viewable, ...files.filter((path) => !VIEWABLE_OUTPUT.test(path))];
  const featured = collapsed ? [] : (viewable.length ? viewable : files).slice(0, INLINE_FILE_LIMIT);
  const hidden = ordered.length - featured.length;
  const shown = expanded ? ordered : featured;
  return (
    <section aria-label={tc('turn.turnFiles')} className="max-w-[min(680px,85%)] space-y-2 pt-0.5 pl-0.5">
      {!collapsed && <div className="text-xs font-medium text-muted">{tc('turn.turnFiles')}</div>}
      {hidden > 0 && (
        <button type="button" aria-expanded={expanded} className="rounded-lg px-2 py-1 text-xs text-muted hover:bg-hover hover:text-fg" onClick={() => setExpanded(!expanded)}>
          {collapsed ? (expanded ? tc('turn.collapseTurnFiles', { n: hidden }) : tc('turn.expandTurnFiles', { n: hidden })) : expanded ? tc('turn.collapseFiles') : tc('turn.expandMoreFiles', { n: hidden })}
        </button>
      )}
      {shown.length > 0 && <div className="flex flex-wrap items-start gap-1.5">
        {shown.map((path) => {
          const name = path.split('/').pop() || path;
          if (kindOf(name) === 'markdown' || kindOf(name) === 'text') return <BotFile key={path} path={path} compact />;
          const opens = /\.html?$/i.test(name);
          return <FileChip key={path} name={name} href={mediaUrl(botId, path, !opens)} note={opens ? tc('turn.openWebpage') : undefined} />;
        })}
      </div>}
    </section>
  );
}

// ---------------- 滚动：在底部时跟随，翻上去看的时候不打扰 ----------------

/**
 * 内容更新时：如果原本就在底部，滚到最新；否则不动，返回 hasNew=true 显示「有新内容」按钮。
 * resetKey 变化（换了对话）时直接跳到底部。
 */
export function useStickToBottom(ref: RefObject<HTMLDivElement | null>, deps: unknown[], resetKey: unknown) {
  const atBottom = useRef(true);
  const [hasNew, setHasNew] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const onScroll = () => {
      atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
      if (atBottom.current) setHasNew(false);
    };
    el.addEventListener('scroll', onScroll, { passive: true });
    return () => el.removeEventListener('scroll', onScroll);
  }, [ref]);
  // 换对话：回到底部、跟随
  useLayoutEffect(() => {
    atBottom.current = true;
    setHasNew(false);
  }, [resetKey]);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (atBottom.current) el.scrollTo({ top: el.scrollHeight });
    else setHasNew(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
  const toBottom = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    atBottom.current = true;
    setHasNew(false);
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
  }, [ref]);
  return { hasNew, toBottom };
}

export function JumpToLatest({ show, onClick }: { show: boolean; onClick: () => void }) {
  const tc = useMessages(chatMessages);
  if (!show) return null;
  return (
    <div className="pointer-events-none sticky bottom-3 z-10 flex justify-center">
      <button className="pointer-events-auto btn shadow-soft" onClick={onClick}>
        <ChevronIcon className="size-3.5 rotate-90" /> {tc('turn.newContent')}
      </button>
    </div>
  );
}
