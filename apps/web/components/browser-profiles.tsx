'use client';
import { useCallback, useEffect, useState } from 'react';
import { api, type BrowserProfile } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { useDeleteConfirmation } from './delete-confirmation';

/** 团队级云电脑浏览器身份管理（支持同一个网址登录不同账号并自由分配给不同 Bot） */
export function BrowserProfiles({ onChange }: { onChange?: (list: BrowserProfile[]) => void }) {
  const { locale, t: tc } = useI18n();
  const isEn = locale === 'en';
  const confirmDelete = useDeleteConfirmation();
  const [list, setList] = useState<BrowserProfile[]>([]);
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState('');
  const [desc, setDesc] = useState('');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editName, setEditName] = useState('');
  const [editDesc, setEditDesc] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const data = await api<BrowserProfile[]>('/api/sandbox/browser-profiles');
      setList(data);
      onChange?.(data);
    } catch {
      /* ignore */
    }
  }, [onChange]);

  useEffect(() => {
    void load();
  }, [load]);

  async function create(e: React.FormEvent) {
    e.preventDefault();
    if (!name.trim() || busy) return;
    setBusy(true);
    setErr(null);
    try {
      await api('/api/sandbox/browser-profiles', { method: 'POST', body: { name: name.trim(), description: desc.trim() || undefined } });
      setName('');
      setDesc('');
      setCreating(false);
      await load();
    } catch (e: any) {
      setErr(e.message);
    } finally {
      setBusy(false);
    }
  }

  async function saveEdit(id: string) {
    if (!editName.trim() || busy) return;
    setBusy(true);
    setErr(null);
    try {
      await api(`/api/sandbox/browser-profiles/${id}`, { method: 'PATCH', body: { name: editName.trim(), description: editDesc.trim() } });
      setEditingId(null);
      await load();
    } catch (e: any) {
      setErr(e.message);
    } finally {
      setBusy(false);
    }
  }

  async function remove(p: BrowserProfile) {
    const ok = await confirmDelete({
      title: isEn ? `Delete browser profile "${p.name}"?` : `删除浏览器身份「${p.name}」？`,
      description: isEn
        ? 'Its saved cookies and login sessions in the cloud browser will be cleared, and bots using it will fall back to Default Shared.'
        : '该身份在云电脑浏览器里保存的登录态将被清空，绑定它的 Bot 会自动回退到「默认共享」。',
    });
    if (!ok) return;
    setErr(null);
    try {
      await api(`/api/sandbox/browser-profiles/${p.id}`, { method: 'DELETE' });
      await load();
    } catch (e: any) {
      setErr(e.message);
    }
  }

  if (!list.length) return null;

  return (
    <div className="card space-y-3 p-4">
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="text-sm font-medium">{isEn ? 'Cloud Browser Profiles' : '云电脑浏览器身份'}</div>
          <div className="mt-0.5 text-xs text-muted">
            {isEn
              ? 'Create separate browser profiles to stay logged into different accounts on the same site, then assign them to any bots in Bot Settings.'
              : '创建多个隔离的浏览器身份，同一个网址可以同时登录不同账号，在 Bot 设置里自由分配。'}
          </div>
        </div>
        {!creating && (
          <button className="btn h-8 shrink-0 px-3 text-xs" onClick={() => { setCreating(true); setErr(null); }}>
            {isEn ? 'New profile' : '新建身份'}
          </button>
        )}
      </div>

      {err && <div className="rounded-lg bg-err/10 px-3 py-2 text-xs text-err">{err}</div>}

      {creating && (
        <form onSubmit={create} className="space-y-2 rounded-xl border border-line bg-sidebar/50 p-3">
          <div className="flex flex-wrap gap-2">
            <input
              autoFocus
              className="input min-w-40 flex-1 text-sm"
              placeholder={isEn ? 'Profile name (e.g. XHS Main, Client A)' : '身份名称（如：小红书-主号、客户A后台）'}
              value={name}
              onChange={(e) => setName(e.target.value)}
              maxLength={40}
            />
            <input
              className="input min-w-44 flex-1 text-sm"
              placeholder={isEn ? 'Optional note' : '备注（可选）'}
              value={desc}
              onChange={(e) => setDesc(e.target.value)}
              maxLength={120}
            />
          </div>
          <div className="flex gap-2">
            <button type="submit" className="btn-primary h-8 px-3 text-xs" disabled={!name.trim() || busy}>
              {busy ? tc('saving') : tc('save')}
            </button>
            <button type="button" className="btn h-8 px-3 text-xs" onClick={() => { setCreating(false); setName(''); setDesc(''); setErr(null); }}>
              {tc('cancel')}
            </button>
          </div>
        </form>
      )}

      <div className="divide-y divide-line overflow-hidden rounded-xl border border-line">
        {list.map((p) => (
          <div key={p.id} className="flex items-start justify-between gap-3 px-3.5 py-2.5">
            {editingId === p.id ? (
              <div className="flex flex-1 flex-wrap items-center gap-2">
                <input className="input h-8 min-w-36 flex-1 text-xs" value={editName} onChange={(e) => setEditName(e.target.value)} maxLength={40} />
                <input className="input h-8 min-w-40 flex-1 text-xs" value={editDesc} onChange={(e) => setEditDesc(e.target.value)} placeholder={isEn ? 'Note' : '备注'} maxLength={120} />
                <button className="btn-primary h-8 px-2.5 text-xs" disabled={!editName.trim() || busy} onClick={() => saveEdit(p.id)}>{tc('save')}</button>
                <button className="btn h-8 px-2.5 text-xs" onClick={() => setEditingId(null)}>{tc('cancel')}</button>
              </div>
            ) : (
              <>
                <div className="min-w-0 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-sm font-medium">{p.isDefault ? (isEn ? 'Default Shared' : p.name) : p.name}</span>
                    {p.isDefault && <span className="rounded-full bg-hover px-2 py-0.5 text-[10px] text-muted">{isEn ? 'Default' : '默认'}</span>}
                  </div>
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted">
                    {p.description && <span>{p.description}</span>}
                    <span>
                      {p.usedBy.length > 0
                        ? (isEn ? `Assigned to: ${p.usedBy.map((b) => b.name).join(', ')}` : `已分配给：${p.usedBy.map((b) => b.name).join('、')}`)
                        : (isEn ? 'No bots assigned yet' : '暂未分配给 Bot')}
                    </span>
                  </div>
                </div>
                {!p.isDefault && (
                  <div className="flex shrink-0 items-center gap-3 pt-0.5 text-xs">
                    <button
                      className="text-muted transition hover:text-fg"
                      onClick={() => { setEditingId(p.id); setEditName(p.name); setEditDesc(p.description ?? ''); }}
                    >
                      {tc('edit')}
                    </button>
                    <button className="text-muted transition hover:text-err" onClick={() => remove(p)}>{tc('delete')}</button>
                  </div>
                )}
              </>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}
