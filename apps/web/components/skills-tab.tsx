'use client';
import { useDeleteConfirmation } from '@/components/delete-confirmation';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { API_URL, api, relTime, uploadFiles, type Skill, type SkillFile, type SkillHistoryItem, type SkillImportPreview, type SkillPolicy, type TeamSkill } from '@/lib/api';
import { Markdown } from '@/components/markdown';

const fmtSize = (n: number) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`);
const fileHref = (sid: string, path: string) => `${API_URL}/api/skills/${sid}/file?path=${encodeURIComponent(path)}`;
const Badge = ({ children, tone }: { children: React.ReactNode; tone?: 'accent' | 'warn' }) => (
  <span className={`rounded-full px-2 py-0.5 text-[11px] ${tone === 'warn' ? 'bg-warn-soft text-fg' : tone === 'accent' ? 'bg-accent-soft text-accent' : 'bg-active text-muted'}`}>{children}</span>
);

export function SkillsTab({ botId }: { botId: string }) {
  const confirmDelete = useDeleteConfirmation();
  const router = useRouter();
  const [list, setList] = useState<Skill[]>([]);
  const [team, setTeam] = useState<TeamSkill[]>([]);
  const [policy, setPolicy] = useState<SkillPolicy>({ memberPublish: true, canPublish: true, admin: false });
  const [edit, setEdit] = useState<Partial<Skill> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);
  const [historyOf, setHistoryOf] = useState<Skill | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(() => api<Skill[]>(`/api/bots/${botId}/skills`).then(setList), [botId]);
  const loadTeam = useCallback(() => api<TeamSkill[]>('/api/team-skills').then(setTeam).catch(() => setTeam([])), []);
  const loadPolicy = useCallback(() => api<SkillPolicy>('/api/team-skills/policy').then(setPolicy).catch(() => {}), []);
  useEffect(() => { load(); loadTeam(); loadPolicy(); }, [load, loadTeam, loadPolicy]);

  async function run<T>(key: string, fn: () => Promise<T>, ok?: string) {
    setBusy(key); setNotice(null); setError(null);
    try { await fn(); if (ok) setNotice(ok); } catch (e: any) { setError(e.message); }
    setBusy(null);
  }

  async function save() {
    if (!edit) return;
    setError(null);
    try {
      const body = { name: edit.name, description: edit.description ?? '', content: edit.content };
      await api(edit.id ? `/api/skills/${edit.id}` : `/api/bots/${botId}/skills`, { method: edit.id ? 'PATCH' : 'POST', body });
      setEdit(null);
      load();
    } catch (e: any) { setError(e.message); }
  }

  const publish = (s: Skill, scope: 'team' | 'private') => {
    // 库里已经有同名的（自己发布过的，或从库里装的）：再发布就是更新库里的版本
    const published = team.some((t) => t.name === s.name && (t.scope === 'private') === (scope === 'private')) || (scope === 'team' && !!s.source);
    const where = scope === 'private' ? '我的库（只有你自己能看到和使用）' : '团队技能库（队友的 Bot 都可以添加）';
    if (!confirm(published ? `「${s.name}」已在${scope === 'private' ? '我的库' : '团队技能库'}里，发布会更新库里的版本。继续吗？` : `把「${s.name}」存到${where}？`)) return;
    run('pub' + s.id + scope, async () => { await api('/api/team-skills', { method: 'POST', body: { skillId: s.id, scope } }); await Promise.all([load(), loadTeam()]); }, scope === 'private' ? '已存到我的库' : '已发布到团队');
  };
  const install = (teamSkillId: string, overwrite = false) =>
    run('ins' + teamSkillId, async () => { await api(`/api/bots/${botId}/skills/install`, { method: 'POST', body: { teamSkillId, overwrite } }); await load(); }, overwrite ? '已更新' : '已添加');
  const tryRun = (s: Skill) => router.push(`/b/${botId}?new=1&draft=${encodeURIComponent('/' + s.name + ' ')}`);

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between gap-2">
        <p className="text-sm text-muted">可复用的操作说明，对话里输入 <code className="rounded bg-code px-1">/技能名</code> 调用。</p>
        <div className="flex shrink-0 gap-2">
          <button className="btn" onClick={() => { setImporting(!importing); setEdit(null); }}>导入</button>
          <button className="btn-primary" onClick={() => { setEdit({ content: '## 输入\n\n## 步骤\n1. \n\n## 产出\n\n## 需要用户确认的操作\n' }); setImporting(false); setError(null); }}>＋ 新技能</button>
        </div>
      </div>
      {notice && <div className="text-sm text-ok">{notice}</div>}
      {error && !edit && !importing && <div className="text-sm text-err">{error}</div>}

      <TeamLibrary team={team} list={list} policy={policy} busy={busy} onInstall={install} onChanged={() => { loadTeam(); load(); }} onPolicy={loadPolicy} setError={setError} />

      {importing && <ImportPanel botId={botId} onDone={() => { setImporting(false); load(); }} onCancel={() => setImporting(false)} />}
      {edit && <Editor edit={edit} setEdit={setEdit} error={error} onSave={save} onCancel={() => setEdit(null)} onFiles={(files) => { setEdit((e) => (e ? { ...e, files } : e)); load(); }} />}
      {historyOf && <History skill={historyOf} onClose={() => setHistoryOf(null)} onRestored={() => { setHistoryOf(null); load(); }} />}

      {list.map((s) => {
        const newer = s.source && s.source.latestVersion > s.source.version;
        return (
          <div key={s.id} className="card space-y-2 p-3">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <span className="font-mono font-medium">/{s.name}</span>
              {!!s.files?.length && <Badge>{s.files.length} 个附件</Badge>}
              {s.source && <Badge tone="accent">{s.source.required ? '团队必装' : '库里的技能'} v{s.source.version}</Badge>}
              {newer && <Badge tone="warn">有新版本</Badge>}
              {newer && <button className="btn text-xs" disabled={busy === 'ins' + s.source!.teamSkillId} onClick={() => confirm('更新会覆盖这个技能目前的内容，继续吗？') && install(s.source!.teamSkillId, true)}>更新</button>}
            </div>
            {s.description && <div className="text-sm text-muted">{s.description}</div>}
            <div className="text-xs text-muted">{s.usage && s.usage.count > 0 ? `用过 ${s.usage.count} 次${s.usage.lastUsedAt ? ` · 最近 ${relTime(s.usage.lastUsedAt)}` : ''}` : '还没用过'}</div>
            <div className="flex flex-wrap gap-2">
              <button className="btn text-xs" onClick={() => { setEdit(s); setImporting(false); setError(null); }}>编辑</button>
              <button className="btn text-xs" onClick={() => tryRun(s)}>试运行</button>
              <button className="btn text-xs" disabled={busy === 'pub' + s.id + 'private'} onClick={() => publish(s, 'private')} title="只有你自己能看到和使用">存到我的库</button>
              {policy.canPublish
                ? <button className="btn text-xs" disabled={busy === 'pub' + s.id + 'team'} onClick={() => publish(s, 'team')}>发布到团队</button>
                : <span className="px-1 text-xs text-muted" title="团队管理员关闭了成员发布">仅管理员可发布到团队</span>}
              <button className="btn text-xs" onClick={() => setHistoryOf(s)}>历史</button>
              {s.source?.required
                ? <span className="px-1 text-xs text-muted" title="管理员可以在技能库里取消必装">团队必装，不能删除</span>
                : <button className="btn-danger text-xs" onClick={async () => { if (await confirmDelete({ title: `删除技能「${s.name}」？` })) { try { await api(`/api/skills/${s.id}`, { method: 'DELETE' }); load(); } catch (e: any) { setError(e.message); } } }}>删除</button>}
            </div>
          </div>
        );
      })}
      {list.length === 0 && !edit && <div className="card p-4 text-center text-muted">暂无技能</div>}
    </div>
  );
}

function TeamLibrary({ team, list, policy, busy, onInstall, onChanged, onPolicy, setError }: { team: TeamSkill[]; list: Skill[]; policy: SkillPolicy; busy: string | null; onInstall: (id: string, overwrite?: boolean) => void; onChanged: () => void; onPolicy: () => void; setError: (e: string | null) => void }) {
  const confirmDelete = useDeleteConfirmation();
  const [open, setOpen] = useState(false);
  const guard = async (fn: () => Promise<unknown>) => { try { setError(null); await fn(); } catch (e: any) { setError(e.message); } };
  return (
    <div className="card p-3">
      <button className="flex w-full items-center justify-between text-left text-sm font-medium" onClick={() => setOpen(!open)}>
        <span>技能库 <span className="font-normal text-muted">({team.length})</span></span>
        <span className="text-muted">{open ? '收起' : '展开'}</span>
      </button>
      {open && (
        <div className="mt-3 space-y-2">
          {policy.admin && (
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={policy.memberPublish} onChange={(e) => guard(async () => { await api('/api/team-skills/policy', { method: 'PUT', body: { memberPublish: e.target.checked } }); onPolicy(); })} />
              允许成员发布技能到团队技能库
            </label>
          )}
          {team.length === 0 && <div className="text-sm text-muted">还没有技能。在技能上点「存到我的库」（只有你自己能用）或「发布到团队」。</div>}
          {team.map((t) => {
            const mine = list.find((s) => s.source?.teamSkillId === t.id);
            const outdated = mine?.source && mine.source.version < t.version;
            const priv = t.scope === 'private';
            return (
              <div key={t.id} className="flex items-start gap-2 rounded-lg border border-line p-2.5">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2"><span className="font-mono font-medium">/{t.name}</span><Badge>v{t.version}</Badge>{priv && <Badge>我的库</Badge>}{t.required && <Badge tone="accent">团队必装</Badge>}{t.files.length > 0 && <Badge>{t.files.length} 个附件</Badge>}</div>
                  {t.description && <div className="text-sm text-muted">{t.description}</div>}
                  <div className="text-xs text-muted">{priv ? '只有你能看到' : `发布者 ${t.publishedBy.botName}`}</div>
                </div>
                {!mine && <button className="btn text-xs" disabled={busy === 'ins' + t.id} onClick={() => onInstall(t.id)}>添加到这个 Bot</button>}
                {mine && outdated && <button className="btn text-xs" disabled={busy === 'ins' + t.id} onClick={() => confirm('更新会覆盖这个技能目前的内容，继续吗？') && onInstall(t.id, true)}>更新到 v{t.version}</button>}
                {mine && !outdated && <span className="px-2 py-1 text-xs text-muted">已添加</span>}
                {policy.admin && !priv && !t.required && (
                  <button
                    className="btn text-xs"
                    title="把最新版本同步给所有已经安装过此技能的 Bot"
                    onClick={() => {
                      if (!confirm(`把「${t.name}」v${t.version} 同步到所有已安装的 Bot？会覆盖它们当前的旧版本。`)) return;
                      guard(async () => {
                        const r = await api<{ updated: number; version: number }>(`/api/team-skills/${t.id}/sync`, { method: 'POST' });
                        onChanged();
                        alert(`已将「${t.name}」v${r.version} 同步到 ${r.updated} 个已安装 Bot`);
                      });
                    }}
                  >
                    同步已装
                  </button>
                )}
                {policy.admin && !priv && (
                  <button className="btn text-xs" title="必装：所有 Bot 都有这个技能，Bot 自己删不掉" onClick={() => {
                    if (!confirm(t.required ? `取消「${t.name}」的团队必装？已添加的 Bot 保留它，之后可以删除。` : `把「${t.name}」设为团队必装？所有 Bot（包括以后新建的）都会添加它，且不能自己删除。`)) return;
                    guard(async () => { await api(`/api/team-skills/${t.id}/required`, { method: 'PUT', body: { required: !t.required } }); onChanged(); });
                  }}>{t.required ? '取消必装' : '设为必装'}</button>
                )}
                <button className="btn-danger text-xs" onClick={async () => {
                  if (!await confirmDelete({ title: `从${priv ? '我的库' : '团队技能库'}删除「${t.name}」？`, description: '已添加到 Bot 的副本会保留。' })) return;
                  guard(async () => { await api(`/api/team-skills/${t.id}`, { method: 'DELETE' }); onChanged(); });
                }}>删除</button>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

function Editor({ edit, setEdit, error, onSave, onCancel, onFiles }: { edit: Partial<Skill>; setEdit: (s: Partial<Skill>) => void; error: string | null; onSave: () => void; onCancel: () => void; onFiles: (f: SkillFile[]) => void }) {
  const [preview, setPreview] = useState(false);
  return (
    <div className="card space-y-3 p-4">
      <div className="grid gap-3 sm:grid-cols-2">
        <label><span className="label">名称</span><input className="input font-mono" value={edit.name ?? ''} onChange={(e) => setEdit({ ...edit, name: e.target.value })} /></label>
        <label><span className="label">什么时候用</span><input className="input" value={edit.description ?? ''} onChange={(e) => setEdit({ ...edit, description: e.target.value })} /></label>
      </div>
      <div>
        <div className="mb-1 flex items-center justify-between">
          <span className="label !mb-0">操作说明</span>
          <div className="flex gap-1 text-xs">
            <button className={preview ? 'btn' : 'btn-primary'} onClick={() => setPreview(false)}>编辑</button>
            <button className={preview ? 'btn-primary' : 'btn'} onClick={() => setPreview(true)}>预览</button>
          </div>
        </div>
        {preview
          ? <div className="input min-h-40 overflow-auto"><Markdown text={edit.content ?? ''} /></div>
          : <textarea className="input font-mono text-xs" rows={12} value={edit.content ?? ''} onChange={(e) => setEdit({ ...edit, content: e.target.value })} />}
      </div>
      {edit.id && <SkillFiles skillId={edit.id} files={edit.files ?? []} onChange={(f) => { setEdit({ ...edit, files: f }); onFiles(f); }} />}
      {error && <div className="text-err">{error}</div>}
      <div className="flex gap-2"><button className="btn-primary" onClick={onSave} disabled={!edit.name || !edit.content}>保存</button><button className="btn" onClick={onCancel}>取消</button></div>
    </div>
  );
}

function SkillFiles({ skillId, files, onChange }: { skillId: string; files: SkillFile[]; onChange: (f: SkillFile[]) => void }) {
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
    <div className="space-y-2 rounded-lg border border-line p-3">
      <div className="flex items-center justify-between">
        <span className="label !mb-0">附件文件</span>
        <button className="btn text-xs" disabled={busy} onClick={() => input.current?.click()}>{busy ? '上传中…' : '上传文件'}</button>
        <input ref={input} type="file" multiple hidden onChange={(e) => upload(e.target.files)} />
      </div>
      <p className="text-xs text-muted">使用这个技能时，这些文件会放在技能旁边，说明里可以直接引用。</p>
      {files.length === 0 && <div className="text-xs text-muted">还没有附件</div>}
      {files.map((f) => (
        <div key={f.path} className="flex items-center gap-2 text-sm">
          <a className="min-w-0 flex-1 truncate font-mono text-xs text-accent hover:underline" href={fileHref(skillId, f.path)} target="_blank" rel="noreferrer">{f.path}</a>
          <span className="text-xs text-muted">{fmtSize(f.size)}</span>
          <button className="btn-danger text-xs" onClick={async () => {
            if (!await confirmDelete({ title: `删除附件「${f.path}」？` })) return;
            try { await api(`/api/skills/${skillId}/files?path=${encodeURIComponent(f.path)}`, { method: 'DELETE' }); await reload(); } catch (e: any) { setErr(e.message); }
          }}>删除</button>
        </div>
      ))}
      {err && <div className="text-xs text-err">{err}</div>}
    </div>
  );
}

type Src = 'github' | 'zip' | 'text';
function ImportPanel({ botId, onDone, onCancel }: { botId: string; onDone: () => void; onCancel: () => void }) {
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
    <div className="card space-y-3 p-4">
      <div className="text-sm font-medium">导入技能</div>
      <p className="text-xs text-muted">导入的是别处写好的操作说明和文件，会让 Bot 照着做。导入前请先看一遍内容。</p>
      {!pv ? (
        <>
          <div className="flex gap-1 text-xs">
            {([['github', 'GitHub 链接'], ['zip', '上传 zip'], ['text', '粘贴 SKILL.md']] as [Src, string][]).map(([k, l]) => (
              <button key={k} className={type === k ? 'btn-primary' : 'btn'} onClick={() => setType(k)}>{l}</button>
            ))}
          </div>
          {type === 'github' && <input className="input" placeholder="https://github.com/用户/仓库/tree/main/技能目录" value={url} onChange={(e) => setUrl(e.target.value)} />}
          {type === 'zip' && <input type="file" accept=".zip" onChange={(e) => setZip(e.target.files?.[0] ?? null)} />}
          {type === 'text' && <textarea className="input font-mono text-xs" rows={10} placeholder="粘贴 SKILL.md 的内容" value={text} onChange={(e) => setText(e.target.value)} />}
          {error && <div className="text-sm text-err">{error}</div>}
          <div className="flex gap-2"><button className="btn-primary" disabled={!ready || busy} onClick={preview}>{busy ? '读取中…' : '预览'}</button><button className="btn" onClick={onCancel}>取消</button></div>
        </>
      ) : (
        <>
          <div className="grid gap-3 sm:grid-cols-2">
            <label><span className="label">名称</span><input className="input font-mono" value={pv.name} onChange={(e) => setPv({ ...pv, name: e.target.value })} /></label>
            <label><span className="label">什么时候用</span><input className="input" value={pv.description} onChange={(e) => setPv({ ...pv, description: e.target.value })} /></label>
          </div>
          <div>
            <button className="text-xs text-accent" onClick={() => setShowContent(!showContent)}>{showContent ? '收起内容' : '查看内容'}</button>
            {showContent && <div className="input mt-1 max-h-72 overflow-auto"><Markdown text={pv.content} /></div>}
          </div>
          {pv.files.length > 0 && (
            <div className="text-xs text-muted">
              附件文件（{pv.files.length}）
              {pv.files.map((f) => <div key={f.path} className="font-mono">{f.path} · {fmtSize(f.size)}</div>)}
            </div>
          )}
          {pv.warnings.length > 0 && <div className="space-y-0.5 rounded-lg bg-warn-soft p-2 text-xs">{pv.warnings.map((w, i) => <div key={i}>{w}</div>)}</div>}
          {error && <div className="text-sm text-err">{error}</div>}
          <div className="flex flex-wrap gap-2">
            {conflict
              ? <button className="btn-primary" disabled={busy} onClick={() => confirm(`覆盖已有的同名技能「${pv.name}」？`) && doImport(true)}>覆盖已有的同名技能</button>
              : <button className="btn-primary" disabled={busy || !pv.name} onClick={() => doImport(false)}>{busy ? '导入中…' : '导入'}</button>}
            <button className="btn" onClick={() => { setPv(null); setError(null); setConflict(false); }}>返回</button>
            <button className="btn" onClick={onCancel}>取消</button>
          </div>
        </>
      )}
    </div>
  );
}

function History({ skill, onClose, onRestored }: { skill: Skill; onClose: () => void; onRestored: () => void }) {
  const [items, setItems] = useState<SkillHistoryItem[] | null>(null);
  const [open, setOpen] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { api<SkillHistoryItem[]>(`/api/skills/${skill.id}/history`).then(setItems).catch((e) => { setItems([]); setError(e.message); }); }, [skill.id]);
  return (
    <div className="card space-y-2 p-4">
      <div className="flex items-center justify-between"><div className="text-sm font-medium">/{skill.name} 的历史版本</div><button className="btn text-xs" onClick={onClose}>关闭</button></div>
      {items === null && <div className="text-sm text-muted">加载中…</div>}
      {items?.length === 0 && !error && <div className="text-sm text-muted">还没有历史版本</div>}
      {error && <div className="text-sm text-err">{error}</div>}
      {items?.map((h) => (
        <div key={h.index} className="rounded-lg border border-line p-2.5">
          <div className="flex items-center gap-2 text-sm">
            <button className="min-w-0 flex-1 truncate text-left" onClick={() => setOpen(open === h.index ? null : h.index)}>{relTime(h.at)} · {h.by}{h.description ? <span className="text-muted"> · {h.description}</span> : null}</button>
            <button className="btn text-xs" onClick={async () => {
              if (!confirm('恢复到这个版本？当前内容会被替换（会留在历史里）。')) return;
              try { await api(`/api/skills/${skill.id}/history/${h.index}/restore`, { method: 'POST' }); onRestored(); } catch (e: any) { setError(e.message); }
            }}>恢复这个版本</button>
          </div>
          {open === h.index && <div className="input mt-2 max-h-72 overflow-auto"><Markdown text={h.content} /></div>}
        </div>
      ))}
    </div>
  );
}
