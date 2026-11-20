'use client';
import { useDeleteConfirmation } from '@/components/delete-confirmation';
import { McpTab } from '@/components/mcp-tab';
import { SkillsTab } from '@/components/skills-tab';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useState } from 'react';
import { Avatar, AvatarPicker } from '@/components/avatar';
import { ApprovalRules, NaturalRules } from '@/components/approval-rules';
import { XIcon } from '@/components/icons';
import { AgentModelPicker } from '@/components/agent-model-picker';
import { ModelPicker } from '@/components/model-picker';
import { Choice, Field, Section, Toggle } from '@/components/settings-ui';
import { RoutinesTab } from '@/components/routines';
import { CopyButton } from '@/components/tool-card';
import { API_URL, api, botSubtitle, ENGINE_LABEL, refreshSidebar, toolLabel, type AgentConfig, type Bot, type Engine, type LocalAgent, type Memory, type MemoryKind, MEMORY_KIND_LABEL, type Provider, type Routine, type Skill } from '@/lib/api';

export const SETTINGS_TABS = ['基本设置', '记忆', '技能', '定时任务', '连接与工具'] as const;
const TABS = SETTINGS_TABS;
type Tab = (typeof TABS)[number];
/** 旧链接里的页签名 → 现在的页签 */
export const settingsTab = (t: string | null | undefined): Tab | undefined => {
  const name = t === 'MCP 工具' ? '连接与工具' : t;
  return name && (TABS as readonly string[]).includes(name) ? (name as Tab) : undefined;
};

/** Bot 设置：在对话右侧的面板里打开（和 Canvas、云电脑画面、资料库一样），不再是单独的整页 */
export function BotSettings({ id, initialTab, onClose }: { id: string; initialTab?: string; onClose: () => void }) {
  const confirmDelete = useDeleteConfirmation();
  const router = useRouter();
  const [bot, setBot] = useState<Bot | null>(null);
  const [tab, setTab] = useState<Tab>(settingsTab(initialTab) ?? '基本设置');
  // 从别处（侧栏右键菜单、模型页）指定了页签时跳过去
  useEffect(() => {
    const t = settingsTab(initialTab);
    if (t) setTab(t);
  }, [initialTab]);
  const [importNotes, setImportNotes] = useState<string[]>([]);
  useEffect(() => {
    try {
      const key = `bot-import-notes:${id}`;
      const raw = sessionStorage.getItem(key);
      setImportNotes(raw ? JSON.parse(raw) : []);
    } catch {
      setImportNotes([]);
    }
  }, [id]);
  const [error, setError] = useState<string | null>(null);
  const [dirty, setDirty] = useState(false);
  const [connectorCount, setConnectorCount] = useState(0);
  const [counts, setCounts] = useState<Partial<Record<Tab, number>>>({});

  useEffect(() => {
    api<Bot>(`/api/bots/${id}`).then(setBot).catch((e) => setError(e.message));
  }, [id]);

  // 页签上的数量：切换页签时刷新（在里面增删之后回来能看到新数量）
  useEffect(() => {
    const n = (p: Promise<unknown[]>) => p.then((l) => l.length).catch(() => undefined);
    Promise.all([n(api(`/api/bots/${id}/memories`)), n(api(`/api/bots/${id}/skills`)), n(api(`/api/bots/${id}/routines`))]).then(([m, s, r]) =>
      setCounts({ 记忆: m, 技能: s, 定时任务: r }),
    );
  }, [id, tab]);

  // 有没保存的修改时，关页面前提醒
  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);

  async function patch(body: Partial<Bot>) {
    setError(null);
    try {
      setBot(await api<Bot>(`/api/bots/${id}`, { method: 'PATCH', body }));
      refreshSidebar();
      return true;
    } catch (e: any) {
      setError(e.message);
      return false;
    }
  }

  async function remove() {
    if (!await confirmDelete({ title: `删除「${bot?.name}」？`, description: '它的对话、记忆、技能和定时任务都会删除，无法恢复。' })) return;
    await api(`/api/bots/${id}`, { method: 'DELETE' });
    setDirty(false);
    refreshSidebar();
    router.push('/');
  }

  /** 有没保存的修改时，关闭前确认 */
  const close = () => {
    if (dirty && !confirm('有没保存的修改，确定关闭吗？')) return;
    onClose();
  };
  const header = (
    <div className="flex h-14 shrink-0 items-center gap-2.5 border-b border-line px-4">
      {bot ? (
        <>
          <Avatar id={bot.id} emoji={bot.avatar} size={30} />
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5">
              <h2 className="truncate text-sm font-semibold">{bot.name}</h2>
              {bot.isPrimary && <span className="shrink-0 rounded-full bg-accent-soft px-1.5 py-0.5 text-[10px] font-medium text-accent">主 Bot</span>}
            </div>
            <div className="truncate text-[11px] text-muted">
              {ENGINE_LABEL[bot.engine]}
              {botSubtitle(bot) !== ENGINE_LABEL[bot.engine] && <> · <span className="font-mono">{botSubtitle(bot)}</span></>}
            </div>
          </div>
        </>
      ) : (
        <h2 className="min-w-0 flex-1 truncate text-sm font-semibold">Bot 设置</h2>
      )}
      <button type="button" className="icon-btn" onClick={close} aria-label="关闭设置" title="关闭"><XIcon /></button>
    </div>
  );
  if (!bot) return <div className="flex h-full min-h-0 flex-col bg-bg">{header}<div className="p-6 text-muted">{error ?? '加载中…'}</div></div>;
  const count = (t: Tab) => (t === '连接与工具' ? (bot.mcpServers?.length ?? 0) + (bot.agentConfig?.connectors?.length ?? connectorCount) : counts[t]);

  return (
    <div className="flex h-full min-h-0 flex-col bg-bg">
      {header}
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="space-y-4 px-4 pt-3.5 pb-6">
          {importNotes.length > 0 && (
            <div role="status" className="space-y-2 rounded-2xl border border-line p-4">
              <div className="flex items-center justify-between gap-3">
                <h2 className="text-sm font-medium">Bot 已导入</h2>
                <button type="button" className="btn text-xs" onClick={() => {
                  setImportNotes([]);
                  try { sessionStorage.removeItem(`bot-import-notes:${id}`); } catch {}
                }}>关闭提示</button>
              </div>
              <ul className="list-disc space-y-1 pl-4 text-sm text-muted">
                {importNotes.map((note, index) => <li key={index}>{note}</li>)}
              </ul>
            </div>
          )}
          <div className="-mx-4 overflow-x-auto px-4">
            <div className="flex w-fit gap-1 rounded-full bg-hover p-1">
              {TABS.map((t) => (
                <button
                  key={t}
                  onClick={() => setTab(t)}
                  className={`flex shrink-0 items-center gap-1.5 rounded-full px-3 py-1 text-xs transition ${tab === t ? 'bg-panel font-medium text-fg shadow-soft' : 'text-muted hover:text-fg'}`}
                >
                  {t}
                  {t === '基本设置' && dirty && <span className="size-1.5 rounded-full bg-warn" title="有未保存的修改" />}
                  {!!count(t) && <span className="rounded-full bg-fg/8 px-1.5 text-[10px] tabular-nums text-muted">{count(t)}</span>}
                </button>
              ))}
            </div>
          </div>
          {error && <div className="rounded-xl bg-err/10 px-3 py-2 text-sm text-err">{error}</div>}
          {/* 基本设置一直挂着：切到别的页签再回来，没保存的修改还在 */}
          <div hidden={tab !== '基本设置'}>
            <BasicTab bot={bot} patch={patch} onRemove={remove} onDirtyChange={setDirty} active={tab === '基本设置'} />
          </div>
          {tab === '记忆' && <MemoryTab botId={bot.id} />}
          {tab === '技能' && <SkillsTab botId={bot.id} />}
          {tab === '定时任务' && <RoutinesTab botId={bot.id} />}
          {tab === '连接与工具' && <McpTab bot={bot} patch={patch} onConnectorCount={setConnectorCount} />}
        </div>
      </div>
    </div>
  );
}

// ---------------- 基本设置 ----------------

/** 模板分享链接：拿到链接的人可以导入这个 Bot（不含密钥；可选是否带记忆） */
function ShareLink({ botId }: { botId: string }) {
  const [s, setS] = useState<{ path: string; memories: boolean } | null | undefined>(undefined);
  const [withMem, setWithMem] = useState(false);
  useEffect(() => { api<{ path: string; memories: boolean } | null>(`/api/bots/${botId}/share-template`).then((r) => { setS(r); setWithMem(!!r?.memories); }).catch(() => setS(null)); }, [botId]);
  const url = s ? `${API_URL || window.location.origin}${s.path}` : '';
  const make = async () => setS(await api(`/api/bots/${botId}/share-template`, { method: 'POST', body: { memories: withMem } }));
  if (s === undefined) return null;
  return (
    <div className="space-y-2 border-b border-line pb-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 text-sm">
          <div className="font-medium">分享链接</div>
          <div className="text-xs text-muted">别人在「新建 Bot」里粘贴链接就能导入；不含密钥，改了设置后点「更新」</div>
        </div>
        {s ? (
          <div className="flex gap-1.5">
            <button className="btn" onClick={make}>更新</button>
            <button className="btn-danger" onClick={async () => { await api(`/api/bots/${botId}/share-template`, { method: 'DELETE' }); setS(null); }}>停止分享</button>
          </div>
        ) : (
          <button className="btn" onClick={make}>生成链接</button>
        )}
      </div>
      {s && (
        <div className="flex items-center gap-1.5">
          <code className="min-w-0 flex-1 truncate rounded-lg bg-code px-2 py-1 text-xs">{url}</code>
          <CopyButton text={url} />
        </div>
      )}
      <label className="flex items-center gap-2 text-xs text-muted">
        <input type="checkbox" checked={withMem} onChange={(e) => setWithMem(e.target.checked)} />
        包含记忆（{s ? '更新后生效' : '生成时'}；记忆里可能有私人信息）
      </label>
    </div>
  );
}

/** 保存时提交的字段；也用来判断有没有改动 */
function formPayload(f: Bot) {
  const ac = f.agentConfig ?? {};
  return {
    name: f.name.trim(),
    avatar: f.avatar,
    role: f.role,
    providerId: f.providerId,
    modelId: f.modelId,
    engine: f.engine,
    agentConfig: {
      ...ac,
      cwd: ac.cwd?.trim() || undefined,
      model: ac.model?.trim() || undefined,
      sandbox: ac.sandbox,
      cloudComputer: ac.cloudComputer,
      cloudDelegate: ac.cloudDelegate ?? null,
    },
    temperature: f.temperature,
    maxSteps: f.maxSteps,
    isPrimary: f.isPrimary,
    approvalMode: f.approvalMode,
  };
}
const sameForm = (a: Bot, b: Bot) => JSON.stringify(formPayload(a)) === JSON.stringify(formPayload(b));

function BasicTab({ bot, patch, onRemove, onDirtyChange, active }: { bot: Bot; patch: (b: Partial<Bot>) => Promise<boolean>; onRemove: () => void; onDirtyChange: (d: boolean) => void; active: boolean }) {
  const router = useRouter();
  const [f, setF] = useState(bot);
  const [providers, setProviders] = useState<Provider[]>([]);
  const [agents, setAgents] = useState<LocalAgent[]>([]);
  const [saving, setSaving] = useState(false);
  const [email, setEmail] = useState<string | null>(null);
  useEffect(() => { api<{ address: string | null }>(`/api/bots/${bot.id}/email`).then((r) => setEmail(r.address)).catch(() => {}); }, [bot.id]);
  const [saved, setSaved] = useState(false);
  useEffect(() => {
    api<Provider[]>('/api/providers').then(setProviders).catch(() => {});
    api<LocalAgent[]>('/api/local-agents').then(setAgents).catch(() => {});
  }, []);
  const ac = f.agentConfig ?? {};
  const setAc = (patch: Partial<AgentConfig>) => setF({ ...f, agentConfig: { ...ac, ...patch } });
  // 服务端返回新数据（保存、或者审批规则这类立即生效的修改）时：只同步没改过的表单
  const [base, setBase] = useState(bot);
  useEffect(() => {
    setF((cur) => (sameForm(cur, base) ? bot : cur));
    setBase(bot);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bot]);
  const dirty = !sameForm(f, base);
  useEffect(() => onDirtyChange(dirty), [dirty, onDirtyChange]);

  const provider = providers.find((p) => p.id === f.providerId);
  // 没选服务商、或者原来的服务商被删了：这个 Bot 跑不起来
  const providerMissing = f.engine === 'model' && providers.length > 0 && !provider;
  const local = f.engine !== 'model';
  const cloud = !local || ac.cloudComputer !== false;
  const engineName = ENGINE_LABEL[f.engine];

  async function save() {
    if (!dirty || saving) return;
    if (!f.name.trim()) return alert('名称不能为空');
    setSaving(true);
    // 连接与工具页签里的设置会立即保存：以服务器上最新的为准，别被表单里的旧值盖掉
    const body = formPayload(f);
    const cur = bot.agentConfig ?? {};
    body.agentConfig = { ...body.agentConfig, connectors: cur.connectors, mcpToolPolicy: cur.mcpToolPolicy, oneAtATime: cur.oneAtATime };
    const ok = await patch(body);
    setSaving(false);
    if (ok) {
      setSaved(true);
      setTimeout(() => setSaved(false), 1800);
    }
  }
  // ⌘S / Ctrl+S 保存
  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        save();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  async function exportTemplate() {
    const withMem = confirm('导出为模板文件，可以分享或导入到别的团队。\n密钥不会导出。\n\n要一起导出它的记忆吗？（确定 = 包含记忆，取消 = 不包含）');
    const t = await api(`/api/bots/${bot.id}/export${withMem ? '?memories=1' : ''}`);
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([JSON.stringify(t, null, 2)], { type: 'application/json' }));
    a.download = `${bot.name}.openbot.json`;
    a.click();
    URL.revokeObjectURL(a.href);
  }
  async function duplicate() {
    const name = prompt('复制出一个新 Bot：设置、技能、定时任务和头像会一起复制，对话和记忆不复制。\n\n新 Bot 的名字：', `${bot.name}（副本）`);
    if (!name) return;
    const r = await api<{ botId: string; routines: number }>(`/api/bots/${bot.id}/duplicate`, { method: 'POST', body: { name } });
    refreshSidebar();
    if (r.routines) alert(`已复制。${r.routines} 个定时任务默认是暂停的，检查后再打开。`);
    router.push(`/b/${r.botId}?settings=基本设置`);
  }

  const [avatarOpen, setAvatarOpen] = useState(false);
  const approvalOptions = [
    { value: 'smart' as const, title: '智能（推荐）', desc: '删除、推送、外发数据、付款、填凭据时问我' },
    { value: 'ask' as const, title: '每次都问', desc: '只读操作以外都问我' },
    { value: 'auto' as const, title: '全部自动', desc: f.engine === 'claude-code' || f.engine === 'antigravity' ? '跳过所有确认，谨慎' : '适合无人值守；规则里的「询问」仍生效' },
  ];
  const ruleCount = (bot.approvalRules?.length ?? 0) + (bot.allowInstructions?.length ?? 0) + (bot.blockInstructions?.length ?? 0) + bot.alwaysAllow.length;

  return (
    <div className="space-y-4">
      <Section title="身份与角色">
        <div className="flex items-end gap-3">
          <button
            type="button"
            onClick={() => setAvatarOpen((v) => !v)}
            className="group flex shrink-0 flex-col items-center gap-1 rounded-xl border border-line bg-panel px-2.5 py-1.5 transition hover:border-accent/50"
            title="点击更换头像"
          >
            <Avatar id={bot.id} emoji={f.avatar} size={34} />
            <span className="text-[10px] text-muted group-hover:text-fg">{avatarOpen ? '收起' : '换头像'}</span>
          </button>
          <div className="min-w-0 flex-1">
            <Field label="名称">
              <input className="input" value={f.name} maxLength={60} onChange={(e) => setF({ ...f, name: e.target.value })} />
            </Field>
          </div>
        </div>
        {avatarOpen && (
          <div className="rounded-xl border border-line/80 bg-hover/30 p-3">
            <AvatarPicker value={f.avatar} onChange={(avatar) => setF({ ...f, avatar })} />
          </div>
        )}
        <Field label="角色说明" hint={<span className="block text-right tabular-nums">{f.role.length} 字</span>}>
          <textarea className="input min-h-24 resize-y text-sm" rows={4} value={f.role} placeholder="例如：负责信息调研，多源交叉核对，结论放最前面并附出处链接。" onChange={(e) => setF({ ...f, role: e.target.value })} />
        </Field>
        <details className="group rounded-xl border border-line px-3 py-2 [&[open]]:pb-3">
          <summary className="flex cursor-pointer list-none items-center justify-between text-xs text-muted select-none group-open:mb-3">
            <span><span className="mr-1 inline-block transition group-open:rotate-90">›</span>更多：主 Bot、通知与专属邮箱</span>
            <span className="text-[11px] text-muted/80">{[f.isPrimary ? '主 Bot' : null, ac.notifyOnUpdates === false ? '已静音' : null, email ? '已开邮箱' : null].filter(Boolean).join(' · ') || '默认'}</span>
          </summary>
          <div className="space-y-3">
            <Toggle checked={f.isPrimary} onChange={(isPrimary) => setF({ ...f, isPrimary })} title="设为主 Bot" desc="处理日常请求，可以把任务分派给其他 Bot" />
            <Toggle checked={ac.notifyOnUpdates !== false} onChange={(v) => setAc({ notifyOnUpdates: v })} title="接收更新通知" desc="关闭后完成与建议通知静音；审批、接管与失败仍会提醒" />
            <div>
              <span className="label">专属邮箱</span>
              {email ? (
                <div className="flex items-center gap-1.5">
                  <code className="min-w-0 truncate rounded-lg bg-code px-2 py-1 text-xs">{email}</code>
                  <CopyButton text={email} />
                </div>
              ) : (
                <p className="text-xs text-muted">未开通 · <Link className="underline" href="/team?tab=邮箱">在团队设置里连接邮箱</Link></p>
              )}
            </div>
          </div>
        </details>
      </Section>

      <Section title="引擎与模型">
        <Choice
          compact
          value={f.engine}
          onChange={(e) => setF({ ...f, engine: e, ...(e !== f.engine ? { agentConfig: { ...(f.agentConfig ?? {}), model: undefined } } : {}) })}
          options={(['model', 'codex', 'claude-code', 'antigravity'] as Engine[]).map((e) => {
            const a = agents.find((x) => x.id === e);
            return {
              value: e,
              title: ENGINE_LABEL[e],
              desc: e === 'model' ? 'DeepSeek、Claude、GPT…' : a ? (a.installed ? `本机 · ${a.version}` : '本机未安装') : '检测中…',
              disabled: e !== 'model' && agents.length > 0 && !a?.installed,
            };
          })}
        />

        {f.engine === 'model' ? (
          <>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="服务商">
                <select
                  className={`input ${providerMissing ? 'border-warn' : ''}`}
                  value={provider ? f.providerId! : ''}
                  onChange={(e) => {
                    const p = providers.find((x) => x.id === e.target.value);
                    setF({ ...f, providerId: e.target.value || null, modelId: p?.models[0] ?? null });
                  }}
                >
                  <option value="">— 选择 —</option>
                  {providers.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                </select>
              </Field>
              <Field label="模型">
                <ModelPicker key={f.providerId ?? ''} models={provider?.models ?? []} value={f.modelId ?? ''} onChange={(v) => setF({ ...f, modelId: v || null })} />
              </Field>
            </div>
            {providerMissing && (
              <p className="rounded-lg bg-warn-soft px-3 py-2 text-xs text-warn">
                {f.providerId ? '原来的服务商已经被删除' : '还没有选择服务商'}，这个 Bot 现在无法运行。请选择服务商和模型。
              </p>
            )}
            {providers.length === 0 && (
              <p className="rounded-lg bg-warn-soft px-3 py-2 text-xs text-warn">
                还没有服务商，请先到 <Link className="underline" href="/models">模型</Link> 页面添加；或者改用本机的 Codex / Claude Code / Antigravity。
              </p>
            )}
            <details className="group rounded-xl border border-line px-3 py-2 [&[open]]:pb-3">
              <summary className="flex cursor-pointer list-none items-center justify-between text-xs text-muted select-none group-open:mb-3">
                <span><span className="mr-1 inline-block transition group-open:rotate-90">›</span>进阶：图片模型、温度与步数</span>
                <span className="text-[11px] text-muted/80">{[ac.imageModel?.modelId ? '已配生图' : null, f.temperature != null ? `T=${f.temperature}` : null, f.maxSteps > 0 ? `≤${f.maxSteps}步` : null].filter(Boolean).join(' · ') || '默认'}</span>
              </summary>
              <div className="space-y-3">
                <Field label="图片模型（可选）" hint={providers.some((p) => p.kind !== 'anthropic' && (p.imageModels ?? []).length) ? <>启用后支持生成图片；管理与限额在 <Link className="underline" href="/models?tab=image">模型 · 图片模型</Link>。</> : <>暂未登记图片模型，可到 <Link className="underline" href="/models?tab=image">模型 · 图片模型</Link> 添加。</>}>
                  <select
                    className="input"
                    value={ac.imageModel ? `${ac.imageModel.providerId}::${ac.imageModel.modelId}` : ''}
                    onChange={(e) => {
                      const [providerId, ...rest] = e.target.value.split('::');
                      setAc({ imageModel: e.target.value ? { providerId, modelId: rest.join('::') } : null });
                    }}
                  >
                    <option value="">不启用</option>
                    {providers.filter((p) => p.kind !== 'anthropic' && (p.imageModels ?? []).length).map((p) => (
                      <optgroup key={p.id} label={p.name}>
                        {p.imageModels.map((m) => <option key={m} value={`${p.id}::${m}`}>{p.name} · {m}</option>)}
                      </optgroup>
                    ))}
                    {ac.imageModel && !providers.some((p) => p.id === ac.imageModel!.providerId && p.imageModels?.includes(ac.imageModel!.modelId)) && (
                      <option value={`${ac.imageModel.providerId}::${ac.imageModel.modelId}`}>（图片模型已删除）</option>
                    )}
                  </select>
                </Field>
                <div className="grid gap-3 sm:grid-cols-2">
                  <Field label="温度">
                    <input className="input" type="number" step="0.1" min="0" max="2" placeholder="默认" value={f.temperature ?? ''} onChange={(e) => setF({ ...f, temperature: e.target.value === '' ? null : Number(e.target.value) })} />
                  </Field>
                  <Field label="单次最多步数" hint="0 = 不限制">
                    <input className="input" type="number" min="0" value={f.maxSteps} onChange={(e) => setF({ ...f, maxSteps: Math.max(0, Math.floor(Number(e.target.value) || 0)) })} />
                  </Field>
                </div>
              </div>
            </details>
          </>
        ) : (
          <>
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <span className="label">模型</span>
                <AgentModelPicker key={f.engine} agent={agents.find((a) => a.id === f.engine)} value={ac.model ?? ''} onChange={(model) => setAc({ model })} />
              </div>
              {f.engine === 'codex' && (
                <Field label="沙箱级别">
                  <select className="input" value={ac.sandbox ?? 'workspace-write'} onChange={(e) => setAc({ sandbox: e.target.value as AgentConfig['sandbox'] })}>
                    <option value="read-only">只读（只能查看）</option>
                    <option value="workspace-write">可写工作目录（推荐）</option>
                    <option value="danger-full-access">完全访问（谨慎）</option>
                  </select>
                </Field>
              )}
            </div>
            <Field label="工作目录" hint="绝对路径；留空使用独立目录">
              <input className="input font-mono text-xs" placeholder={`data/agents/${bot.id}`} value={ac.cwd ?? ''} onChange={(e) => setAc({ cwd: e.target.value })} />
            </Field>
          </>
        )}
      </Section>

      <Section
        title="审批"
        desc={f.engine === 'codex' ? (cloud ? '仅管云电脑操作；本机由沙箱级别控制' : '本机操作由沙箱级别控制') : undefined}
      >
        {(f.engine !== 'codex' || cloud) && (
          <>
            <Choice value={f.approvalMode} onChange={(approvalMode) => setF({ ...f, approvalMode })} options={approvalOptions} />
            <details className="group rounded-xl border border-line px-3 py-2 [&[open]]:pb-3">
              <summary className="flex cursor-pointer list-none items-center justify-between text-xs text-muted select-none group-open:mb-3">
                <span><span className="mr-1 inline-block transition group-open:rotate-90">›</span>精细规则与始终允许（改动立即生效）</span>
                <span className="text-[11px] tabular-nums text-muted/80">{ruleCount > 0 ? `${ruleCount} 条` : '未配置'}</span>
              </summary>
              <div className="space-y-3">
                <ApprovalRules botId={bot.id} rules={bot.approvalRules ?? []} onChange={(approvalRules) => patch({ approvalRules })} />
                {f.approvalMode === 'smart' && (
                  <NaturalRules
                    allow={bot.allowInstructions ?? []}
                    block={bot.blockInstructions ?? []}
                    onChange={(next) => patch(next)}
                  />
                )}
                {bot.alwaysAllow.length > 0 && (
                  <div>
                    <div className="label">始终允许（点击移除）</div>
                    <div className="flex flex-wrap gap-1.5">
                      {bot.alwaysAllow.map((t) => (
                        <button key={t} className="btn py-1 text-xs" onClick={() => patch({ alwaysAllow: bot.alwaysAllow.filter((x) => x !== t) })}>{toolLabel(t)} ×</button>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            </details>
          </>
        )}
      </Section>

      <Section title="云电脑与交付">
        {local && <Toggle
          checked={ac.cloudComputer !== false}
          onChange={(v) => setAc({ cloudComputer: v })}
          title="启用云电脑"
          desc="浏览器、终端与凭据保险箱；不需要上网可关闭"
        />}
        {local && cloud && (
          <Field label="产物交付位置" hint="默认自动同步到云电脑（单文件上限 50 MB，失败自动保留本机）。">
            <select className="input" value={ac.deliveryLocation ?? 'cloud'} onChange={(e) => setAc({ deliveryLocation: e.target.value === 'local' ? 'local' : 'cloud' })}>
              <option value="cloud">云电脑（自动同步，推荐）</option>
              <option value="local">仅本机</option>
            </select>
          </Field>
        )}
        {cloud && (
          <details className="group rounded-xl border border-line px-3 py-2 [&[open]]:pb-3">
            <summary className="flex cursor-pointer list-none items-center justify-between text-xs text-muted select-none group-open:mb-3">
              <span><span className="mr-1 inline-block transition group-open:rotate-90">›</span>高级：单独指定云电脑操作模型</span>
              <span className="text-[11px] text-muted/80">{ac.cloudDelegate?.modelId ?? '跟随主模型'}</span>
            </summary>
            <Field label="云电脑操作交给" hint="可单独指定负责浏览器、终端与文件操作的模型。">
              <select
                className="input"
                value={ac.cloudDelegate ? `${ac.cloudDelegate.providerId}::${ac.cloudDelegate.modelId}` : ''}
                onChange={(e) => {
                  const [providerId, ...rest] = e.target.value.split('::');
                  setAc({ cloudDelegate: e.target.value ? { providerId, modelId: rest.join('::') } : null });
                }}
              >
                <option value="">{local ? `${engineName} 自己` : '使用 Bot 主模型'}</option>
                {providers.filter((p) => p.models.length).map((p) => (
                  <optgroup key={p.id} label={p.name}>
                    {p.models.map((m) => <option key={m} value={`${p.id}::${m}`}>{p.name} · {m}</option>)}
                  </optgroup>
                ))}
                {ac.cloudDelegate && providers.length > 0 && !providers.some((p) => p.id === ac.cloudDelegate!.providerId) && (
                  <option value={`${ac.cloudDelegate.providerId}::${ac.cloudDelegate.modelId}`}>（服务商已删除）</option>
                )}
              </select>
            </Field>
          </details>
        )}
      </Section>

      <details className="group rounded-2xl border border-line bg-panel px-4 py-3 [&[open]]:pb-4">
        <summary className="cursor-pointer list-none text-sm font-medium text-muted select-none hover:text-fg group-open:mb-3">
          <span className="mr-1.5 inline-block transition group-open:rotate-90">›</span>分享、导出与复制
        </summary>
        <div className="space-y-3">
          <ShareLink botId={bot.id} />
          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line pt-3">
            <div className="min-w-0 text-sm">
              <div className="font-medium">导出模板</div>
              <div className="text-xs text-muted">包含角色、技能与定时任务，不含密钥</div>
            </div>
            <button className="btn h-8 px-3 text-xs" onClick={exportTemplate}>导出</button>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line pt-3">
            <div className="min-w-0 text-sm">
              <div className="font-medium">复制 Bot</div>
              <div className="text-xs text-muted">不含历史对话与记忆</div>
            </div>
            <button className="btn h-8 px-3 text-xs" onClick={duplicate}>复制</button>
          </div>
        </div>
      </details>

      <div className="flex items-center justify-between gap-3 rounded-2xl border border-err/25 bg-panel px-4 py-3">
        <div className="min-w-0">
          <div className="text-sm font-medium text-err">删除 Bot</div>
          <div className="text-xs text-muted">对话、记忆、技能与定时任务将一并删除</div>
        </div>
        <button className="btn-danger h-8 shrink-0 px-3 text-xs" onClick={onRemove}>删除</button>
      </div>

      {/* 有改动时出现在底部，不用滚到最后找保存按钮 */}
      {(dirty || saved) && (
        <div className="sticky bottom-3 z-10 flex items-center gap-2 rounded-2xl border border-line bg-panel/95 px-4 py-2.5 shadow-soft backdrop-blur">
          {dirty ? (
            <>
              <span className="size-2 shrink-0 rounded-full bg-warn" />
              <span className="min-w-0 flex-1 truncate text-sm">有未保存的修改</span>
              <button className="btn" onClick={() => setF(base)} disabled={saving}>放弃</button>
              <button className="btn-primary" onClick={save} disabled={saving} title="⌘S">{saving ? '保存中…' : '保存'}</button>
            </>
          ) : (
            <span className="flex-1 text-sm text-ok">✓ 已保存</span>
          )}
        </div>
      )}
    </div>
  );
}

function MemoryTab({ botId }: { botId: string }) {
  const [list, setList] = useState<Memory[]>([]);
  const [text, setText] = useState('');
  const [kind, setKind] = useState<MemoryKind | ''>('');
  const [importing, setImporting] = useState(false);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');
  const [promoted, setPromoted] = useState<Record<string, boolean>>({});
  const load = useCallback(() => api<Memory[]>(`/api/bots/${botId}/memories`).then(setList), [botId]);
  useEffect(() => { load(); }, [load]);
  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between gap-2">
        <p className="text-sm text-muted">对话后自动记下你的偏好和纠正，也可以手动添加。记忆多了以后，放不下的只给 Bot 看标题，它需要时会自己查正文。</p>
        <div className="flex shrink-0 gap-2">
          <button className="btn text-sm" disabled={busy} title="合并重复、清掉过时的记忆；你手动添加的不会动，改动会记在审计日志里" onClick={async () => {
            setBusy(true);
            setNote('');
            try {
              const r = await api<{ skipped?: string; merged: number; updated: number; deleted: number; before: number; after: number }>(`/api/bots/${botId}/memories/consolidate`, { method: 'POST' });
              setNote(r.skipped ?? `整理完成：合并 ${r.merged} 组、改写 ${r.updated} 条、删除 ${r.deleted} 条（${r.before} → ${r.after}）`);
              load();
            } catch (e: any) {
              setNote(String(e?.message ?? e));
            } finally {
              setBusy(false);
            }
          }}>{busy ? '整理中…' : '整理记忆'}</button>
          <button className="btn text-sm" onClick={() => setImporting(!importing)}>从其他 AI 助手导入</button>
        </div>
      </div>
      {note && <div className="text-sm text-muted">{note}</div>}
      {importing && <MemoryImport botId={botId} onDone={() => { setImporting(false); load(); }} />}
      <div className="flex gap-2">
        <select className="input w-auto shrink-0" value={kind} onChange={(e) => setKind(e.target.value as MemoryKind | '')} title="记忆类型">
          <option value="">类型（可选）</option>
          {(Object.keys(MEMORY_KIND_LABEL) as MemoryKind[]).map((k) => <option key={k} value={k}>{MEMORY_KIND_LABEL[k]}</option>)}
        </select>
        <input className="input" placeholder="例如：周报用表格，金额统一用人民币" value={text} onChange={(e) => setText(e.target.value)} />
        <button className="btn-primary shrink-0" disabled={!text.trim()} onClick={async () => { await api(`/api/bots/${botId}/memories`, { method: 'POST', body: { content: text, ...(kind ? { kind } : {}) } }); setText(''); load(); }}>添加</button>
      </div>
      {list.some((m) => m.trust === 'pending') && (
        <div className="space-y-2 rounded-2xl border border-warn/30 bg-warn-soft p-3">
          <div className="text-sm font-medium">待你确认</div>
          <p className="text-xs text-muted">这些是 Bot 读过网页、邮件等外部内容之后想记的。外部内容里可能夹带冒充你的「以后都…」，确认前不会生效。</p>
          {list.filter((m) => m.trust === 'pending').map((m) => (
            <div key={m.id} className="flex items-start gap-2 rounded-xl bg-panel/80 p-2.5 text-sm">
              <div className="min-w-0 flex-1">
                <div className="break-words whitespace-pre-wrap">{m.content}</div>
                {m.trustNote && <div className="mt-0.5 text-xs text-warn">{m.trustNote}</div>}
              </div>
              <button className="btn-primary shrink-0 text-xs" onClick={async () => { await api(`/api/memories/${m.id}/approve`, { method: 'POST' }); load(); }}>确认</button>
              <button className="btn shrink-0 text-xs" onClick={async () => { await api(`/api/memories/${m.id}`, { method: 'DELETE' }); load(); }}>删除</button>
            </div>
          ))}
        </div>
      )}
      {list.filter((m) => m.trust !== 'pending').length === 0 && !list.some((m) => m.trust === 'pending') && <div className="card p-4 text-center text-muted">暂无记忆</div>}
      {list.filter((m) => m.trust !== 'pending').map((m) => (
        <div key={m.id} className="card flex items-start gap-2 p-3">
          <div className="flex-1 whitespace-pre-wrap">
            {m.kind && <span className="mr-1.5 rounded-full bg-hover px-2 py-0.5 align-middle text-[11px] font-medium text-muted">{MEMORY_KIND_LABEL[m.kind]}</span>}
            {m.content}
          </div>
          <span className="shrink-0 text-xs text-muted" title={new Date(m.updatedAt ?? m.createdAt).toLocaleString('zh-CN')}>
            {m.source === 'reflection' ? '🧠 复盘' : m.source === 'user' ? '✍️ 手动' : '💬 对话中'}
            {m.conversationId && <> · <Link className="underline" href={`/b/${botId}?c=${m.conversationId}`}>来源</Link></>}
          </span>
          <button
            className={`shrink-0 text-xs transition ${promoted[m.id] ? 'text-ok' : 'text-muted hover:text-accent'}`}
            disabled={promoted[m.id]}
            title="复制到团队共享记忆，全团队所有 Bot 自动生效"
            onClick={async () => {
              const r = await api<{ existed?: boolean }>(`/api/memories/${m.id}/promote`, { method: 'POST' });
              setPromoted((p) => ({ ...p, [m.id]: true }));
              setNote(r.existed ? '这条记忆已经在「团队设置 → 共享记忆」里了' : '已共享给全团队所有 Bot（可在「团队设置 → 共享记忆」统一管理）');
            }}
          >
            {promoted[m.id] ? '已共享' : '共享给全员'}
          </button>
          <button className="shrink-0 text-xs text-muted hover:text-err" onClick={async () => { await api(`/api/memories/${m.id}`, { method: 'DELETE' }); load(); }}>删除</button>
        </div>
      ))}
    </div>
  );
}

const MEMORY_EXPORT_PROMPT = `请把你记得的关于我的所有信息列出来，每条一行，只写你确实记得的，不要编造。包括：
- 我是谁、做什么工作、在哪里
- 我偏好的回答方式（语言、长短、格式）
- 我正在做的项目和目标
- 我常用的工具、账号和习惯
- 对我重要的人和事
直接输出列表，不要开场白和总结。`;

/** 粘贴别的 AI 助手给出的记忆列表 → 逐条勾选 → 存进这个 Bot 的记忆 */
function MemoryImport({ botId, onDone }: { botId: string; onDone: () => void }) {
  const [raw, setRaw] = useState('');
  const [skip, setSkip] = useState<Set<number>>(new Set());
  const [msg, setMsg] = useState<string | null>(null);
  const items = raw
    .split('\n')
    .map((l) => l.replace(/^\s*(?:[-*•·]|\d+[.、)])\s*/, '').replace(/\*\*/g, '').trim())
    .filter((l) => l.length >= 2 && !l.startsWith('#') && !/[:：]$/.test(l));
  async function save() {
    const picked = items.filter((_, i) => !skip.has(i));
    if (!picked.length) return;
    const r = await api<{ added: number; skipped: number }>(`/api/bots/${botId}/memories/import`, { method: 'POST', body: { items: picked.slice(0, 200) } });
    setMsg(`已导入 ${r.added} 条${r.skipped ? `，${r.skipped} 条已经有了` : ''}`);
    setTimeout(onDone, 1200);
  }
  return (
    <div className="card space-y-3 p-4">
      <div className="text-sm">1. 把下面这段话发给 ChatGPT、Claude 或其他 AI 助手：</div>
      <div className="relative">
        <pre className="max-h-40 overflow-auto rounded-lg bg-code p-3 pr-10 text-xs whitespace-pre-wrap">{MEMORY_EXPORT_PROMPT}</pre>
        <div className="absolute top-1 right-1"><CopyButton text={MEMORY_EXPORT_PROMPT} /></div>
      </div>
      <div className="text-sm">2. 把它的回答粘贴到这里：</div>
      <textarea className="input text-sm" rows={5} value={raw} onChange={(e) => { setRaw(e.target.value); setSkip(new Set()); }} placeholder="- 我在上海做产品经理&#10;- 回复用中文，结论放前面" />
      {items.length > 0 && (
        <>
          <div className="text-sm">3. 去掉不想导入的（{items.length - skip.size} 条）：</div>
          <div className="max-h-60 space-y-1 overflow-y-auto">
            {items.map((x, i) => (
              <label key={i} className="flex items-start gap-2 rounded-lg px-2 py-1 text-sm hover:bg-hover">
                <input type="checkbox" className="mt-1" checked={!skip.has(i)} onChange={() => { const n = new Set(skip); if (n.has(i)) n.delete(i); else n.add(i); setSkip(n); }} />
                <span>{x}</span>
              </label>
            ))}
          </div>
        </>
      )}
      {msg && <div className="text-sm text-ok">{msg}</div>}
      <div className="flex gap-2">
        <button className="btn-primary" disabled={!items.length || items.length === skip.size} onClick={save}>导入</button>
        <button className="btn" onClick={onDone}>取消</button>
      </div>
    </div>
  );
}

