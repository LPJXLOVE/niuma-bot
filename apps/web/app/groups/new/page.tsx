'use client';
import { useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useEffect, useState } from 'react';
import { Avatar } from '@/components/avatar';
import { describeCron } from '@/components/routines';
import { PageHeader } from '@/components/shell';
import { api, ENGINE_LABEL, refreshSidebar, type Bot } from '@/lib/api';

interface GroupTemplate {
  id: string;
  builtin?: boolean;
  name: string;
  description: string;
  mode: 'discuss' | 'relay';
  workdir?: string;
  sop?: string;
  capabilities?: string;
  roles: { label: string; botId?: string }[];
  routine?: { name: string; cron: string; prompt: string; newTopic?: boolean } | null;
}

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
  const [templates, setTemplates] = useState<GroupTemplate[]>([]);
  const [activeTpl, setActiveTpl] = useState<GroupTemplate | null>(null);
  const [sel, setSel] = useState<string[]>([]);
  const [title, setTitle] = useState('');
  const [mode, setMode] = useState<'discuss' | 'relay'>(() => (searchParams.get('mode') === 'relay' ? 'relay' : 'discuss'));
  const [workdir, setWorkdir] = useState('');
  const [sop, setSop] = useState('');
  const [capabilities, setCapabilities] = useState('');
  const [withRoutine, setWithRoutine] = useState(true);
  const [creating, setCreating] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    api<Bot[]>('/api/bots').then(setBots).catch(() => {});
    api<GroupTemplate[]>('/api/group-templates')
      .then((list) => setTemplates(Array.isArray(list) ? list : []))
      .catch(() => {});
  }, []);

  const toggle = (id: string) => setSel((s) => (s.includes(id) ? s.filter((x) => x !== id) : s.length >= 6 ? s : [...s, id]));
  const names = sel.map((id) => bots.find((b) => b.id === id)?.name).filter(Boolean);

  function applyTemplate(tpl: GroupTemplate) {
    setActiveTpl(tpl);
    setTitle(tpl.name.replace(/\s*模板$/, ''));
    setMode(tpl.mode);
    setWorkdir(tpl.workdir ?? '');
    setSop(tpl.sop ?? '');
    setCapabilities(tpl.capabilities ?? '');
    setWithRoutine(!!tpl.routine);
    const botIds = new Set(bots.map((b) => b.id));
    const matched = tpl.roles.map((r) => r.botId).filter((id): id is string => !!id && botIds.has(id));
    if (matched.length >= 2) setSel(matched.slice(0, 6));
  }

  async function removeTemplate(id: string) {
    await api(`/api/group-templates/${id}`, { method: 'DELETE' }).catch(() => {});
    setTemplates((list) => list.filter((t) => t.id !== id));
    if (activeTpl?.id === id) setActiveTpl(null);
  }

  async function create() {
    if (creating) return;
    setErr(null);
    setCreating(true);
    try {
      const hasProj = mode === 'relay' || workdir.trim() || sop.trim() || capabilities.trim();
      const project = hasProj
        ? {
            ...(mode === 'relay' ? { mode: 'relay' as const } : {}),
            ...(workdir.trim() ? { workdir: workdir.trim() } : {}),
            ...(sop.trim() ? { sop: sop.trim() } : {}),
            ...(capabilities.trim() ? { capabilities: capabilities.trim() } : {}),
          }
        : undefined;
      const g = await api<{ id: string }>('/api/groups', {
        method: 'POST',
        body: { title: title.trim() || names.join('、'), botIds: sel, ...(project ? { project } : {}) },
      });
      if (withRoutine && activeTpl?.routine) {
        await api(`/api/groups/${g.id}/routines`, {
          method: 'POST',
          body: {
            name: activeTpl.routine.name,
            triggerType: 'cron',
            cron: activeTpl.routine.cron,
            timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai',
            prompt: activeTpl.routine.prompt,
            enabled: true,
            newTopic: activeTpl.routine.newTopic ?? true,
          },
        }).catch(() => {});
      }
      refreshSidebar();
      router.push(`/g/${g.id}`);
    } catch (e: any) {
      setErr(e.message);
    } finally {
      setCreating(false);
    }
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <PageHeader title="新建协作群" />
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-2xl space-y-5 px-4 py-8">
          <div className="text-center">
            <h1 className="text-2xl font-semibold">让几个 Bot 一起干活</h1>
            <p className="mt-1 text-sm text-muted">
              {mode === 'relay'
                ? '选 2～6 个 Bot。每次发消息或定时触发，系统按所选顺序自动逐棒接力；随时仍可 @ 某位成员单独沟通。'
                : '选 2～6 个 Bot。第一个选中的是协调者：没有 @ 点名时由它回答和分派，成员之间可以互相交接。'}
            </p>
          </div>

          {/* 产线模板 */}
          {templates.length > 0 && (
            <div className="space-y-2">
              <div className="flex items-center justify-between text-xs text-muted">
                <span className="font-medium">从产线模板快速创建（可选）</span>
                {activeTpl && (
                  <button type="button" className="text-accent hover:underline" onClick={() => setActiveTpl(null)}>
                    清除已选模板
                  </button>
                )}
              </div>
              <div className="grid gap-2 sm:grid-cols-3">
                {templates.map((t) => {
                  const selected = activeTpl?.id === t.id;
                  return (
                    <div
                      key={t.id}
                      onClick={() => applyTemplate(t)}
                      className={`group relative cursor-pointer rounded-xl border p-3 text-left transition ${
                        selected ? 'border-accent bg-accent-soft/50' : 'border-line bg-panel hover:border-accent/40 hover:bg-hover/40'
                      }`}
                    >
                      <div className="flex items-center gap-1.5 pr-4">
                        <span className="truncate text-xs font-medium text-fg">{t.name}</span>
                        {t.mode === 'relay' && (
                          <span className="shrink-0 rounded-full bg-accent-soft px-1.5 py-0.2 text-[10px] text-accent">接力</span>
                        )}
                      </div>
                      <p className="mt-1 line-clamp-2 text-[11px] leading-relaxed text-muted">{t.description}</p>
                      {!t.builtin && (
                        <button
                          type="button"
                          title="删除自定义模板"
                          aria-label={`删除模板 ${t.name}`}
                          onClick={(e) => { e.stopPropagation(); void removeTemplate(t.id); }}
                          className="absolute top-2 right-2 rounded px-1 text-xs text-muted opacity-0 transition hover:text-err group-hover:opacity-100"
                        >
                          ×
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}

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

          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-xs text-muted">
              <span>选择 2～6 个成员</span>
              {activeTpl?.roles?.length ? (
                <span>建议分工：{activeTpl.roles.map((r) => r.label).join(' → ')}</span>
              ) : null}
            </div>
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
          </div>

          {(mode === 'relay' || sop || workdir) && (
            <div className="space-y-3 rounded-2xl border border-line bg-panel/60 p-4">
              <label className="block">
                <span className="label">共享工作目录（可选）</span>
                <input
                  className="input font-mono text-xs"
                  placeholder="/workspace/projects/..."
                  value={workdir}
                  onChange={(e) => setWorkdir(e.target.value)}
                />
              </label>
              <label className="block">
                <span className="label">群级 SOP / 各棒职责（可选，建群后也可随时编辑）</span>
                <textarea
                  className="input min-h-24 text-sm"
                  placeholder="例如：&#10;1. 情报员：收集今日热点并给出 3 个选题&#10;2. 编辑：选定 1 个选题撰写初稿&#10;3. 设计师：制作 16:9 封面图"
                  value={sop}
                  onChange={(e) => setSop(e.target.value)}
                />
              </label>
              {activeTpl?.routine && (
                <label className="flex cursor-pointer items-center gap-2 text-xs text-fg">
                  <input type="checkbox" checked={withRoutine} onChange={(e) => setWithRoutine(e.target.checked)} />
                  <span>
                    同时创建定时任务「{activeTpl.routine.name}」（{describeCron(activeTpl.routine.cron)}
                    {activeTpl.routine.newTopic ? ' · 自动新开期次' : ''}）
                  </span>
                </label>
              )}
            </div>
          )}

          {err && <div className="text-err">{err}</div>}
          <button className="btn-primary w-full py-2.5" disabled={sel.length < 2 || creating} onClick={create}>
            {creating
              ? '创建中…'
              : sel.length < 2
                ? '至少选 2 个 Bot'
                : `创建${mode === 'relay' ? '顺序接力' : ''}协作群（${sel.length} 个 Bot）`}
          </button>
        </div>
      </div>
    </div>
  );
}
