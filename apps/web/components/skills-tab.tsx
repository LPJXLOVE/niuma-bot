'use client';
import { useDeleteConfirmation } from '@/components/delete-confirmation';
import { Dialog } from '@/components/dialog';
import { UserIcon, UsersIcon } from '@/components/icons';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { API_URL, api, relTime, uploadFiles, type Skill, type SkillFile, type SkillHistoryItem, type SkillImportPreview, type SkillLintWarning, type SkillPolicy, type TeamSkill } from '@/lib/api';
import { useI18n, useMessages } from '@/lib/i18n';
import { botSettingsMessages } from '@/lib/i18n/locales/bot-settings';
import { Markdown } from '@/components/markdown';
import { LineDiffView, SkillEditorWorkspace } from '@/components/skill-editor';

const fmtSize = (n: number) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`);
const fileHref = (sid: string, path: string) => `${API_URL}/api/skills/${sid}/file?path=${encodeURIComponent(path)}`;
const Badge = ({ children, tone }: { children: React.ReactNode; tone?: 'accent' | 'warn' }) => (
  <span className={`rounded-full px-2 py-0.5 text-[11px] ${tone === 'warn' ? 'bg-warn-soft text-fg' : tone === 'accent' ? 'bg-accent-soft text-accent' : 'bg-active text-muted'}`}>{children}</span>
);

export function SkillsTab({ botId }: { botId: string }) {
  const { locale, t } = useI18n();
  const m = useMessages(botSettingsMessages);
  const confirmDelete = useDeleteConfirmation();
  const router = useRouter();
  const [list, setList] = useState<Skill[]>([]);
  const [team, setTeam] = useState<TeamSkill[]>([]);
  const [policy, setPolicy] = useState<SkillPolicy>({ memberPublish: true, canPublish: true, admin: false });
  const [edit, setEdit] = useState<Partial<Skill> | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);
  const [historyOf, setHistoryOf] = useState<Skill | null>(null);
  const [publishTarget, setPublishTarget] = useState<{ skill: Skill; scope: 'team' | 'private' } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [menuId, setMenuId] = useState<string | null>(null);

  const load = useCallback(() => api<Skill[]>(`/api/bots/${botId}/skills`).then(setList), [botId]);
  const notifyChanged = useCallback(() => {
    window.dispatchEvent(new CustomEvent('openbot:skills', { detail: { botId } }));
  }, [botId]);
  const loadTeam = useCallback(() => api<TeamSkill[]>('/api/team-skills').then(setTeam).catch(() => setTeam([])), []);
  const loadPolicy = useCallback(() => api<SkillPolicy>('/api/team-skills/policy').then(setPolicy).catch(() => {}), []);
  useEffect(() => { load(); loadTeam(); loadPolicy(); }, [load, loadTeam, loadPolicy]);

  // 点击空白处收起更多菜单
  useEffect(() => {
    if (!menuId) return;
    const onDown = () => setMenuId(null);
    window.addEventListener('click', onDown);
    return () => window.removeEventListener('click', onDown);
  }, [menuId]);

  async function run<T>(key: string, fn: () => Promise<T>, ok?: string) {
    setBusy(key); setNotice(null); setError(null);
    try { await fn(); if (ok) setNotice(ok); } catch (e: any) { setError(e.message); }
    setBusy(null);
  }

  async function save(): Promise<Skill | null> {
    if (!edit || saving) return null;
    setSaving(true);
    setError(null);
    try {
      const body = { name: edit.name, description: edit.description ?? '', content: edit.content };
      const saved = await api<Skill>(edit.id ? `/api/skills/${edit.id}` : `/api/bots/${botId}/skills`, { method: edit.id ? 'PATCH' : 'POST', body });
      // 立即用接口返回值更新本地列表与编辑器状态（保存后留在工作区继续迭代）
      setList((prev) =>
        edit.id
          ? prev.map((item) => (item.id === saved.id ? { ...item, ...saved } : item))
          : [...prev, saved].sort((a, b) => a.name.localeCompare(b.name)),
      );
      setEdit((prev) => (prev ? { ...prev, ...saved } : prev));
      await load();
      notifyChanged();
      setSaving(false);
      return saved;
    } catch (e: any) {
      setError(e.message);
      setSaving(false);
      return null;
    }
  }

  async function saveAndRun() {
    const saved = await save();
    if (!saved) return;
    setEdit(null);
    tryRun(saved);
  }

  const openPublish = (s: Skill, scope: 'team' | 'private') => {
    setError(null);
    setNotice(null);
    setPublishTarget({ skill: s, scope });
  };
  const install = (teamSkillId: string, overwrite = false) =>
    run('ins' + teamSkillId, async () => { await api(`/api/bots/${botId}/skills/install`, { method: 'POST', body: { teamSkillId, overwrite } }); await load(); notifyChanged(); }, overwrite ? m('skills.updated') : m('skills.added'));
  const tryRun = (s: Skill) => router.push(`/b/${botId}?new=1&draft=${encodeURIComponent('/' + s.name + ' ')}`);

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between gap-2">
        <p className="text-xs text-muted">{m('skills.introPrefix')}<code className="rounded bg-code px-1">{m('skills.introCode')}</code>{m('skills.introSuffix')}</p>
        <div className="flex shrink-0 gap-2">
          <button className="btn h-8 px-2.5 text-xs" onClick={() => { setImporting(true); setError(null); }}>{m('skills.importBtn')}</button>
          <button className="btn-primary h-8 px-2.5 text-xs" onClick={() => { setEdit({ content: m('skills.newTemplate') }); setError(null); }}>{m('skills.newBtn')}</button>
        </div>
      </div>
      {notice && <div className="text-xs text-ok">{notice}</div>}
      {error && !edit && !importing && <div className="text-xs text-err">{error}</div>}

      <TeamLibrary team={team} list={list} policy={policy} busy={busy} onInstall={install} onChanged={() => { loadTeam(); load(); }} onPolicy={loadPolicy} setError={setError} />

      {importing && <ImportDialog botId={botId} onDone={() => { setImporting(false); void load().then(notifyChanged); }} onCancel={() => setImporting(false)} />}
      {edit && (
        <SkillEditorWorkspace
          edit={edit}
          setEdit={setEdit}
          saving={saving}
          error={error}
          onSave={save}
          onSaveAndRun={saveAndRun}
          onRun={edit.id && edit.name ? () => { const s = edit as Skill; setEdit(null); tryRun(s); } : undefined}
          onCancel={() => { setEdit(null); setError(null); }}
          onRestored={async () => { await load(); notifyChanged(); }}
          renderFiles={(skillId, files, onInsertPath) => (
            <SkillFiles
              skillId={skillId}
              files={files}
              onInsertPath={onInsertPath}
              onChange={(f) => { setEdit((e) => (e ? { ...e, files: f } : e)); void load().then(notifyChanged); }}
            />
          )}
        />
      )}
      {historyOf && <HistoryDialog skill={historyOf} onClose={() => setHistoryOf(null)} onRestored={() => { setHistoryOf(null); void load().then(notifyChanged); }} />}
      {publishTarget && (
        <PublishSkillDialog
          skill={publishTarget.skill}
          initialScope={publishTarget.scope}
          team={team}
          policy={policy}
          onClose={() => setPublishTarget(null)}
          onPublished={async (scope) => {
            setPublishTarget(null);
            await Promise.all([load(), loadTeam()]);
            notifyChanged();
            setNotice(scope === 'private' ? m('skills.savedPrivate') : m('skills.publishedTeam'));
          }}
        />
      )}

      {list.length > 0 ? (
        <div className="card divide-y divide-line">
          {list.map((s) => {
            const newer = s.source && s.source.latestVersion > s.source.version;
            const open = menuId === s.id;
            return (
              <div key={s.id} className="space-y-1.5 p-3.5">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <button type="button" className="font-mono text-sm font-medium hover:text-accent hover:underline" onClick={() => { setEdit(s); setError(null); }}>/{s.name}</button>
                      {!!s.files?.length && <Badge>{m('skills.filesCount', { count: s.files.length })}</Badge>}
                      {s.source && <Badge tone="accent">{s.source.required ? m('skills.requiredBadge') : m('skills.libraryBadge')} v{s.source.version}</Badge>}
                      {newer && <Badge tone="warn">{m('skills.hasUpdateBadge')}</Badge>}
                      {!!s.lint?.length && <Badge tone="warn">{m('skills.lintBadge', { count: s.lint.length })}</Badge>}
                    </div>
                    {s.description && <div className="mt-0.5 text-xs text-muted">{s.description}</div>}
                    {!!s.lint?.length && <SkillLintNote warnings={s.lint} />}
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    {newer && (
                      <button className="btn h-7 px-2 text-xs" disabled={busy === 'ins' + s.source!.teamSkillId} onClick={() => confirm(m('skills.updateOverwriteConfirm')) && install(s.source!.teamSkillId, true)}>
                        {m('skills.updateBtn')}
                      </button>
                    )}
                    <button className="btn h-7 px-2 text-xs" onClick={() => tryRun(s)}>{m('skills.tryRunBtn')}</button>
                    <button className="btn h-7 px-2 text-xs" onClick={() => { setEdit(s); setError(null); }}>{m('skills.viewBtn')}</button>
                    <div className="relative" onClick={(e) => e.stopPropagation()}>
                      <button
                        type="button"
                        aria-label={m('skills.moreActionsAria')}
                        aria-expanded={open}
                        className="icon-btn size-7 text-sm leading-none"
                        onClick={() => setMenuId(open ? null : s.id)}
                      >
                        ⋯
                      </button>
                      {open && (
                        <div className="absolute right-0 z-20 mt-1 w-36 rounded-xl border border-line bg-panel p-1 text-xs shadow-lg">
                          <button
                            type="button"
                            className="block w-full rounded-lg px-2.5 py-1.5 text-left hover:bg-hover disabled:opacity-50"
                            disabled={busy === 'pub' + s.id + 'private'}
                            onClick={() => { setMenuId(null); openPublish(s, 'private'); }}
                          >
                            {m('skills.saveToPrivate')}
                          </button>
                          {policy.canPublish ? (
                            <button
                              type="button"
                              className="block w-full rounded-lg px-2.5 py-1.5 text-left hover:bg-hover disabled:opacity-50"
                              disabled={busy === 'pub' + s.id + 'team'}
                              onClick={() => { setMenuId(null); openPublish(s, 'team'); }}
                            >
                              {m('skills.publishToTeam')}
                            </button>
                          ) : (
                            <div className="px-2.5 py-1.5 text-[11px] text-muted">{m('skills.adminOnlyPublish')}</div>
                          )}
                          <button
                            type="button"
                            className="block w-full rounded-lg px-2.5 py-1.5 text-left hover:bg-hover"
                            onClick={() => { setMenuId(null); setHistoryOf(s); }}
                          >
                            {m('skills.historyBtn')}
                          </button>
                          <div className="my-1 border-t border-line" />
                          {s.source?.required ? (
                            <div className="px-2.5 py-1.5 text-[11px] text-muted">{m('skills.requiredNoDelete')}</div>
                          ) : (
                            <button
                              type="button"
                              className="block w-full rounded-lg px-2.5 py-1.5 text-left text-err hover:bg-err/10"
                              onClick={async () => {
                                setMenuId(null);
                                if (await confirmDelete({ title: m('skills.deleteSkillTitle', { name: s.name }) })) {
                                  try { await api(`/api/skills/${s.id}`, { method: 'DELETE' }); load(); } catch (e: any) { setError(e.message); }
                                }
                              }}
                            >
                              {t('delete')}
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                </div>
                <div className="text-[11px] text-muted">
                  {s.usage && s.usage.count > 0
                    ? m('skills.usageUsed', { count: s.usage.count, last: s.usage.lastUsedAt ? m('skills.usageLast', { time: relTime(s.usage.lastUsedAt, locale) }) : '' })
                    : m('skills.usageNever')}
                </div>
              </div>
            );
          })}
        </div>
      ) : (
        <div className="card p-5 text-center text-sm text-muted">{m('skills.empty')}</div>
      )}
    </div>
  );
}

function TeamLibrary({ team, list, policy, busy, onInstall, onChanged, onPolicy, setError }: { team: TeamSkill[]; list: Skill[]; policy: SkillPolicy; busy: string | null; onInstall: (id: string, overwrite?: boolean) => void; onChanged: () => void; onPolicy: () => void; setError: (e: string | null) => void }) {
  const { t } = useI18n();
  const m = useMessages(botSettingsMessages);
  const confirmDelete = useDeleteConfirmation();
  const [open, setOpen] = useState(false);
  const guard = async (fn: () => Promise<unknown>) => { try { setError(null); await fn(); } catch (e: any) { setError(e.message); } };
  return (
    <div className="card p-3">
      <button className="flex w-full items-center justify-between text-left text-xs font-medium" onClick={() => setOpen(!open)}>
        <span>{m('skills.libraryTitle')} <span className="font-normal text-muted">({team.length})</span></span>
        <span className="text-muted">{open ? t('collapse') : t('expand')}</span>
      </button>
      {open && (
        <div className="mt-3 space-y-2 border-t border-line pt-3">
          {policy.admin && (
            <label className="flex items-center gap-2 text-xs text-muted">
              <input type="checkbox" checked={policy.memberPublish} onChange={(e) => guard(async () => { await api('/api/team-skills/policy', { method: 'PUT', body: { memberPublish: e.target.checked } }); onPolicy(); })} />
              {m('skills.allowMemberPublish')}
            </label>
          )}
          {team.length === 0 && <div className="text-xs text-muted">{m('skills.libraryEmpty')}</div>}
          {team.map((item) => {
            const mine = list.find((s) => s.source?.teamSkillId === item.id);
            const outdated = mine?.source && mine.source.version < item.version;
            const priv = item.scope === 'private';
            return (
              <div key={item.id} className="space-y-1.5 rounded-xl border border-line p-2.5">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="font-mono text-xs font-medium">/{item.name}</span>
                      <Badge>v{item.version}</Badge>
                      {priv && <Badge>{m('skills.scopePrivate')}</Badge>}
                      {item.required && <Badge tone="accent">{m('skills.requiredShort')}</Badge>}
                      {item.files.length > 0 && <Badge>{m('skills.filesShort', { count: item.files.length })}</Badge>}
                    </div>
                    {item.description && <div className="mt-0.5 text-xs text-muted">{item.description}</div>}
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    {!mine && <button className="btn h-7 px-2 text-xs" disabled={busy === 'ins' + item.id} onClick={() => onInstall(item.id)}>{t('add')}</button>}
                    {mine && outdated && <button className="btn h-7 px-2 text-xs" disabled={busy === 'ins' + item.id} onClick={() => confirm(m('skills.updateOverwriteConfirm')) && onInstall(item.id, true)}>{m('skills.updateVersion', { version: item.version })}</button>}
                    {mine && !outdated && <span className="px-1.5 text-[11px] text-muted">{m('skills.added')}</span>}
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-muted">
                  <span>{priv ? m('skills.privateOnly') : m('skills.publishedBy', { name: item.publishedBy.botName })}</span>
                  <span className="ml-auto flex items-center gap-2.5">
                    {policy.admin && !priv && !item.required && (
                      <button
                        className="hover:text-fg"
                        title={m('skills.syncTitle')}
                        onClick={() => {
                          if (!confirm(m('skills.syncConfirm', { name: item.name, version: item.version }))) return;
                          guard(async () => {
                            const r = await api<{ updated: number; version: number }>(`/api/team-skills/${item.id}/sync`, { method: 'POST' });
                            onChanged();
                            alert(m('skills.syncAlert', { version: r.version, updated: r.updated }));
                          });
                        }}
                      >
                        {m('skills.syncBtn')}
                      </button>
                    )}
                    {policy.admin && !priv && (
                      <button className="hover:text-fg" onClick={() => {
                        if (!confirm(item.required ? m('skills.unsetRequiredConfirm', { name: item.name }) : m('skills.setRequiredConfirm', { name: item.name }))) return;
                        guard(async () => { await api(`/api/team-skills/${item.id}/required`, { method: 'PUT', body: { required: !item.required } }); onChanged(); });
                      }}>{item.required ? m('skills.unsetRequiredBtn') : m('skills.setRequiredBtn')}</button>
                    )}
                    <button className="hover:text-err" onClick={async () => {
                      if (!await confirmDelete({ title: m('skills.deleteLibraryTitle', { scope: priv ? m('skills.scopePrivate') : m('skills.scopeTeam'), name: item.name }), description: m('skills.deleteLibraryDesc') })) return;
                      guard(async () => { await api(`/api/team-skills/${item.id}`, { method: 'DELETE' }); onChanged(); });
                    }}>{t('delete')}</button>
                  </span>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

/** 要求确认、却没写怎么算确认的地方：列出来，提示补上判定标准和兜底 */
function SkillLintNote({ warnings }: { warnings: SkillLintWarning[] }) {
  const m = useMessages(botSettingsMessages);
  const missing = (w: SkillLintWarning) => w.missing.map((x) => m(x === 'evidence' ? 'skills.lintMissingEvidence' : 'skills.lintMissingFallback')).join(' · ');
  return (
    <div className="mt-1.5 rounded-lg bg-warn-soft px-2.5 py-2 text-[11px] leading-relaxed text-warn">
      <div>{m('skills.lintTitle')}</div>
      <ul className="mt-1 list-disc space-y-0.5 pl-4">
        {warnings.slice(0, 5).map((w, i) => (
          <li key={i}>
            <span className="text-fg">「{w.excerpt}」</span>（{w.section}）：{missing(w)}
          </li>
        ))}
      </ul>
      <div className="mt-1">{m('skills.lintHint')}</div>
    </div>
  );
}

function SkillFiles({ skillId, files, onChange, onInsertPath }: { skillId: string; files: SkillFile[]; onChange: (f: SkillFile[]) => void; onInsertPath?: (path: string) => void }) {
  const { t } = useI18n();
  const m = useMessages(botSettingsMessages);
  const confirmDelete = useDeleteConfirmation();
  const input = useRef<HTMLInputElement>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const reload = () => api<SkillFile[]>(`/api/skills/${skillId}/files`).then(onChange);
  useEffect(() => { api<SkillFile[]>(`/api/skills/${skillId}/files`).then(onChange).catch(() => {}); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [skillId]);
  async function upload(fs: FileList | null) {
    if (!fs?.length) return;
    setBusy(true); setErr(null);
    try {
      const ups = await uploadFiles([...fs]);
      for (const u of ups) await api(`/api/skills/${skillId}/files`, { method: 'POST', body: { uploadId: u.id, path: u.name } });
      await reload();
    } catch (e: any) { setErr(e.message); }
    setBusy(false);
    if (input.current) input.current.value = '';
  }
  return (
    <div className="space-y-2 rounded-xl border border-line p-3">
      <div className="flex items-center justify-between">
        <span className="label !mb-0">{m('skills.filesTitle')}</span>
        <button type="button" className="btn h-7 px-2 text-xs" disabled={busy} onClick={() => input.current?.click()}>{busy ? m('skills.uploading') : m('skills.uploadFileBtn')}</button>
        <input ref={input} type="file" multiple hidden onChange={(e) => upload(e.target.files)} />
      </div>
      <p className="text-xs text-muted">{m('skills.filesDesc')}</p>
      {files.length === 0 && <div className="text-xs text-muted">{m('skills.filesEmpty')}</div>}
      {files.map((f) => (
        <div key={f.path} className="flex items-center gap-2 text-sm">
          <a className="min-w-0 flex-1 truncate font-mono text-xs text-accent hover:underline" href={fileHref(skillId, f.path)} target="_blank" rel="noreferrer">{f.path}</a>
          <span className="text-xs text-muted">{fmtSize(f.size)}</span>
          {onInsertPath && (
            <button type="button" className="text-xs text-accent hover:underline" onClick={() => onInsertPath(f.path)}>
              {m('skills.editorInsertPath')}
            </button>
          )}
          <button type="button" className="text-xs text-muted hover:text-err" onClick={async () => {
            if (!await confirmDelete({ title: m('skills.deleteFileTitle', { path: f.path }) })) return;
            try { await api(`/api/skills/${skillId}/files?path=${encodeURIComponent(f.path)}`, { method: 'DELETE' }); await reload(); } catch (e: any) { setErr(e.message); }
          }}>{t('delete')}</button>
        </div>
      ))}
      {err && <div className="text-xs text-err">{err}</div>}
    </div>
  );
}

type Src = 'github' | 'zip' | 'text';
function ImportDialog({ botId, onDone, onCancel }: { botId: string; onDone: () => void; onCancel: () => void }) {
  const { t } = useI18n();
  const m = useMessages(botSettingsMessages);
  const [type, setType] = useState<Src>('github');
  const [url, setUrl] = useState('');
  const [zip, setZip] = useState<File | null>(null);
  const [text, setText] = useState('');
  const [pv, setPv] = useState<SkillImportPreview | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false);
  const [showContent, setShowContent] = useState(false);

  const ready = type === 'github' ? !!url.trim() : type === 'zip' ? !!zip : !!text.trim();

  async function preview() {
    setBusy(true); setError(null); setConflict(false);
    try {
      let source: any;
      if (type === 'github') source = { type: 'github', url: url.trim() };
      else if (type === 'zip') { const [u] = await uploadFiles([zip!]); source = { type: 'zip', uploadId: u.id }; }
      else source = { type: 'text', content: text };
      setPv(await api<SkillImportPreview>(`/api/bots/${botId}/skills/import-preview`, { method: 'POST', body: { source } }));
    } catch (e: any) { setError(e.message); }
    setBusy(false);
  }
  async function doImport(overwrite = false) {
    if (!pv) return;
    setBusy(true); setError(null);
    try {
      const res = await fetch(`${API_URL}/api/bots/${botId}/skills/import`, {
        method: 'POST', credentials: 'include', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: pv.token, name: pv.name, description: pv.description, overwrite }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(json?.error ?? `HTTP ${res.status}`);
        if (res.status === 409) setConflict(true);
      } else onDone();
    } catch (e: any) { setError(e.message); }
    setBusy(false);
  }

  return (
    <Dialog
      title={m('skills.importTitle')}
      description={m('skills.importDesc')}
      className="max-w-xl"
      onClose={onCancel}
      busy={busy}
      footer={
        !pv ? (
          <>
            <button type="button" className="btn" disabled={busy} onClick={onCancel}>{t('cancel')}</button>
            <button type="button" className="btn-primary" disabled={!ready || busy} onClick={preview}>{busy ? m('skills.parsing') : m('skills.nextStep')}</button>
          </>
        ) : (
          <>
            <button type="button" className="btn" disabled={busy} onClick={() => { setPv(null); setError(null); setConflict(false); }}>{t('back')}</button>
            {conflict
              ? <button type="button" className="btn-primary" disabled={busy} onClick={() => confirm(m('skills.overwriteConfirm', { name: pv.name })) && doImport(true)}>{m('skills.overwriteBtn')}</button>
              : <button type="button" className="btn-primary" disabled={busy || !pv.name} onClick={() => doImport(false)}>{busy ? m('skills.importing') : m('skills.confirmImport')}</button>}
          </>
        )
      }
    >
      <div className="space-y-3">
        {!pv ? (
          <>
            <div className="flex w-fit rounded-full bg-hover p-0.5 text-xs">
              {(['github', 'zip', 'text'] as Src[]).map((k) => (
                <button key={k} type="button" className={`rounded-full px-3 py-1 transition ${type === k ? 'bg-panel font-medium shadow-soft' : 'text-muted hover:text-fg'}`} onClick={() => setType(k)}>{m(`skills.src.${k}`)}</button>
              ))}
            </div>
            {type === 'github' && <input className="input" data-dialog-focus placeholder={m('skills.githubPlaceholder')} value={url} onChange={(e) => setUrl(e.target.value)} />}
            {type === 'zip' && <input type="file" accept=".zip" className="text-sm" onChange={(e) => setZip(e.target.files?.[0] ?? null)} />}
            {type === 'text' && <textarea className="input font-mono text-xs" rows={10} placeholder={m('skills.textPlaceholder')} value={text} onChange={(e) => setText(e.target.value)} />}
            {error && <div className="rounded-lg bg-err/10 px-3 py-2 text-xs text-err">{error}</div>}
          </>
        ) : (
          <>
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="block"><span className="label">{m('skills.nameLabel')}</span><input className="input font-mono" value={pv.name} onChange={(e) => setPv({ ...pv, name: e.target.value })} /></label>
              <label className="block"><span className="label">{m('skills.descLabel')}</span><input className="input" value={pv.description} onChange={(e) => setPv({ ...pv, description: e.target.value })} /></label>
            </div>
            <div>
              <button type="button" className="text-xs text-accent hover:underline" onClick={() => setShowContent(!showContent)}>{showContent ? m('skills.hideContent') : m('skills.showContent')}</button>
              {showContent && <div className="input mt-1 max-h-72 overflow-auto"><Markdown text={pv.content} /></div>}
            </div>
            {pv.files.length > 0 && (
              <div className="text-xs text-muted">
                {m('skills.importFilesHeader', { count: pv.files.length })}
                {pv.files.map((f) => <div key={f.path} className="font-mono">{f.path} · {fmtSize(f.size)}</div>)}
              </div>
            )}
            {pv.warnings.length > 0 && <div className="space-y-0.5 rounded-lg bg-warn-soft p-2.5 text-xs">{pv.warnings.map((w, i) => <div key={i}>{w}</div>)}</div>}
            {error && <div className="rounded-lg bg-err/10 px-3 py-2 text-xs text-err">{error}</div>}
          </>
        )}
      </div>
    </Dialog>
  );
}

function HistoryDialog({ skill, onClose, onRestored }: { skill: Skill; onClose: () => void; onRestored: () => void }) {
  const { locale, t } = useI18n();
  const m = useMessages(botSettingsMessages);
  const [items, setItems] = useState<SkillHistoryItem[] | null>(null);
  const [open, setOpen] = useState<number | null>(null);
  const [view, setView] = useState<'diff' | 'full'>('diff');
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { api<SkillHistoryItem[]>(`/api/skills/${skill.id}/history`).then(setItems).catch((e) => { setItems([]); setError(e.message); }); }, [skill.id]);
  return (
    <Dialog title={m('skills.historyTitle', { name: skill.name })} className="max-w-2xl" onClose={onClose} dismissOnBackdrop>
      <div className="space-y-2">
        {items === null && <div className="text-sm text-muted">{t('loading')}</div>}
        {items?.length === 0 && !error && <div className="text-sm text-muted">{m('skills.historyEmpty')}</div>}
        {error && <div className="rounded-lg bg-err/10 px-3 py-2 text-xs text-err">{error}</div>}
        {items?.map((h) => (
          <div key={h.index} className="rounded-xl border border-line p-3">
            <div className="flex items-center gap-2 text-sm">
              <button type="button" className="min-w-0 flex-1 truncate text-left" onClick={() => setOpen(open === h.index ? null : h.index)}>
                {relTime(h.at, locale)} · {h.by}{h.description ? <span className="text-muted"> · {h.description}</span> : null}
              </button>
              <button type="button" className="btn h-7 px-2 text-xs" onClick={async () => {
                if (!confirm(m('skills.restoreConfirm'))) return;
                try { await api(`/api/skills/${skill.id}/history/${h.index}/restore`, { method: 'POST' }); onRestored(); } catch (e: any) { setError(e.message); }
              }}>{m('skills.restoreBtn')}</button>
            </div>
            {open === h.index && (
              <div className="mt-2 space-y-2">
                <div className="flex w-fit rounded-full bg-hover p-0.5 text-[11px]">
                  <button type="button" className={`rounded-full px-2.5 py-0.5 ${view === 'diff' ? 'bg-panel font-medium shadow-soft' : 'text-muted'}`} onClick={() => setView('diff')}>{m('skills.editorDiffMode')}</button>
                  <button type="button" className={`rounded-full px-2.5 py-0.5 ${view === 'full' ? 'bg-panel font-medium shadow-soft' : 'text-muted'}`} onClick={() => setView('full')}>{m('skills.editorFullMode')}</button>
                </div>
                {view === 'diff'
                  ? <LineDiffView oldText={h.content} newText={skill.content} emptyLabel={m('skills.editorDiffSame')} />
                  : <div className="input max-h-72 overflow-auto"><Markdown text={h.content} /></div>}
              </div>
            )}
          </div>
        ))}
      </div>
    </Dialog>
  );
}

function PublishSkillDialog({
  skill,
  initialScope,
  team,
  policy,
  onClose,
  onPublished,
}: {
  skill: Skill;
  initialScope: 'team' | 'private';
  team: TeamSkill[];
  policy: SkillPolicy;
  onClose: () => void;
  onPublished: (scope: 'team' | 'private') => Promise<void>;
}) {
  const { t } = useI18n();
  const m = useMessages(botSettingsMessages);
  const [scope, setScope] = useState<'team' | 'private'>(initialScope === 'team' && !policy.canPublish ? 'private' : initialScope);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const existing = team.find((item) => item.name === skill.name && (item.scope === 'private') === (scope === 'private'));
  const currentVersion = existing?.version ?? (scope === 'team' ? skill.source?.latestVersion : undefined);
  const isUpdate = typeof currentVersion === 'number' && currentVersion > 0;
  const nextVersion = isUpdate ? currentVersion + 1 : 1;
  const isRequiredUpdate = scope === 'team' && (!!existing?.required || !!skill.source?.required);
  const scopeLabel = scope === 'private' ? m('skills.scopePrivate') : m('skills.scopeTeam');

  const title = scope === 'team'
    ? (isUpdate ? m('skills.publishDialogTitleTeamUpdate') : m('skills.publishDialogTitleTeam'))
    : (isUpdate ? m('skills.publishDialogTitlePrivateUpdate') : m('skills.publishDialogTitlePrivate'));
  const description = scope === 'team' ? m('skills.publishDialogDescTeam') : m('skills.publishDialogDescPrivate');
  const confirmLabel = submitting
    ? (scope === 'team' ? m('skills.publishing') : m('skills.savingToPrivate'))
    : scope === 'team'
      ? (isUpdate ? m('skills.publishConfirmTeamUpdate', { version: nextVersion }) : m('skills.publishConfirmTeam'))
      : (isUpdate ? m('skills.publishConfirmPrivateUpdate', { version: nextVersion }) : m('skills.publishConfirmPrivate'));

  async function submit() {
    if (submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      await api('/api/team-skills', { method: 'POST', body: { skillId: skill.id, scope } });
      await onPublished(scope);
    } catch (e: any) {
      setError(e?.message ?? String(e));
      setSubmitting(false);
    }
  }

  return (
    <Dialog
      title={title}
      description={description}
      icon={
        <span className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-accent-soft text-accent">
          {scope === 'team' ? <UsersIcon className="size-4" /> : <UserIcon className="size-4" />}
        </span>
      }
      className="max-w-md"
      busy={submitting}
      dismissOnBackdrop
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" disabled={submitting} onClick={onClose}>
            {t('cancel')}
          </button>
          <button type="button" className="btn-primary" data-dialog-focus disabled={submitting} onClick={submit}>
            {confirmLabel}
          </button>
        </>
      }
    >
      <div className="space-y-3.5">
        {/* 技能摘要卡片 */}
        <div className="rounded-xl border border-line bg-sidebar p-3">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="font-mono text-sm font-medium text-fg">/{skill.name}</span>
            <Badge tone="accent">{isUpdate ? `v${currentVersion} → v${nextVersion}` : 'v1'}</Badge>
            {isRequiredUpdate && <Badge tone="warn">{m('skills.requiredBadge')}</Badge>}
            {!!skill.files?.length && <Badge>{m('skills.filesCount', { count: skill.files.length })}</Badge>}
          </div>
          <p className={`mt-1.5 line-clamp-3 text-xs leading-relaxed ${skill.description ? 'text-muted' : 'italic text-muted/70'}`}>
            {skill.description || m('skills.publishNoDesc')}
          </p>
        </div>

        {/* 发布目标切换 */}
        <div className="space-y-1.5">
          <div className="text-xs font-medium text-muted">{m('skills.publishTargetLabel')}</div>
          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              disabled={!policy.canPublish || submitting}
              onClick={() => { setScope('team'); setError(null); }}
              className={`flex items-start gap-2 rounded-xl border p-2.5 text-left transition-colors ${
                scope === 'team'
                  ? 'border-accent bg-accent-soft/50'
                  : 'border-line bg-panel hover:bg-hover'
              } disabled:cursor-not-allowed disabled:opacity-50`}
            >
              <UsersIcon className={`mt-0.5 size-4 shrink-0 ${scope === 'team' ? 'text-accent' : 'text-muted'}`} />
              <div className="min-w-0">
                <div className="text-xs font-medium text-fg">{m('skills.scopeTeam')}</div>
                <div className="mt-0.5 text-[11px] leading-snug text-muted">
                  {policy.canPublish ? m('skills.publishTargetTeamSub') : m('skills.adminOnlyPublish')}
                </div>
              </div>
            </button>
            <button
              type="button"
              disabled={submitting}
              onClick={() => { setScope('private'); setError(null); }}
              className={`flex items-start gap-2 rounded-xl border p-2.5 text-left transition-colors ${
                scope === 'private'
                  ? 'border-accent bg-accent-soft/50'
                  : 'border-line bg-panel hover:bg-hover'
              } disabled:cursor-not-allowed disabled:opacity-50`}
            >
              <UserIcon className={`mt-0.5 size-4 shrink-0 ${scope === 'private' ? 'text-accent' : 'text-muted'}`} />
              <div className="min-w-0">
                <div className="text-xs font-medium text-fg">{m('skills.scopePrivate')}</div>
                <div className="mt-0.5 text-[11px] leading-snug text-muted">{m('skills.publishTargetPrivateSub')}</div>
              </div>
            </button>
          </div>
        </div>

        {/* 版本变更说明 */}
        <div className={`rounded-xl px-3 py-2 text-xs leading-relaxed ${isRequiredUpdate ? 'bg-warn-soft text-fg' : 'bg-hover/70 text-muted'}`}>
          {isRequiredUpdate
            ? m('skills.publishRequiredUpdateNote', { current: currentVersion!, next: nextVersion })
            : isUpdate
              ? m('skills.publishUpdateNote', { scope: scopeLabel, current: currentVersion!, next: nextVersion })
              : m('skills.publishNewVersionNote', { scope: scopeLabel })}
        </div>

        {/* 质量提示（如有 lint 警告） */}
        {!!skill.lint?.length && (
          <div className="rounded-xl bg-warn-soft px-3 py-2 text-xs leading-relaxed text-warn">
            {m('skills.publishLintWarn', { count: skill.lint.length })}
          </div>
        )}

        {error && <div className="rounded-lg bg-err/10 px-3 py-2 text-xs text-err">{error}</div>}
      </div>
    </Dialog>
  );
}
