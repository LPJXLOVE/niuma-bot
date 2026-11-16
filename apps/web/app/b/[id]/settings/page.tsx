'use client';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useCallback, useEffect, useState } from 'react';
import { Avatar, AvatarPicker } from '@/components/avatar';
import { ApprovalRules } from '@/components/approval-rules';
import { PageHeader } from '@/components/shell';
import { AgentModelPicker } from '@/components/agent-model-picker';
import { Choice, Field, Section, Toggle } from '@/components/settings-ui';
import { RoutinesTab } from '@/components/routines';
import { CopyButton } from '@/components/tool-card';
import { API_URL, api, botSubtitle, ENGINE_LABEL, refreshSidebar, toolLabel, type AgentConfig, type Bot, type Engine, type LocalAgent, type Memory, type Provider, type Routine, type Skill } from '@/lib/api';

const TABS = ['基本设置', '记忆', '技能', '定时任务', 'MCP 工具'] as const;
type Tab = (typeof TABS)[number];

export default function BotDetailPage() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const [bot, setBot] = useState<Bot | null>(null);
  const [tab, setTab] = useState<Tab>('基本设置');
  // ?tab=记忆 之类：从侧栏右键菜单直接跳到某个页签
  useEffect(() => {
    const t = new URLSearchParams(window.location.search).get('tab');
    if (t && (TABS as readonly string[]).includes(t)) setTab(t as Tab);
  }, [id]);
  const [error, setError] = useState<string | null>(null);
  const [dirty, setDirty] = useState(false);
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
    if (!confirm(`删除「${bot?.name}」？它的对话、记忆、技能和定时任务都会删除，无法恢复。`)) return;
    await api(`/api/bots/${id}`, { method: 'DELETE' });
    setDirty(false);
    refreshSidebar();
    router.push('/');
  }

  if (!bot) return <div className="p-6 text-muted">{error ?? '加载中…'}</div>;
  const count = (t: Tab) => (t === 'MCP 工具' ? bot.mcpServers?.length : counts[t]);

  return (
    <div className="flex h-full min-h-0 flex-col">
      <PageHeader back={`/b/${bot.id}`} title="Bot 设置" right={<Link href={`/b/${bot.id}`} className="btn">返回对话</Link>} />
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-2xl space-y-5 px-4 pt-6 pb-4">
          <div className="flex items-center gap-3">
            <Avatar id={bot.id} emoji={bot.avatar} size={52} />
            <div className="min-w-0">
              <h1 className="truncate text-lg font-semibold">{bot.name}</h1>
              <div className="truncate text-xs text-muted">
                {ENGINE_LABEL[bot.engine]}
                {botSubtitle(bot) !== ENGINE_LABEL[bot.engine] && <> · <span className="font-mono">{botSubtitle(bot)}</span></>}
                {bot.isPrimary && <span className="ml-1.5 rounded-full bg-accent-soft px-1.5 py-0.5 text-[10px] font-medium text-accent">主 Bot</span>}
              </div>
            </div>
          </div>
          <div className="-mx-4 overflow-x-auto px-4">
            <div className="flex w-fit gap-1 rounded-full bg-hover p-1">
              {TABS.map((t) => (
                <button
                  key={t}
                  onClick={() => setTab(t)}
                  className={`flex shrink-0 items-center gap-1.5 rounded-full px-3.5 py-1.5 text-sm transition ${tab === t ? 'bg-panel font-medium shadow-soft' : 'text-muted hover:text-fg'}`}
                >
                  {t}
                  {t === '基本设置' && dirty && <span className="size-1.5 rounded-full bg-warn" title="有未保存的修改" />}
                  {!!count(t) && <span className="rounded-full bg-fg/8 px-1.5 text-[11px] tabular-nums text-muted">{count(t)}</span>}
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
          {tab === 'MCP 工具' && <McpTab bot={bot} patch={patch} />}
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
      cwd: ac.cwd?.trim() || undefined,
      model: ac.model?.trim() || undefined,
      sandbox: ac.sandbox,
      cloudComputer: ac.cloudComputer,
      cloudDelegate: ac.cloudDelegate ?? null,
      connectors: ac.connectors ?? null,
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
  const [connectors, setConnectors] = useState<{ id: string; name: string; status: string }[] | null>(null);
  useEffect(() => { api<{ connectors: { id: string; name: string; status: string }[] }>('/api/connectors').then((r) => setConnectors(r.connectors.filter((c) => c.status === 'connected'))).catch(() => setConnectors([])); }, []);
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
  const cloud = local && ac.cloudComputer !== false;
  const engineName = ENGINE_LABEL[f.engine];

  async function save() {
    if (!dirty || saving) return;
    if (!f.name.trim()) return alert('名称不能为空');
    setSaving(true);
    const ok = await patch(formPayload(f));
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
    router.push(`/b/${r.botId}/settings`);
  }

  const approvalOptions = [
    { value: 'smart' as const, title: '智能（推荐）', desc: '删除、推送、外发数据、付款、填凭据时问我' },
    { value: 'ask' as const, title: '每次都问', desc: '只读操作以外都问我' },
    { value: 'auto' as const, title: '全部自动', desc: f.engine === 'claude-code' ? '跳过所有确认，谨慎' : '适合无人值守；规则里的「询问」仍生效' },
  ];

  return (
    <div className="space-y-4">
      <Section title="身份">
        <Field label="名称">
          <input className="input" value={f.name} maxLength={60} onChange={(e) => setF({ ...f, name: e.target.value })} />
        </Field>
        <div>
          <span className="label">头像</span>
          <AvatarPicker value={f.avatar} onChange={(avatar) => setF({ ...f, avatar })} />
        </div>
        <Field label="角色说明" hint={<span className="block text-right tabular-nums">{f.role.length} 字</span>}>
          <textarea className="input min-h-28 resize-y" rows={5} value={f.role} placeholder="例如：你负责信息调研。用浏览器查多个来源，交叉核对，结论放最前面并附上链接。" onChange={(e) => setF({ ...f, role: e.target.value })} />
        </Field>
        <div>
          <span className="label">专属邮箱</span>
          {email ? (
            <div className="flex items-center gap-1.5">
              <code className="min-w-0 truncate rounded-lg bg-code px-2 py-1 text-sm">{email}</code>
              <CopyButton text={email} />
            </div>
          ) : (
            <p className="text-xs text-muted">未开通 · <Link className="underline" href="/team?tab=邮箱">在团队设置里连接邮箱</Link></p>
          )}
        </div>
        <Toggle checked={f.isPrimary} onChange={(isPrimary) => setF({ ...f, isPrimary })} title="设为主 Bot" desc="处理日常请求，可以把任务分派给其他 Bot" />
      </Section>

      <Section title="引擎">
        <Choice
          compact
          value={f.engine}
          onChange={(e) => setF({ ...f, engine: e, ...(e !== f.engine ? { agentConfig: { ...(f.agentConfig ?? {}), model: undefined } } : {}) })}
          options={(['model', 'codex', 'claude-code'] as Engine[]).map((e) => {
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
                <input className="input font-mono" placeholder="选择或输入模型名" list="model-options" value={f.modelId ?? ''} onChange={(e) => setF({ ...f, modelId: e.target.value || null })} />
                <datalist id="model-options">{provider?.models.map((m) => <option key={m} value={m} />)}</datalist>
              </Field>
            </div>
            {providerMissing && (
              <p className="rounded-lg bg-warn-soft px-3 py-2 text-xs text-warn">
                {f.providerId ? '原来的服务商已经被删除' : '还没有选择服务商'}，这个 Bot 现在无法运行。请选择服务商和模型。
              </p>
            )}
            {providers.length === 0 && (
              <p className="rounded-lg bg-warn-soft px-3 py-2 text-xs text-warn">
                还没有服务商，请先到 <Link className="underline" href="/models">模型</Link> 页面添加；或者改用本机的 Codex / Claude Code。
              </p>
            )}
            <details className="group rounded-xl border border-line px-3 py-2 [&[open]]:pb-3">
              <summary className="cursor-pointer list-none text-sm text-muted select-none group-open:mb-3">
                <span className="mr-1 inline-block transition group-open:rotate-90">›</span>高级：温度、最多步数
              </summary>
              <div className="grid gap-3 sm:grid-cols-2">
                <Field label="温度">
                  <input className="input" type="number" step="0.1" min="0" max="2" placeholder="默认" value={f.temperature ?? ''} onChange={(e) => setF({ ...f, temperature: e.target.value === '' ? null : Number(e.target.value) })} />
                </Field>
                <Field label="单次任务最多步数">
                  <input className="input" type="number" min="1" max="200" value={f.maxSteps} onChange={(e) => setF({ ...f, maxSteps: Number(e.target.value) || 30 })} />
                </Field>
              </div>
            </details>
          </>
        ) : (
          <>
            <Field label="工作目录" hint="绝对路径；留空用独立目录">
              <input className="input font-mono" placeholder={`data/agents/${bot.id}`} value={ac.cwd ?? ''} onChange={(e) => setAc({ cwd: e.target.value })} />
            </Field>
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
                    <option value="danger-full-access">完全访问（无沙箱，谨慎）</option>
                  </select>
                </Field>
              )}
            </div>
          </>
        )}
      </Section>

      {local && (
        <Section title="云电脑">
          <Toggle
            checked={ac.cloudComputer !== false}
            onChange={(v) => setAc({ cloudComputer: v })}
            title="可以使用云电脑"
            desc="浏览器、终端和保险箱；不需要上网可以关掉"
          />
          {cloud && (
            <Field
              label="云电脑上的操作交给"
              hint={
                <>
                  {ac.cloudDelegate ? `${engineName} 只拿回结果摘要：更省额度、更安全，但更慢` : '最快；网页内容直接进入它的上下文'}
                </>
              }
            >
              <select
                className="input"
                value={ac.cloudDelegate ? `${ac.cloudDelegate.providerId}::${ac.cloudDelegate.modelId}` : ''}
                onChange={(e) => {
                  const [providerId, ...rest] = e.target.value.split('::');
                  setAc({ cloudDelegate: e.target.value ? { providerId, modelId: rest.join('::') } : null });
                }}
              >
                <option value="">{engineName} 自己</option>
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
          )}
        </Section>
      )}

      {f.engine !== 'codex' && (
      <Section title="连接器">
        {!connectors?.length ? (
          <p className="text-xs text-muted">团队还没有连接器。到 <Link className="underline" href="/connectors">连接器</Link> 页面接入 Notion、Linear、GitHub 等应用。</p>
        ) : (
          <>
            <Toggle checked={ac.connectors == null} onChange={(all) => setAc({ connectors: all ? null : connectors.map((c) => c.id) })} title="使用团队的全部连接器" desc="包括以后新加的" />
            {ac.connectors != null && (
              <div className="flex flex-wrap gap-1.5">
                {connectors.map((c) => {
                  const on = ac.connectors!.includes(c.id);
                  return (
                    <button key={c.id} type="button" aria-pressed={on} onClick={() => setAc({ connectors: on ? ac.connectors!.filter((x) => x !== c.id) : [...ac.connectors!, c.id] })}
                      className={`rounded-full border px-3 py-1 text-sm transition ${on ? 'border-accent bg-accent-soft text-accent' : 'border-line hover:bg-hover'}`}>{c.name}</button>
                  );
                })}
              </div>
            )}
          </>
        )}
      </Section>
      )}

      <Section
        title="审批"
        desc={f.engine === 'codex' ? (cloud ? '只管云电脑上的操作；本机由沙箱级别控制' : '本机上的操作由沙箱级别控制') : undefined}
      >
        {(f.engine !== 'codex' || cloud) && (
          <>
            <Choice value={f.approvalMode} onChange={(approvalMode) => setF({ ...f, approvalMode })} options={approvalOptions} />
            <div className="border-t border-line pt-4">
              <ApprovalRules botId={bot.id} rules={bot.approvalRules ?? []} onChange={(approvalRules) => patch({ approvalRules })} />
            </div>
          </>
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
      </Section>

      <Section title="导出与复制">
        <ShareLink botId={bot.id} />
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0 text-sm">
            <div className="font-medium">导出模板</div>
            <div className="text-xs text-muted">角色、技能、定时任务，不含密钥</div>
          </div>
          <button className="btn" onClick={exportTemplate}>导出</button>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line pt-4">
          <div className="min-w-0 text-sm">
            <div className="font-medium">复制 Bot</div>
            <div className="text-xs text-muted">不含对话和记忆</div>
          </div>
          <button className="btn" onClick={duplicate}>复制</button>
        </div>
      </Section>

      <Section title="危险操作" tone="danger">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0 text-sm">
            <div className="font-medium">删除 Bot</div>
            <div className="text-xs text-muted">对话、记忆、技能和定时任务一并删除</div>
          </div>
          <button className="btn-danger" onClick={onRemove}>删除</button>
        </div>
      </Section>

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
  const [importing, setImporting] = useState(false);
  const load = useCallback(() => api<Memory[]>(`/api/bots/${botId}/memories`).then(setList), [botId]);
  useEffect(() => { load(); }, [load]);
  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between gap-2">
        <p className="text-sm text-muted">对话后自动记下你的偏好和纠正，也可以手动添加。</p>
        <button className="btn shrink-0 text-sm" onClick={() => setImporting(!importing)}>从其他 AI 助手导入</button>
      </div>
      {importing && <MemoryImport botId={botId} onDone={() => { setImporting(false); load(); }} />}
      <div className="flex gap-2">
        <input className="input" placeholder="例如：周报用表格，金额统一用人民币" value={text} onChange={(e) => setText(e.target.value)} />
        <button className="btn-primary shrink-0" disabled={!text.trim()} onClick={async () => { await api(`/api/bots/${botId}/memories`, { method: 'POST', body: { content: text } }); setText(''); load(); }}>添加</button>
      </div>
      {list.length === 0 && <div className="card p-4 text-center text-muted">暂无记忆</div>}
      {list.map((m) => (
        <div key={m.id} className="card flex items-start gap-2 p-3">
          <div className="flex-1 whitespace-pre-wrap">{m.content}</div>
          <span className="shrink-0 text-xs text-muted" title={new Date(m.updatedAt ?? m.createdAt).toLocaleString('zh-CN')}>
            {m.source === 'reflection' ? '🧠 复盘' : m.source === 'user' ? '✍️ 手动' : '💬 对话中'}
            {m.conversationId && <> · <Link className="underline" href={`/b/${botId}?c=${m.conversationId}`}>来源</Link></>}
          </span>
          <button className="text-muted hover:text-err" onClick={async () => { await api(`/api/memories/${m.id}`, { method: 'DELETE' }); load(); }}>删除</button>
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

function SkillsTab({ botId }: { botId: string }) {
  const [list, setList] = useState<Skill[]>([]);
  const [edit, setEdit] = useState<Partial<Skill> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(() => api<Skill[]>(`/api/bots/${botId}/skills`).then(setList), [botId]);
  useEffect(() => { load(); }, [load]);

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

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between gap-2">
        <p className="text-sm text-muted">可复用的操作说明，对话里输入 <code className="rounded bg-code px-1">/技能名</code> 调用。</p>
        <button className="btn-primary shrink-0" onClick={() => setEdit({ content: '## 输入\n\n## 步骤\n1. \n\n## 产出\n\n## 需要用户确认的操作\n' })}>＋ 新技能</button>
      </div>
      {edit && (
        <div className="card space-y-3 p-4">
          <div className="grid gap-3 sm:grid-cols-2">
            <label><span className="label">名称</span><input className="input font-mono" value={edit.name ?? ''} onChange={(e) => setEdit({ ...edit, name: e.target.value })} /></label>
            <label><span className="label">什么时候用</span><input className="input" value={edit.description ?? ''} onChange={(e) => setEdit({ ...edit, description: e.target.value })} /></label>
          </div>
          <label className="block"><span className="label">操作说明</span><textarea className="input font-mono text-xs" rows={12} value={edit.content ?? ''} onChange={(e) => setEdit({ ...edit, content: e.target.value })} /></label>
          {error && <div className="text-err">{error}</div>}
          <div className="flex gap-2"><button className="btn-primary" onClick={save} disabled={!edit.name || !edit.content}>保存</button><button className="btn" onClick={() => setEdit(null)}>取消</button></div>
        </div>
      )}
      {list.map((s) => (
        <div key={s.id} className="card flex items-center gap-2 p-3">
          <div className="min-w-0 flex-1"><span className="font-mono font-medium">/{s.name}</span> <span className="text-muted">{s.description}</span></div>
          <button className="btn text-xs" onClick={() => setEdit(s)}>编辑</button>
          <button className="btn-danger text-xs" onClick={async () => { if (confirm('删除技能？')) { await api(`/api/skills/${s.id}`, { method: 'DELETE' }); load(); } }}>删除</button>
        </div>
      ))}
      {list.length === 0 && !edit && <div className="card p-4 text-center text-muted">暂无技能</div>}
    </div>
  );
}

const MCP_EXAMPLE = `[
  {
    "name": "fetch",
    "type": "stdio",
    "command": "uvx",
    "args": ["mcp-server-fetch"]
  },
  {
    "name": "notion",
    "type": "http",
    "url": "https://mcp.example.com/mcp",
    "headers": { "Authorization": "Bearer xxx" }
  }
]`;

function McpTab({ bot, patch }: { bot: Bot; patch: (b: Partial<Bot>) => Promise<boolean> }) {
  const [text, setText] = useState(JSON.stringify(bot.mcpServers, null, 2));
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  async function save() {
    setError(null);
    let parsed;
    try { parsed = JSON.parse(text); } catch (e: any) { setError(`JSON 格式错误：${e.message}`); return; }
    if (await patch({ mcpServers: parsed })) { setSaved(true); setTimeout(() => setSaved(false), 1500); }
  }
  return (
    <div className="space-y-3">
      <p className="text-sm text-muted">接入 MCP 服务扩展工具，支持本地命令（stdio）和远程 HTTP。</p>
      <textarea className="input font-mono text-xs" rows={14} value={text} onChange={(e) => setText(e.target.value)} />
      {error && <div className="text-err">{error}</div>}
      <div className="flex items-center gap-2">
        <button className="btn-primary" onClick={save}>保存</button>
        <button className="btn" onClick={() => setText(MCP_EXAMPLE)}>填入示例</button>
        {saved && <span className="text-ok">已保存</span>}
      </div>
    </div>
  );
}
