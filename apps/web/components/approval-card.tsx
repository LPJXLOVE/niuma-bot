'use client';
import { useState, type ReactNode } from 'react';
import { toolLabel, uploadUrl, type Approval, type ApprovalEvidence, type DecideOpts } from '@/lib/api';
import { getLocale, translate, useI18n, useMessages, type Locale } from '@/lib/i18n';
import { chatMessages } from '@/lib/i18n/locales/chat';
import { ChangeSetPicker } from '@/components/change-set';
import { describeCron } from './routines';

/** 审批卡片：按工具把“要做什么”写成人能一眼看懂的样子；原始参数折叠起来 */

const Code = ({ children }: { children: ReactNode }) => (
  <pre className="max-h-48 overflow-auto rounded-xl bg-panel/80 px-3 py-2 font-mono text-xs whitespace-pre-wrap">{children}</pre>
);
const Row = ({ k, children }: { k: string; children: ReactNode }) => (
  <div className="flex gap-2 text-sm">
    <span className="w-14 shrink-0 text-muted">{k}</span>
    <span className="min-w-0 flex-1 break-words">{children}</span>
  </div>
);

function hostOf(url: string) {
  try {
    return new URL(url).host;
  } catch {
    return null;
  }
}

function Url({ url }: { url: string }) {
  const host = hostOf(url);
  return (
    <div className="text-sm">
      {host && <div className="font-medium">{host}</div>}
      <div className="font-mono text-xs break-all text-muted">{url}</div>
    </div>
  );
}

/** 写文件：显示前几行 */
function FilePreview({ path, content }: { path: string; content?: string }) {
  const tc = useMessages(chatMessages);
  const lines = (content ?? '').replace(/\n$/, '').split('\n');
  return (
    <div className="space-y-1">
      <div className="font-mono text-sm break-all">{path}</div>
      {content !== undefined && (
        <>
          <Code>{lines.slice(0, 12).join('\n')}{lines.length > 12 ? '\n…' : ''}</Code>
          <div className="text-xs text-muted">{tc('approval.totalLines', { n: lines.length })}</div>
        </>
      )}
    </div>
  );
}

/** 改文件：旧内容 → 新内容 */
function Diff({ path, before, after }: { path: string; before: string; after: string }) {
  const cut = (s: string) => s.split('\n').slice(0, 10);
  return (
    <div className="space-y-1">
      <div className="font-mono text-sm break-all">{path}</div>
      <pre className="max-h-56 overflow-auto rounded-xl bg-panel/80 px-3 py-2 font-mono text-xs whitespace-pre-wrap">
        {cut(before).map((l, i) => <div key={`a${i}`} className="text-err">- {l}</div>)}
        {cut(after).map((l, i) => <div key={`b${i}`} className="text-ok">+ {l}</div>)}
      </pre>
    </div>
  );
}

/** 不认识的工具：简单字段逐行列出 */
function Fields({ input }: { input: Record<string, unknown> }) {
  const entries = Object.entries(input).slice(0, 8);
  if (!entries.length) return null;
  return (
    <div className="space-y-1">
      {entries.map(([k, v]) => (
        <Row key={k} k={k}>
          {typeof v === 'string' ? (v.length > 300 ? `${v.slice(0, 300)}…` : v) : <span className="font-mono text-xs">{JSON.stringify(v).slice(0, 300)}</span>}
        </Row>
      ))}
    </div>
  );
}

export function approvalBody(name: string, input: any, locale: Locale = getLocale()): ReactNode {
  const tc = (key: keyof typeof chatMessages & string, vars?: Record<string, string | number>) => translate(chatMessages, key, vars, locale);
  const sep = locale === 'en' ? ', ' : '、';
  const fieldLabel = (f: string) =>
    f === 'username' ? tc('approval.field.username') : f === 'password' ? tc('approval.field.password') : f === 'value' ? tc('approval.field.value') : f;
  const i = input && typeof input === 'object' ? input : {};
  switch (name) {
    case 'bash':
    case 'cloud_bash':
    case 'Bash':
      return (
        <div className="space-y-1.5">
          {i.description && <div className="text-sm">{i.description}</div>}
          <Code>{i.command}</Code>
          {i.cwd && <Row k={tc('approval.row.cwd')}>{i.cwd}</Row>}
          {i.secrets?.length > 0 && <Row k={tc('approval.row.secrets')}>{tc('approval.secretsInjected', { names: i.secrets.join(sep) })}</Row>}
        </div>
      );
    case 'request_task_permissions': {
      const kinds: Record<string, string> = {
        site_actions: tc('approval.perm.site_actions'),
        connector_write: tc('approval.perm.connector_write'),
        git_push: tc('approval.perm.git_push'),
        use_credential: tc('approval.perm.use_credential'),
      };
      return (
        <div className="space-y-1.5">
          {i.purpose && <div className="text-sm font-medium">{i.purpose}</div>}
          <ul className="space-y-1 text-sm">
            {(Array.isArray(i.permissions) ? i.permissions : []).map((p: any, n: number) => (
              <li key={n} className="rounded-lg bg-panel/70 px-2.5 py-1.5">
                <span className="text-muted">{kinds[p?.kind] ?? p?.kind}</span> <code className="text-xs">{p?.where}</code>
                {p?.detail && <div className="text-xs text-muted">{p.detail}</div>}
              </li>
            ))}
          </ul>
          <div className="text-xs text-muted">{tc('approval.permHint')}</div>
        </div>
      );
    }
    case 'browser_navigate':
    case 'WebFetch':
      return <Url url={i.url} />;
    case 'browser_click':
      return <div className="text-sm">{i.double ? tc('approval.clickRefDouble', { ref: i.ref ?? '' }) : tc('approval.clickRef', { ref: i.ref ?? '' })}</div>;
    case 'browser_click_xy':
      return <div className="text-sm">{tc('approval.clickXY', { x: i.x ?? 0, y: i.y ?? 0 })}</div>;
    case 'browser_run_confirm':
      return (
        <div className="space-y-1.5">
          <Url url={i.url ?? ''} />
          {i.frame && <Url url={i.frame} />}
          <div className="text-sm">{i.control} · {toolLabel(`browser_${i.operation}`, locale)}{i.key ? ` · ${i.key}` : ''}</div>
          {i.destination && <Url url={i.destination} />}
          {i.method && <div className="font-mono text-xs text-muted">{String(i.method).toUpperCase()}</div>}
          {i.submit && typeof i.text === 'string' && <Code>{i.text.slice(0, 1000)}{i.text.length > 1000 ? '…' : ''}</Code>}
        </div>
      );
    case 'browser_type':
      return (
        <div className="space-y-1">
          <div className="text-sm">{i.submit ? tc('approval.typeInSubmit', { ref: i.ref ?? '' }) : tc('approval.typeIn', { ref: i.ref ?? '' })}</div>
          <Code>{i.text}</Code>
        </div>
      );
    case 'browser_select':
      return <div className="text-sm">{tc('approval.selectIn', { ref: i.ref ?? '', values: (i.values ?? []).join(sep) })}</div>;
    case 'browser_upload':
      return <Row k={tc('approval.row.upload')}>{(i.paths ?? []).join(sep)}</Row>;
    case 'browser_fill_secret':
      return (
        <div className="text-sm">
          {i.submit
            ? tc('approval.fillSecretSubmit', { name: i.name ?? '', field: fieldLabel(i.field ?? ''), ref: i.ref ?? '' })
            : tc('approval.fillSecret', { name: i.name ?? '', field: fieldLabel(i.field ?? ''), ref: i.ref ?? '' })}
        </div>
      );
    case 'browser_press':
      return <div className="text-sm">{tc('approval.pressKey')}<kbd className="rounded bg-panel px-1.5 font-mono text-xs">{i.key}</kbd></div>;
    case 'write_file':
    case 'cloud_write_file':
    case 'Write':
      return <FilePreview path={i.path ?? i.file_path} content={i.content} />;
    case 'Edit':
      return <Diff path={i.file_path} before={i.old_string ?? ''} after={i.new_string ?? ''} />;
    case 'MultiEdit':
      return <Row k={tc('approval.row.edit')}>{tc('approval.multiEdit', { path: i.file_path ?? '', n: i.edits?.length ?? 0 })}</Row>;
    case 'create_bot':
      return (
        <div className="space-y-1">
          <Row k={tc('approval.row.name')}>{i.name}</Row>
          <Row k={tc('approval.row.role')}><span className="whitespace-pre-wrap">{i.role}</span></Row>
        </div>
      );
    case 'create_group':
      return (
        <div className="space-y-1">
          <Row k={tc('approval.row.groupName')}>{i.title}</Row>
          {Array.isArray(i.botIds) && <Row k={tc('approval.row.members')}>{i.botIds.join(sep)}{i.includeSelf ? tc('approval.includeSelf') : ''}</Row>}
          {i.goal && <Row k={tc('approval.row.boardGoal')}>{i.goal}</Row>}
          {i.routine && (
            <Row k={tc('approval.row.routine')}>
              {i.routine.cron ? `${describeCron(i.routine.cron)} · ` : i.routine.at ? `${i.routine.at} · ` : ''}
              {i.routine.prompt}
            </Row>
          )}
          {i.openingMessage && <Row k={tc('approval.row.opening')}><span className="whitespace-pre-wrap">{i.openingMessage}</span></Row>}
        </div>
      );
    case 'create_routine':
    case 'update_routine':
      return (
        <div className="space-y-1">
          {i.name && <Row k={tc('approval.row.name')}>{i.name}</Row>}
          {i.cron && <Row k={tc('approval.row.time')}>{describeCron(i.cron)}</Row>}
          {i.at && <Row k={tc('approval.row.time')}>{i.at}</Row>}
          {i.trigger === 'webhook' && <Row k={tc('approval.row.trigger')}>{tc('approval.triggerWebhook')}</Row>}
          {i.enabled === false && <Row k={tc('approval.row.status')}>{tc('approval.paused')}</Row>}
          {i.prompt && <Row k={tc('approval.row.prompt')}>{i.prompt}</Row>}
        </div>
      );
    case 'send_email':
      return (
        <div className="space-y-1">
          <Row k={tc('approval.row.to')}>{i.reply && !i.to ? tc('approval.replySender') : i.to}</Row>
          {i.cc && <Row k={tc('approval.row.cc')}>{i.cc}</Row>}
          <Row k={tc('approval.row.subject')}>{i.subject || (i.reply ? tc('approval.replySubject') : tc('approval.noSubject'))}</Row>
          <Code>{i.body}</Code>
        </div>
      );
    case 'delegate_task':
      return <Row k={tc('approval.row.task')}>{i.task}</Row>;
    case 'publish_page':
    case 'canvas_write':
      return <Row k={tc('approval.row.title')}>{i.title}</Row>;
    default:
      return <Fields input={i} />;
  }
}

/** 词级差异：旧规则 → 新规则，删掉的划线、新增的高亮 */
function wordDiff(before: string, after: string) {
  const a = before.split(/(\s+|[，。；、,.;])/).filter(Boolean);
  const b = after.split(/(\s+|[，。；、,.;])/).filter(Boolean);
  const dp = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const out: { t: string; k: 'same' | 'del' | 'add' }[] = [];
  let i = 0, j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { out.push({ t: a[i], k: 'same' }); i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) out.push({ t: a[i++], k: 'del' });
    else out.push({ t: b[j++], k: 'add' });
  }
  while (i < a.length) out.push({ t: a[i++], k: 'del' });
  while (j < b.length) out.push({ t: b[j++], k: 'add' });
  return out;
}

/** 分类器起草的允许规则：点「以后都允许」就存进 Bot；是在改旧规则时显示新旧差异 */
function ProposedRule({ rule, replaces }: { rule: string; replaces?: string | null }) {
  const tc = useMessages(chatMessages);
  return (
    <div className="mt-2.5 rounded-xl border border-line bg-panel/70 px-3 py-2 text-sm">
      <div className="mb-0.5 text-xs text-muted">{replaces ? tc('approval.proposedReplace') : tc('approval.proposedNew')}</div>
      {replaces ? (
        <div className="break-words">
          {wordDiff(replaces, rule).map((w, n) => (
            <span key={n} className={w.k === 'del' ? 'text-err line-through' : w.k === 'add' ? 'rounded bg-ok/15 text-ok' : ''}>{w.t}</span>
          ))}
        </div>
      ) : (
        <div className="break-words">{rule}</div>
      )}
    </div>
  );
}

/** 审批依据：Bot 动手前说的话、审批那一刻的画面 */
function Evidence({ evidence, who }: { evidence: ApprovalEvidence; who: string }) {
  const tc = useMessages(chatMessages);
  const shot = evidence.screenshot;
  return (
    <div className="mt-2.5 space-y-2">
      {evidence.intent && (
        <div className="rounded-xl bg-panel/70 px-2.5 py-2 text-xs">
          <div className="text-muted">{tc('approval.intent', { who })}</div>
          <div className="mt-0.5 line-clamp-4 break-words whitespace-pre-wrap" title={evidence.intent}>{evidence.intent}</div>
        </div>
      )}
      {shot && (
        <a href={uploadUrl(shot.id, shot.name)} target="_blank" rel="noreferrer" className="block" title={tc('approval.screenshotOpen')}>
          <div className="mb-1 text-xs text-muted">{tc('approval.screenshot')}</div>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={uploadUrl(shot.id, shot.name)} alt={tc('approval.screenshot')} className="max-h-56 w-full rounded-xl border border-border object-contain object-top bg-panel" loading="lazy" />
        </a>
      )}
    </div>
  );
}

/** routine：允许这次，并且以后这个定时任务在这个网站上的同类操作都不再问 */
export type ApprovalDecision = 'approve' | 'deny' | 'always' | 'routine';

export function ApprovalCard({ a, who, onDecide }: { a: Approval; who: string; onDecide: (d: ApprovalDecision, opts?: DecideOpts) => void }) {
  const { locale } = useI18n();
  const tc = useMessages(chatMessages);
  const [raw, setRaw] = useState(false);
  // 改动单：默认全部勾选，可以去掉个别条目；每张单子单独审，没有「始终允许」
  const isChangeSet = a.toolName === 'propose_changes';
  const allIds: string[] = isChangeSet && Array.isArray((a.input as any)?.items) ? (a.input as any).items.map((i: any) => String(i.id)) : [];
  const [selected, setSelected] = useState<Set<string>>(() => new Set(allIds));
  const noAlways = a.toolName === 'request_task_permissions' || a.toolName === 'browser_run_confirm' || a.toolName === 'request_human_takeover' || isChangeSet;
  // 拒绝并告诉 Bot 改成什么（接管只有接管 / 取消，不需要）
  const [noteOpen, setNoteOpen] = useState(false);
  const [note, setNote] = useState('');
  const canNote = a.toolName !== 'request_human_takeover';
  // 定时任务里的网页操作确认：可以「以后这个定时任务都允许」（按网站放行，写进定时任务的常驻授权）
  const routineName = a.toolName === 'browser_run_confirm' && typeof (a.input as any)?.routine === 'string' ? String((a.input as any).routine) : '';
  const siteHost = (() => { try { return new URL(String((a.input as any)?.url ?? '')).hostname; } catch { return ''; } })();
  return (
    <div className="max-w-[min(560px,90%)] rounded-[20px] rounded-bl-md border border-warn/30 bg-warn-soft p-3.5">
      <div className="font-medium">{tc('approval.wantsTo', { who, action: toolLabel(a.toolName, locale) })}</div>
      {a.reason && !isChangeSet && <div className="mt-0.5 text-xs text-warn">{a.reason}</div>}
      {a.evidence && (a.evidence.intent || a.evidence.screenshot) && <Evidence evidence={a.evidence} who={who} />}
      <div className="mt-2.5">{isChangeSet ? <ChangeSetPicker input={a.input} selected={selected} onChange={setSelected} /> : approvalBody(a.toolName, a.input, locale)}</div>
      {a.proposedRule && <ProposedRule rule={a.proposedRule} replaces={a.proposedReplaces} />}
      <button className="mt-2 text-xs text-muted hover:text-fg" onClick={() => setRaw(!raw)}>{raw ? tc('approval.hideRaw') : tc('approval.showRaw')}</button>
      {raw && <pre className="mt-1 max-h-40 overflow-auto rounded-xl bg-panel/70 p-2.5 font-mono text-xs whitespace-pre-wrap">{JSON.stringify(a.input, null, 2)}</pre>}
      <div className="mt-3 flex flex-wrap gap-2 max-md:[&>button]:min-h-11">
        {isChangeSet
          ? <button className="btn-primary disabled:opacity-50" disabled={!selected.size} title={selected.size ? undefined : tc('changeSet.noneSelected')} onClick={() => onDecide('approve', { selected: allIds.filter((id) => selected.has(id)) })}>{tc('changeSet.approveSelected', { n: selected.size })}</button>
          : <button className="btn-primary" onClick={() => onDecide('approve')}>{tc('approval.allow')}</button>}
        {routineName && siteHost && <button className="btn" title={tc('approval.allowForRoutineHint', { routine: routineName, host: siteHost })} onClick={() => onDecide('routine')}>{tc('approval.allowForRoutine')}</button>}
        {!noAlways && <button className="btn" onClick={() => onDecide('always')}>{a.proposedRule ? tc('approval.alwaysAllowRule') : tc('approval.alwaysAllow')}</button>}
        <button className="btn-danger" onClick={() => onDecide('deny')}>{tc('approval.deny')}</button>
        {canNote && !noteOpen && <button className="text-xs text-muted hover:text-fg" onClick={() => setNoteOpen(true)}>{tc('approval.denyWithNote')}</button>}
      </div>
      {canNote && noteOpen && (
        <form className="mt-2 flex gap-2" onSubmit={(e) => { e.preventDefault(); if (note.trim()) onDecide('deny', { note: note.trim() }); }}>
          <input autoFocus className="input min-w-0 flex-1 text-sm" maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} placeholder={tc('approval.notePlaceholder')} aria-label={tc('approval.denyWithNote')} />
          <button type="submit" className="btn-danger shrink-0 disabled:opacity-50" disabled={!note.trim()}>{tc('approval.denyAndSend')}</button>
        </form>
      )}
    </div>
  );
}
