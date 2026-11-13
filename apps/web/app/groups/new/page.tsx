'use client';
import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import { Avatar } from '@/components/avatar';
import { PageHeader } from '@/components/shell';
import { api, ENGINE_LABEL, refreshSidebar, type Bot } from '@/lib/api';

export default function NewGroupPage() {
  const router = useRouter();
  const [bots, setBots] = useState<Bot[]>([]);
  const [sel, setSel] = useState<string[]>([]);
  const [title, setTitle] = useState('');
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => { api<Bot[]>('/api/bots').then(setBots); }, []);
  const toggle = (id: string) => setSel((s) => (s.includes(id) ? s.filter((x) => x !== id) : s.length >= 6 ? s : [...s, id]));
  const names = sel.map((id) => bots.find((b) => b.id === id)?.name).filter(Boolean);

  async function create() {
    setErr(null);
    try {
      const g = await api<{ id: string }>('/api/groups', { method: 'POST', body: { title: title.trim() || names.join('、'), botIds: sel } });
      refreshSidebar();
      router.push(`/g/${g.id}`);
    } catch (e: any) { setErr(e.message); }
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <PageHeader title="新建群聊" />
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-xl space-y-4 px-4 py-8">
          <div className="text-center">
            <h1 className="text-2xl font-semibold">让几个 Bot 一起干活</h1>
            <p className="mt-1 text-muted">选 2～6 个 Bot。第一个选中的是协调者：没有 @ 点名时由它回答和分派，成员之间可以互相交接。</p>
          </div>
          <label className="block"><span className="label">群聊名称（可选）</span><input className="input" placeholder={names.join('、') || '例如：产品调研小组'} value={title} onChange={(e) => setTitle(e.target.value)} /></label>
          <div className="card divide-y divide-line">
            {bots.map((b) => {
              const i = sel.indexOf(b.id);
              return (
                <label key={b.id} className="flex cursor-pointer items-center gap-3 px-4 py-3 hover:bg-hover">
                  <input type="checkbox" checked={i >= 0} onChange={() => toggle(b.id)} />
                  <Avatar id={b.id} emoji={b.avatar} size={36} />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-medium">{b.name}</span>
                    <span className="block truncate text-xs text-muted">{ENGINE_LABEL[b.engine]}{b.role ? ` · ${b.role}` : ''}</span>
                  </span>
                  {i === 0 && <span className="rounded-full bg-accent-soft px-2 py-0.5 text-xs text-accent">协调者</span>}
                  {i > 0 && <span className="text-xs text-muted">#{i + 1}</span>}
                </label>
              );
            })}
          </div>
          {err && <div className="text-err">{err}</div>}
          <button className="btn-primary w-full py-2.5" disabled={sel.length < 2} onClick={create}>{sel.length < 2 ? '至少选 2 个 Bot' : `创建群聊（${sel.length} 个 Bot）`}</button>
        </div>
      </div>
    </div>
  );
}
