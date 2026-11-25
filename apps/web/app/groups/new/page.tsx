'use client';
import { useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useEffect, useState } from 'react';
import { Avatar } from '@/components/avatar';
import { PageHeader } from '@/components/shell';
import { api, ENGINE_LABEL, refreshSidebar, type Bot } from '@/lib/api';

export default function NewGroupPage() {
  return (
    <Suspense>
      <NewGroupForm />
    </Suspense>
  );
}

function NewGroupForm() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const [bots, setBots] = useState<Bot[]>([]);
  const [sel, setSel] = useState<string[]>([]);
  const [title, setTitle] = useState('');
  const [mode, setMode] = useState<'discuss' | 'relay'>(() => (searchParams.get('mode') === 'relay' ? 'relay' : 'discuss'));
  const [sop, setSop] = useState('');
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => { api<Bot[]>('/api/bots').then(setBots); }, []);
  const toggle = (id: string) => setSel((s) => (s.includes(id) ? s.filter((x) => x !== id) : s.length >= 6 ? s : [...s, id]));
  const names = sel.map((id) => bots.find((b) => b.id === id)?.name).filter(Boolean);

  async function create() {
    setErr(null);
    try {
      const project =
        mode === 'relay' || sop.trim()
          ? { ...(mode === 'relay' ? { mode: 'relay' as const } : {}), ...(sop.trim() ? { sop: sop.trim() } : {}) }
          : undefined;
      const g = await api<{ id: string }>('/api/groups', {
        method: 'POST',
        body: { title: title.trim() || names.join('、'), botIds: sel, ...(project ? { project } : {}) },
      });
      refreshSidebar();
      router.push(`/g/${g.id}`);
    } catch (e: any) { setErr(e.message); }
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <PageHeader title="新建协作群" />
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-xl space-y-4 px-4 py-8">
          <div className="text-center">
            <h1 className="text-2xl font-semibold">让几个 Bot 一起干活</h1>
            <p className="mt-1 text-sm text-muted">
              {mode === 'relay'
                ? '选 2～6 个 Bot。每次发消息或定时触发，系统按所选顺序自动逐棒接力；随时仍可 @ 某位成员单独沟通。'
                : '选 2～6 个 Bot。第一个选中的是协调者：没有 @ 点名时由它回答和分派，成员之间可以互相交接。'}
            </p>
          </div>

          {/* 协作模式 */}
          <div className="grid grid-cols-2 gap-2.5">
            <button
              type="button"
              onClick={() => setMode('discuss')}
              className={`rounded-xl border px-3.5 py-2.5 text-left transition ${mode === 'discuss' ? 'border-accent bg-accent-soft/50' : 'border-line bg-panel hover:bg-hover'}`}
            >
              <div className="text-sm font-medium text-fg">自由协作</div>
              <div className="mt-0.5 text-xs text-muted">协调者主导，按需分工与讨论</div>
            </button>
            <button
              type="button"
              onClick={() => setMode('relay')}
              className={`rounded-xl border px-3.5 py-2.5 text-left transition ${mode === 'relay' ? 'border-accent bg-accent-soft/50' : 'border-line bg-panel hover:bg-hover'}`}
            >
              <div className="text-sm font-medium text-fg">顺序接力（产线）</div>
              <div className="mt-0.5 text-xs text-muted">按成员顺序 1 → N 自动接力</div>
            </button>
          </div>

          <label className="block">
            <span className="label">群聊名称（可选）</span>
            <input
              className="input"
              placeholder={names.join(' → ') || (mode === 'relay' ? '例如：每日情报到出稿产线' : '例如：产品调研小组')}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
            />
          </label>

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
                  {i >= 0 && mode === 'relay' && (
                    <span className="rounded-full bg-accent-soft px-2 py-0.5 text-xs text-accent">第 {i + 1} 棒</span>
                  )}
                  {i === 0 && mode === 'discuss' && (
                    <span className="rounded-full bg-accent-soft px-2 py-0.5 text-xs text-accent">协调者</span>
                  )}
                  {i > 0 && mode === 'discuss' && <span className="text-xs text-muted">#{i + 1}</span>}
                </label>
              );
            })}
          </div>

          {mode === 'relay' && (
            <label className="block">
              <span className="label">群级 SOP / 各棒职责（可选，建群后也可随时编辑）</span>
              <textarea
                className="input min-h-24 text-sm"
                placeholder="例如：&#10;1. 情报员：收集今日热点并给出 3 个选题&#10;2. 编辑：选定 1 个选题撰写初稿&#10;3. 设计师：制作 16:9 封面图"
                value={sop}
                onChange={(e) => setSop(e.target.value)}
              />
            </label>
          )}

          {err && <div className="text-err">{err}</div>}
          <button className="btn-primary w-full py-2.5" disabled={sel.length < 2} onClick={create}>
            {sel.length < 2 ? '至少选 2 个 Bot' : `创建${mode === 'relay' ? '顺序接力' : ''}协作群（${sel.length} 个 Bot）`}
          </button>
        </div>
      </div>
    </div>
  );
}
