'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, relTime, type Skill, type SkillFile, type SkillHistoryItem, type SkillLintWarning } from '@/lib/api';
import { useI18n, useMessages } from '@/lib/i18n';
import { botSettingsMessages } from '@/lib/i18n/locales/bot-settings';
import { Dialog } from '@/components/dialog';
import { Markdown } from '@/components/markdown';
import { XIcon } from '@/components/icons';

export type DiffLine = { type: 'same' | 'add' | 'del'; text: string };

/** 轻量 LCS 行级 Diff：对比旧文本（历史版本）与新文本（当前编辑内容） */
export function computeLineDiff(oldText: string, newText: string): DiffLine[] {
  const a = oldText.replace(/\r\n/g, '\n').split('\n');
  const b = newText.replace(/\r\n/g, '\n').split('\n');
  if (a.length * b.length > 400_000) {
    return [...a.map((text): DiffLine => ({ type: 'del', text })), ...b.map((text): DiffLine => ({ type: 'add', text }))];
  }
  const m = a.length;
  const n = b.length;
  const dp: Uint32Array[] = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      out.push({ type: 'same', text: a[i] });
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      out.push({ type: 'del', text: a[i++] });
    } else {
      out.push({ type: 'add', text: b[j++] });
    }
  }
  while (i < m) out.push({ type: 'del', text: a[i++] });
  while (j < n) out.push({ type: 'add', text: b[j++] });
  return out;
}

/** 紧凑行级 Diff 视图（折叠过长的无变化上下文，仅保留变更行前后 2 行） */
export function LineDiffView({ oldText, newText, emptyLabel }: { oldText: string; newText: string; emptyLabel: string }) {
  const rows = useMemo(() => computeLineDiff(oldText, newText), [oldText, newText]);
  const changed = useMemo(() => rows.some((r) => r.type !== 'same'), [rows]);
  const visible = useMemo(() => {
    if (!changed) return [];
    const keep = new Uint8Array(rows.length);
    for (let i = 0; i < rows.length; i++) {
      if (rows[i].type !== 'same') {
        for (let k = Math.max(0, i - 2); k <= Math.min(rows.length - 1, i + 2); k++) keep[k] = 1;
      }
    }
    const out: Array<DiffLine | { type: 'skip'; count: number }> = [];
    let skipped = 0;
    for (let i = 0; i < rows.length; i++) {
      if (keep[i]) {
        if (skipped > 0) {
          out.push({ type: 'skip', count: skipped });
          skipped = 0;
        }
        out.push(rows[i]);
      } else {
        skipped++;
      }
    }
    if (skipped > 0) out.push({ type: 'skip', count: skipped });
    return out;
  }, [rows, changed]);

  if (!changed) return <div className="rounded-lg border border-line bg-bg/50 px-3 py-2 text-xs text-muted">{emptyLabel}</div>;

  return (
    <div className="max-h-80 overflow-auto rounded-lg border border-line bg-bg font-mono text-[11px] leading-5">
      {visible.map((row, idx) => {
        if (row.type === 'skip') {
          return (
            <div key={idx} className="border-y border-line/60 bg-hover/60 px-2.5 py-0.5 text-center text-[10px] text-muted">
              ··· {row.count} ···
            </div>
          );
        }
        const cls =
          row.type === 'add'
            ? 'bg-ok/12 text-fg'
            : row.type === 'del'
              ? 'bg-err/12 text-err line-through decoration-err/40'
              : 'text-muted';
        const prefix = row.type === 'add' ? '+' : row.type === 'del' ? '-' : ' ';
        return (
          <div key={idx} className={`whitespace-pre-wrap break-all px-2.5 ${cls}`}>
            <span className="mr-1.5 inline-block w-2.5 select-none opacity-70">{prefix}</span>
            {row.text || ' '}
          </div>
        );
      })}
    </div>
  );
}

type ViewMode = 'preview' | 'edit';

export function SkillEditorWorkspace({
  edit,
  setEdit,
  saving,
  error,
  onSave,
  onSaveAndRun,
  onRun,
  onCancel,
  onRestored,
  renderFiles,
}: {
  edit: Partial<Skill>;
  setEdit: React.Dispatch<React.SetStateAction<Partial<Skill> | null>>;
  saving: boolean;
  error: string | null;
  onSave: () => Promise<Skill | null>;
  onSaveAndRun?: () => Promise<void>;
  onRun?: () => void;
  onCancel: () => void;
  onRestored: (skillId: string) => Promise<void>;
  renderFiles: (skillId: string, files: SkillFile[], onInsertPath: (path: string) => void) => React.ReactNode;
}) {
  const { locale, t } = useI18n();
  const m = useMessages(botSettingsMessages);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  const [mode, setMode] = useState<ViewMode>(edit.id ? 'preview' : 'edit');
  const [savedFlash, setSavedFlash] = useState(false);
  const [lintOpen, setLintOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [filesOpen, setFilesOpen] = useState(false);

  // 记录基线用于判断是否未保存
  const baselineRef = useRef({
    id: edit.id ?? '',
    name: edit.name ?? '',
    description: edit.description ?? '',
    content: edit.content ?? '',
  });
  const dirty =
    (edit.name ?? '') !== baselineRef.current.name ||
    (edit.description ?? '') !== baselineRef.current.description ||
    (edit.content ?? '') !== baselineRef.current.content;

  // 实时 Lint（防抖调用后端同一套 lintSkill 规则）
  const [lintWarnings, setLintWarnings] = useState<SkillLintWarning[]>(edit.lint ?? []);
  const [lintChecking, setLintChecking] = useState(false);
  useEffect(() => {
    const content = edit.content ?? '';
    if (!content.trim()) {
      setLintWarnings([]);
      setLintChecking(false);
      return;
    }
    let cancelled = false;
    setLintChecking(true);
    const timer = setTimeout(() => {
      api<{ warnings: SkillLintWarning[] }>('/api/skills/lint', { method: 'POST', body: { content } })
        .then((res) => {
          if (!cancelled) {
            const ws = res.warnings ?? [];
            setLintWarnings(ws);
            if (!ws.length) setLintOpen(false);
          }
        })
        .catch(() => {})
        .finally(() => {
          if (!cancelled) setLintChecking(false);
        });
    }, 320);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [edit.content]);

  // 历史版本弹窗数据
  const [historyItems, setHistoryItems] = useState<SkillHistoryItem[] | null>(null);
  const [historyErr, setHistoryErr] = useState<string | null>(null);
  const [expandedHistory, setExpandedHistory] = useState<number | null>(null);
  const [historyView, setHistoryView] = useState<'diff' | 'full'>('diff');
  const [restoring, setRestoring] = useState<number | null>(null);

  const loadHistory = useCallback(() => {
    if (!edit.id) {
      setHistoryItems([]);
      return;
    }
    setHistoryErr(null);
    api<SkillHistoryItem[]>(`/api/skills/${edit.id}/history`)
      .then(setHistoryItems)
      .catch((e: any) => {
        setHistoryItems([]);
        setHistoryErr(e.message);
      });
  }, [edit.id]);

  useEffect(() => {
    if (historyOpen && edit.id) loadHistory();
  }, [historyOpen, edit.id, loadHistory]);

  const canSave = !saving && !!edit.name?.trim() && !!edit.content?.trim();

  const handleSave = useCallback(async () => {
    if (!canSave) return;
    const saved = await onSave();
    if (saved) {
      baselineRef.current = {
        id: saved.id,
        name: saved.name,
        description: saved.description ?? '',
        content: saved.content,
      };
      setSavedFlash(true);
      setTimeout(() => setSavedFlash(false), 1800);
      if (historyOpen) loadHistory();
    }
  }, [canSave, onSave, historyOpen, loadHistory]);

  const requestClose = useCallback(() => {
    if (saving) return;
    if (dirty && !confirm(m('skills.editorUnsavedConfirm'))) return;
    onCancel();
  }, [saving, dirty, m, onCancel]);

  // Cmd/Ctrl+S 保存，Esc 退出（有子弹窗时优先关子弹窗）
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        void handleSave();
      } else if (e.key === 'Escape' && !historyOpen && !filesOpen) {
        e.preventDefault();
        requestClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleSave, requestClose, historyOpen, filesOpen]);

  // 防止刷新/关标签丢稿
  useEffect(() => {
    if (!dirty) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [dirty]);

  // 点击某条 Lint 警告：切换到编辑模式并选中滚动到对应句子
  const jumpToExcerpt = useCallback(
    (excerpt: string) => {
      if (mode === 'preview') setMode('edit');
      requestAnimationFrame(() => {
        const el = textareaRef.current;
        if (!el) return;
        const text = el.value;
        const needle = excerpt.slice(0, 24);
        const idx = text.indexOf(excerpt) >= 0 ? text.indexOf(excerpt) : text.indexOf(needle);
        if (idx < 0) return;
        el.focus();
        el.setSelectionRange(idx, Math.min(text.length, idx + excerpt.length));
        const beforeLines = text.slice(0, idx).split('\n').length;
        const totalLines = Math.max(1, text.split('\n').length);
        el.scrollTop = Math.max(0, ((beforeLines - 4) / totalLines) * el.scrollHeight);
      });
    },
    [mode],
  );

  // 在光标处插入附件路径引用
  const insertPath = useCallback(
    (filePath: string) => {
      const snippet = `\`${filePath}\``;
      setFilesOpen(false);
      if (mode === 'preview') setMode('edit');
      requestAnimationFrame(() => {
        const el = textareaRef.current;
        if (!el) {
          setEdit((prev) => (prev ? { ...prev, content: `${prev.content ?? ''}\n${snippet}` } : prev));
          return;
        }
        const start = el.selectionStart ?? el.value.length;
        const end = el.selectionEnd ?? el.value.length;
        const next = el.value.slice(0, start) + snippet + el.value.slice(end);
        setEdit((prev) => (prev ? { ...prev, content: next } : prev));
        requestAnimationFrame(() => {
          el.focus();
          el.setSelectionRange(start + snippet.length, start + snippet.length);
        });
      });
    },
    [mode, setEdit],
  );

  const stats = useMemo(() => {
    const c = edit.content ?? '';
    return { lines: c ? c.split('\n').length : 0, chars: c.length };
  }, [edit.content]);

  const missingText = (w: SkillLintWarning) =>
    w.missing.map((x) => m(x === 'evidence' ? 'skills.lintMissingEvidence' : 'skills.lintMissingFallback')).join(' · ');

  const showSave = mode !== 'preview' || dirty || !edit.id;
  const fileCount = edit.files?.length ?? 0;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={edit.id ? m('skills.editorEditTitle', { name: edit.name ?? '' }) : m('skills.editorNewTitle')}
      className="fixed inset-0 z-50 flex flex-col bg-fg/40 p-2 backdrop-blur-[2px] sm:p-4"
    >
      <div className="mx-auto flex h-full w-full max-w-[1280px] flex-col overflow-hidden rounded-2xl border border-line bg-panel shadow-2xl">
        {/* 顶部工具栏 */}
        <header className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-line bg-sidebar px-4 py-2.5">
          <div className="flex min-w-0 items-center gap-2.5">
            <h2 className="truncate font-mono text-sm font-semibold">
              {!edit.id
                ? m('skills.editorNewTitle')
                : mode === 'preview'
                  ? `/${edit.name ?? ''}`
                  : m('skills.editorEditTitle', { name: edit.name ?? '' })}
            </h2>
            {dirty && (
              <span className="inline-flex items-center gap-1 rounded-full bg-warn-soft px-2 py-0.5 text-[11px] font-medium text-warn">
                <span className="size-1.5 rounded-full bg-warn" />
                {m('skills.editorUnsaved')}
              </span>
            )}
            {!dirty && savedFlash && (
              <span className="rounded-full bg-ok/15 px-2 py-0.5 text-[11px] font-medium text-ok">
                ✓ {m('skills.editorSaved')}
              </span>
            )}
            {lintWarnings.length > 0 ? (
              <button
                type="button"
                onClick={() => setLintOpen((v) => !v)}
                className="rounded-full bg-warn-soft px-2 py-0.5 text-[11px] text-warn transition hover:opacity-85"
              >
                {m('skills.lintBadge', { count: lintWarnings.length })}
              </button>
            ) : (
              <span className="rounded-full bg-active px-2 py-0.5 text-[11px] text-muted">
                {lintChecking ? m('skills.editorLintChecking') : `✓ ${m('skills.editorLintOk')}`}
              </span>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {/* 预览 / 编辑 切换 */}
            <div className="flex rounded-full bg-hover p-0.5 text-xs">
              {(['preview', 'edit'] as ViewMode[]).map((k) => (
                <button
                  key={k}
                  type="button"
                  className={`rounded-full px-2.5 py-0.5 transition ${
                    mode === k ? 'bg-panel font-medium text-fg shadow-soft' : 'text-muted hover:text-fg'
                  }`}
                  onClick={() => setMode(k)}
                >
                  {k === 'preview' ? m('bot.preview') : t('edit')}
                </button>
              ))}
            </div>

            {edit.id && (
              <>
                <button
                  type="button"
                  className="btn h-8 px-2.5 text-xs"
                  onClick={() => setFilesOpen(true)}
                >
                  {m('skills.editorTabFiles')}
                  {fileCount > 0 ? ` (${fileCount})` : ''}
                </button>
                <button
                  type="button"
                  className="btn h-8 px-2.5 text-xs"
                  onClick={() => setHistoryOpen(true)}
                >
                  {m('skills.editorTabHistory')}
                </button>
              </>
            )}

            {showSave ? (
              <>
                {onSaveAndRun && (
                  <button
                    type="button"
                    className="btn h-8 px-2.5 text-xs"
                    disabled={!canSave}
                    onClick={() => void onSaveAndRun()}
                  >
                    {m('skills.editorSaveAndRun')}
                  </button>
                )}
                <button
                  type="button"
                  className="btn-primary h-8 px-3 text-xs"
                  disabled={!canSave}
                  onClick={() => void handleSave()}
                  title="⌘S / Ctrl+S"
                >
                  {saving ? t('saving') : t('save')}
                </button>
              </>
            ) : (
              onRun && (
                <button type="button" className="btn-primary h-8 px-3 text-xs" onClick={onRun}>
                  {m('skills.tryRunBtn')}
                </button>
              )
            )}

            <button
              type="button"
              className="icon-btn size-8"
              aria-label={t('close')}
              disabled={saving}
              onClick={requestClose}
            >
              <XIcon className="size-4" />
            </button>
          </div>
        </header>

        {/* 元信息条：预览态展示只读触发场景，编辑态展示输入框 */}
        {mode === 'preview' && !dirty ? (
          edit.description ? (
            <div className="shrink-0 border-b border-line bg-bg/40 px-4 py-2 text-xs text-muted">
              <span className="font-medium text-fg">{m('skills.descLabel')}：</span>
              {edit.description}
            </div>
          ) : null
        ) : (
          <div className="grid shrink-0 gap-3 border-b border-line bg-bg/40 px-4 py-2.5 sm:grid-cols-[220px_1fr]">
            <label className="block">
              <span className="label !mb-1 text-[11px]">{m('skills.nameLabel')}</span>
              <input
                className="input h-8 font-mono text-xs"
                autoFocus={!edit.id}
                placeholder={m('skills.namePlaceholder')}
                value={edit.name ?? ''}
                onChange={(e) => setEdit((prev) => (prev ? { ...prev, name: e.target.value } : prev))}
              />
            </label>
            <label className="block">
              <span className="label !mb-1 flex items-center justify-between text-[11px]">
                <span>{m('skills.descLabel')}</span>
                <span className="font-normal text-muted">{m('skills.editorDescHint')}</span>
              </span>
              <input
                className="input h-8 text-xs"
                placeholder={m('skills.descPlaceholder')}
                value={edit.description ?? ''}
                onChange={(e) => setEdit((prev) => (prev ? { ...prev, description: e.target.value } : prev))}
              />
            </label>
          </div>
        )}

        {/* 仅在点击告警胶囊时展开的轻量内联检查条 */}
        {lintOpen && lintWarnings.length > 0 && (
          <div className="shrink-0 space-y-1.5 border-b border-warn/25 bg-warn-soft/70 px-4 py-2.5 text-[11px]">
            <div className="flex items-center justify-between gap-2 text-warn">
              <span>{m('skills.lintTitle')}</span>
              <button type="button" className="text-muted hover:text-fg" onClick={() => setLintOpen(false)}>
                {t('collapse')}
              </button>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {lintWarnings.map((w, i) => (
                <button
                  key={i}
                  type="button"
                  onClick={() => jumpToExcerpt(w.excerpt)}
                  title={m('skills.editorLintJump')}
                  className="rounded-lg border border-warn/30 bg-panel px-2 py-1 text-left transition hover:border-warn"
                >
                  <span className="font-medium text-fg">「{w.excerpt}」</span>
                  <span className="ml-1 text-warn">({w.section} · {missingText(w)})</span>
                </button>
              ))}
            </div>
          </div>
        )}

        {error && (
          <div className="shrink-0 border-b border-err/20 bg-err/10 px-4 py-2 text-xs text-err">
            {error}
          </div>
        )}

        {/* 主体区域：全宽预览 / 编辑 */}
        <div className="flex min-h-0 flex-1 overflow-hidden">
          {mode === 'edit' ? (
            <div className="flex min-h-0 min-w-0 flex-1 flex-col">
              <textarea
                ref={textareaRef}
                className="h-full w-full flex-1 resize-none bg-panel p-5 font-mono text-[13px] leading-relaxed text-fg outline-none"
                value={edit.content ?? ''}
                onChange={(e) => setEdit((prev) => (prev ? { ...prev, content: e.target.value } : prev))}
                spellCheck={false}
              />
            </div>
          ) : (
            <div className="min-h-0 min-w-0 flex-1 overflow-y-auto bg-bg/30 p-6">
              <div className="mx-auto max-w-3xl">
                <Markdown text={edit.content ?? ''} />
              </div>
            </div>
          )}
        </div>

        {/* 底部状态条 */}
        <footer className="flex shrink-0 items-center justify-between border-t border-line bg-sidebar px-4 py-1.5 text-[11px] text-muted">
          <span>{m('skills.editorStats', stats)}</span>
          <span>
            {showSave ? `⌘S / Ctrl+S ${t('save')} · ` : ''}
            Esc {t('close')}
          </span>
        </footer>
      </div>

      {/* 按需打开的附件弹窗 */}
      {filesOpen && edit.id && (
        <Dialog title={m('skills.filesTitle')} className="max-w-xl" onClose={() => setFilesOpen(false)} dismissOnBackdrop>
          {renderFiles(edit.id, edit.files ?? [], insertPath)}
        </Dialog>
      )}

      {/* 按需打开的历史版本 + Diff 弹窗 */}
      {historyOpen && edit.id && (
        <Dialog title={m('skills.historyTitle', { name: edit.name ?? '' })} className="max-w-2xl" onClose={() => setHistoryOpen(false)} dismissOnBackdrop>
          <div className="space-y-2">
            {historyItems === null && <div className="text-sm text-muted">{t('loading')}</div>}
            {historyItems?.length === 0 && !historyErr && <div className="text-sm text-muted">{m('skills.historyEmpty')}</div>}
            {historyErr && <div className="rounded-lg bg-err/10 px-3 py-2 text-xs text-err">{historyErr}</div>}
            {historyItems?.map((h) => {
              const isOpen = expandedHistory === h.index;
              return (
                <div key={h.index} className="rounded-xl border border-line p-3">
                  <div className="flex items-center gap-2 text-sm">
                    <button
                      type="button"
                      className="min-w-0 flex-1 truncate text-left hover:text-accent"
                      onClick={() => setExpandedHistory(isOpen ? null : h.index)}
                    >
                      {relTime(h.at, locale)} · {h.by}
                      {h.description ? <span className="text-muted"> · {h.description}</span> : null}
                    </button>
                    <button
                      type="button"
                      className="btn h-7 px-2 text-xs"
                      disabled={restoring === h.index}
                      onClick={async () => {
                        if (!confirm(m('skills.restoreConfirm'))) return;
                        setRestoring(h.index);
                        try {
                          await api(`/api/skills/${edit.id}/history/${h.index}/restore`, { method: 'POST' });
                          baselineRef.current = {
                            id: edit.id!,
                            name: edit.name ?? '',
                            description: h.description ?? '',
                            content: h.content,
                          };
                          setEdit((prev) => (prev ? { ...prev, description: h.description, content: h.content } : prev));
                          await onRestored(edit.id!);
                          setHistoryOpen(false);
                        } catch (e: any) {
                          setHistoryErr(e.message);
                        }
                        setRestoring(null);
                      }}
                    >
                      {m('skills.restoreBtn')}
                    </button>
                  </div>
                  {isOpen && (
                    <div className="mt-2 space-y-2">
                      <div className="flex w-fit rounded-full bg-hover p-0.5 text-[11px]">
                        <button
                          type="button"
                          className={`rounded-full px-2.5 py-0.5 ${historyView === 'diff' ? 'bg-panel font-medium shadow-soft' : 'text-muted'}`}
                          onClick={() => setHistoryView('diff')}
                        >
                          {m('skills.editorDiffMode')}
                        </button>
                        <button
                          type="button"
                          className={`rounded-full px-2.5 py-0.5 ${historyView === 'full' ? 'bg-panel font-medium shadow-soft' : 'text-muted'}`}
                          onClick={() => setHistoryView('full')}
                        >
                          {m('skills.editorFullMode')}
                        </button>
                      </div>
                      {historyView === 'diff' ? (
                        <LineDiffView
                          oldText={h.content}
                          newText={edit.content ?? ''}
                          emptyLabel={m('skills.editorDiffSame')}
                        />
                      ) : (
                        <div className="input max-h-72 overflow-auto">
                          <Markdown text={h.content} />
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </Dialog>
      )}
    </div>
  );
}
