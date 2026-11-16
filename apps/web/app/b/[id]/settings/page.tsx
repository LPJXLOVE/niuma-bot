'use client';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useCallback, useEffect, useState } from 'react';
import { Avatar, AvatarPicker } from '@/components/avatar';
import { ApprovalRules } from '@/components/approval-rules';
import { PageHeader } from '@/components/shell';
import { AgentModelPicker } from '@/components/agent-model-picker';
import { API_URL, api, botSubtitle, ENGINE_LABEL, refreshSidebar, toolLabel, type AgentConfig, type Bot, type Engine, type LocalAgent, type Memory, type Provider, type Routine, type Skill } from '@/lib/api';

const TABS = ['基本设置', '记忆', '技能', '定时任务', 'MCP 工具'] as const;
type Tab = (typeof TABS)[number];

export default function BotDetailPage() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const [bot, setBot] = useState<Bot | null>(null);
  const [tab, setTab] = useState<Tab>('基本设置');
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api<Bot>(`/api/bots/${id}`).then(setBot).catch((e) => setError(e.message));
  }, [id]);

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
    if (!confirm(`删除「${bot?.name}」？它的对话、记忆、技能和定时任务都会删除。`)) return;
    await api(`/api/bots/${id}`, { method: 'DELETE' });
    refreshSidebar();
    router.push('/');
  }

  if (!bot) return <div className="p-6 text-muted">{error ?? '加载中…'}</div>;

  return (
    <div className="flex h-full min-h-0 flex-col">
      <PageHeader
        back={`/b/${bot.id}`}
        title="Bot 设置"
        right={<Link href={`/b/${bot.id}`} className="btn">返回对话</Link>}
      />
      <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto max-w-2xl space-y-5 px-4 py-6">
        <div className="flex flex-col items-center gap-2 pb-2 text-center">
          <Avatar id={bot.id} emoji={bot.avatar} size={72} />
          <h1 className="text-xl font-semibold">{bot.name}</h1>
          <div className="font-mono text-xs text-muted">{botSubtitle(bot)}</div>
        </div>
        <div className="mx-auto flex w-fit max-w-full gap-1 overflow-x-auto rounded-full bg-hover p-1">
          {TABS.map((t) => (
            <button key={t} onClick={() => setTab(t)} className={`shrink-0 rounded-full px-3.5 py-1.5 text-sm transition ${tab === t ? 'bg-panel font-medium shadow-soft' : 'text-muted hover:text-fg'}`}>{t}</button>
          ))}
        </div>
        {error && <div className="text-err">{error}</div>}
        {tab === '基本设置' && <BasicTab bot={bot} patch={patch} onRemove={remove} />}
        {tab === '记忆' && <MemoryTab botId={bot.id} />}
        {tab === '技能' && <SkillsTab botId={bot.id} />}
        {tab === '定时任务' && <RoutinesTab botId={bot.id} />}
        {tab === 'MCP 工具' && <McpTab bot={bot} patch={patch} />}
      </div>
      </div>
    </div>
  );
}

function BasicTab({ bot, patch, onRemove }: { bot: Bot; patch: (b: Partial<Bot>) => Promise<boolean>; onRemove: () => void }) {
  const router = useRouter();
  const [f, setF] = useState(bot);
  const [providers, setProviders] = useState<Provider[]>([]);
  const [agents, setAgents] = useState<LocalAgent[]>([]);
  const [saved, setSaved] = useState(false);
  useEffect(() => {
    api<Provider[]>('/api/providers').then(setProviders).catch(() => {});
    api<LocalAgent[]>('/api/local-agents').then(setAgents).catch(() => {});
  }, []);
  const ac = f.agentConfig ?? {};
  const setAc = (patch: Partial<AgentConfig>) => setF({ ...f, agentConfig: { ...ac, ...patch } });
  useEffect(() => setF(bot), [bot]);
  const provider = providers.find((p) => p.id === f.providerId);

  async function save() {
    const ok = await patch({
      name: f.name, avatar: f.avatar, role: f.role, providerId: f.providerId, modelId: f.modelId, engine: f.engine,
      agentConfig: { cwd: ac.cwd?.trim() || undefined, model: ac.model?.trim() || undefined, sandbox: ac.sandbox, cloudComputer: ac.cloudComputer, cloudDelegate: ac.cloudDelegate ?? null },
      temperature: f.temperature, maxSteps: f.maxSteps, isPrimary: f.isPrimary, approvalMode: f.approvalMode,
    });
    if (ok) { setSaved(true); setTimeout(() => setSaved(false), 1500); }
  }

  return (
    <div className="card space-y-4 p-4">
      <label className="block"><span className="label">名称</span><input className="input" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></label>
      <div><span className="label">头像</span><AvatarPicker value={f.avatar} onChange={(avatar) => setF({ ...f, avatar })} /></div>
      <label className="block">
        <span className="label">角色说明（写清楚它负责什么、怎么做、有什么边界，会进入系统提示词）</span>
        <textarea className="input" rows={6} value={f.role} onChange={(e) => setF({ ...f, role: e.target.value })} />
      </label>

      <div className="rounded-xl border border-line p-3">
        <div className="mb-1 font-medium">⚙️ 引擎</div>
        <p className="mb-3 text-xs text-muted">选择由谁来干活：通过模型 API 运行 OpenBot 内置的智能体，或者直接驱动你电脑上已登录的 Codex / Claude Code（不需要配置服务商）。</p>
        <div className="grid gap-2 sm:grid-cols-3">
          {(['model', 'codex', 'claude-code'] as Engine[]).map((e) => {
            const a = agents.find((x) => x.id === e);
            const disabled = e !== 'model' && agents.length > 0 && !a?.installed;
            return (
              <button
                key={e}
                type="button"
                disabled={disabled}
                onClick={() => setF({ ...f, engine: e, ...(e !== f.engine ? { agentConfig: { ...(f.agentConfig ?? {}), model: undefined } } : {}) })}
                className={`rounded-xl border p-3 text-left transition disabled:cursor-not-allowed disabled:opacity-50 ${f.engine === e ? 'border-accent bg-accent-soft' : 'border-line hover:bg-hover'}`}
              >
                <div className="font-medium">{ENGINE_LABEL[e]}</div>
                <div className="mt-0.5 truncate text-xs text-muted">
                  {e === 'model' ? 'DeepSeek / Claude / GPT / Ollama…' : a ? (a.installed ? `本机 · ${a.version}` : '本机未安装') : '检测中…'}
                </div>
              </button>
            );
          })}
        </div>

        {f.engine === 'model' ? (
          <div className="mt-3 grid gap-3 sm:grid-cols-2">
            <label>
              <span className="label">服务商</span>
              <select className="input" value={f.providerId ?? ''} onChange={(e) => { const p = providers.find((x) => x.id === e.target.value); setF({ ...f, providerId: e.target.value || null, modelId: p?.models[0] ?? null }); }}>
                <option value="">— 选择 —</option>
                {providers.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select>
            </label>
            <label>
              <span className="label">模型（可从列表选，也可直接输入模型名）</span>
              <input className="input font-mono" list="model-options" value={f.modelId ?? ''} onChange={(e) => setF({ ...f, modelId: e.target.value || null })} />
              <datalist id="model-options">{provider?.models.map((m) => <option key={m} value={m} />)}</datalist>
            </label>
            <label>
              <span className="label">温度（留空用模型默认值）</span>
              <input className="input" type="number" step="0.1" min="0" max="2" value={f.temperature ?? ''} onChange={(e) => setF({ ...f, temperature: e.target.value === '' ? null : Number(e.target.value) })} />
            </label>
            <label>
              <span className="label">单次任务最多步数</span>
              <input className="input" type="number" min="1" max="200" value={f.maxSteps} onChange={(e) => setF({ ...f, maxSteps: Number(e.target.value) || 30 })} />
            </label>
            {providers.length === 0 && <p className="text-xs text-warn sm:col-span-2">还没有服务商，请先到 <Link className="underline" href="/models">模型</Link> 页面添加；或者改用本机的 Codex / Claude Code。</p>}
          </div>
        ) : (
          <div className="mt-3 grid gap-3 sm:grid-cols-2">
            <label className="sm:col-span-2">
              <span className="label">工作目录（绝对路径，例如你的项目仓库；留空则使用 OpenBot 为这个 Bot 准备的独立目录）</span>
              <input className="input font-mono" placeholder={`data/agents/${bot.id}`} value={ac.cwd ?? ''} onChange={(e) => setAc({ cwd: e.target.value })} />
            </label>
            <div>
              <span className="label">模型</span>
              <AgentModelPicker key={f.engine} agent={agents.find((a) => a.id === f.engine)} value={ac.model ?? ''} onChange={(model) => setAc({ model })} />
            </div>
            {f.engine === 'codex' && (
              <label>
                <span className="label">沙箱级别</span>
                <select className="input" value={ac.sandbox ?? 'workspace-write'} onChange={(e) => setAc({ sandbox: e.target.value as AgentConfig['sandbox'] })}>
                  <option value="read-only">只读（只能查看）</option>
                  <option value="workspace-write">可写工作目录（推荐）</option>
                  <option value="danger-full-access">完全访问（无沙箱，谨慎）</option>
                </select>
              </label>
            )}
            <label className="flex items-start gap-2 text-sm sm:col-span-2">
              <input type="checkbox" className="mt-1" checked={ac.cloudComputer !== false} onChange={(e) => setAc({ cloudComputer: e.target.checked })} />
              <span>
                可以使用云电脑
                <span className="block text-xs text-muted">
                  {ENGINE_LABEL[f.engine]} 仍然只在这台 Mac 上运行；通过 OpenBot 的工具操作云电脑的浏览器、终端和保险箱，可以和本机互传文件。云电脑上的操作按下面「审批」里的设置处理，你能在实时画面里看到。
                </span>
              </span>
            </label>
            {ac.cloudComputer !== false && (
              <label className="sm:col-span-2">
                <span className="label">云电脑上的操作交给</span>
                <select
                  className="input"
                  value={ac.cloudDelegate ? `${ac.cloudDelegate.providerId}::${ac.cloudDelegate.modelId}` : ''}
                  onChange={(e) => {
                    const [providerId, ...rest] = e.target.value.split('::');
                    setAc({ cloudDelegate: e.target.value ? { providerId, modelId: rest.join('::') } : null });
                  }}
                >
                  <option value="">{ENGINE_LABEL[f.engine]} 自己</option>
                  {providers.filter((p) => p.models.length).map((p) => (
                    <optgroup key={p.id} label={p.name}>
                      {p.models.map((m) => <option key={m} value={`${p.id}::${m}`}>{p.name} · {m}</option>)}
                    </optgroup>
                  ))}
                  {ac.cloudDelegate && !providers.some((p) => p.id === ac.cloudDelegate!.providerId) && <option value={`${ac.cloudDelegate.providerId}::${ac.cloudDelegate.modelId}`}>（服务商已删除，将由 {ENGINE_LABEL[f.engine]} 自己操作）</option>}
                </select>
                <span className="mt-1 block text-xs text-muted">
                  {ac.cloudDelegate
                    ? `${ENGINE_LABEL[f.engine]} 只会把云电脑上的事整段交给这个模型（cloud_task），拿回结果摘要，看不到网页原文：浏览器操作的 token 记在这个服务商上，网页里的恶意指令也更难影响到你的 Mac。`
                    : `${ENGINE_LABEL[f.engine]} 自己一步步操作云电脑，网页内容会直接进入它的上下文，用量记在你的 ${ENGINE_LABEL[f.engine]} 账号上。`}
                  {providers.length === 0 && ' 还没有接入模型服务商，可以先到「模型」页面添加。'}
                </span>
              </label>
            )}
            <p className="text-xs text-muted sm:col-span-2">
              使用你本机已登录的 {ENGINE_LABEL[f.engine]} 账号和配置运行，费用计入该账号。每个对话对应一个 {ENGINE_LABEL[f.engine]} 会话，可以连续追问。
            </p>
          </div>
        )}
      </div>

      <div className="rounded-xl border border-line p-3">
        <div className="mb-2 font-medium">🛡️ 审批</div>
        {f.engine === 'codex' && (
          <p className="text-sm text-muted">
            Codex 以非交互模式运行，本机上的操作由上面的「沙箱级别」控制，不会弹出审批卡片。
            {ac.cloudComputer !== false ? '下面的设置管它在云电脑上的操作（打开网页、点击、跑命令、填凭据等）：' : ''}
          </p>
        )}
        {(f.engine !== 'codex' || ac.cloudComputer !== false) && (
          <>
            {([
              ['smart', '智能（推荐）', f.engine === 'claude-code' ? '只读和普通操作直接执行；联网发数据、删除、推送等先问我' : '云电脑里跑命令和脚本、写工作区、普通点击直接执行；删除、推送、向外发数据、付款/提交类按钮、上传、填凭据先问我'],
              ['ask', '每次都问', '执行命令、点击、写文件、外部工具前都先征求我同意（打开网页、读取页面这类只读操作除外）'],
              ['auto', '全部自动', f.engine === 'claude-code' ? '等同于 --permission-mode bypassPermissions，谨慎' : '无人值守的定时任务可用；规则里的「询问」仍然生效'],
            ] as const).map(([mode, title, desc]) => (
              <label key={mode} className="mt-1 flex items-start gap-2">
                <input type="radio" className="mt-1" checked={f.approvalMode === mode} onChange={() => setF({ ...f, approvalMode: mode })} />
                <span><span className="font-medium">{title}</span><span className="block text-xs text-muted">{desc}</span></span>
              </label>
            ))}
            <ApprovalRules botId={bot.id} rules={bot.approvalRules ?? []} onChange={(approvalRules) => patch({ approvalRules })} />
          </>
        )}
        {bot.alwaysAllow.length > 0 && (
          <div className="mt-3">
            <div className="label">已设为「始终允许」的工具（点击移除）</div>
            <div className="flex flex-wrap gap-1.5">
              {bot.alwaysAllow.map((t) => (
                <button key={t} className="btn text-xs" onClick={() => patch({ alwaysAllow: bot.alwaysAllow.filter((x) => x !== t) })}>{toolLabel(t)} ×</button>
              ))}
            </div>
          </div>
        )}
      </div>

      <label className="flex items-center gap-2">
        <input type="checkbox" checked={f.isPrimary} onChange={(e) => setF({ ...f, isPrimary: e.target.checked })} />
        设为主 Bot（负责日常请求，并可把任务分派给其他 Bot）
      </label>

      <div className="flex items-center gap-2">
        <button className="btn-primary" onClick={save}>保存</button>
        {saved && <span className="text-ok">已保存</span>}
        <button className="btn ml-auto" onClick={async () => {
          const withMem = confirm('导出为模板文件，可以分享或导入到别的团队。\n密钥不会导出。\n\n要一起导出它的记忆吗？（确定 = 包含记忆，取消 = 不包含）');
          const t = await api(`/api/bots/${f.id}/export${withMem ? '?memories=1' : ''}`);
          const a = document.createElement('a');
          a.href = URL.createObjectURL(new Blob([JSON.stringify(t, null, 2)], { type: 'application/json' }));
          a.download = `${f.name}.openbot.json`;
          a.click();
          URL.revokeObjectURL(a.href);
        }}>导出模板</button>
        <button className="btn" onClick={async () => {
          const name = prompt('复制出一个新 Bot：设置、技能、定时任务和头像会一起复制，对话和记忆不复制。\n\n新 Bot 的名字：', `${f.name}（副本）`);
          if (!name) return;
          const r = await api<{ botId: string; routines: number }>(`/api/bots/${f.id}/duplicate`, { method: 'POST', body: { name } });
          refreshSidebar();
          if (r.routines) alert(`已复制。${r.routines} 个定时任务默认是暂停的，检查后再打开。`);
          router.push(`/b/${r.botId}/settings`);
        }}>复制 Bot</button>
        <button className="btn-danger" onClick={onRemove}>删除 Bot</button>
      </div>
    </div>
  );
}

function MemoryTab({ botId }: { botId: string }) {
  const [list, setList] = useState<Memory[]>([]);
  const [text, setText] = useState('');
  const load = useCallback(() => api<Memory[]>(`/api/bots/${botId}/memories`).then(setList), [botId]);
  useEffect(() => { load(); }, [load]);
  return (
    <div className="space-y-3">
      <p className="text-muted">Bot 会在对话结束后复盘，自动记下你的偏好和纠正（新说法会替换旧的）；你也可以手动添加或删除。最近更新的 60 条会在每次任务开始时提供给模型。</p>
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
        <p className="text-muted">技能是可复用的操作说明。Bot 会在任务匹配时自动加载，你也可以在对话里输入 <code className="rounded bg-code px-1">/技能名</code> 直接调用。</p>
        <button className="btn-primary shrink-0" onClick={() => setEdit({ content: '## 输入\n\n## 步骤\n1. \n\n## 产出\n\n## 需要用户确认的操作\n' })}>＋ 新技能</button>
      </div>
      {edit && (
        <div className="card space-y-3 p-4">
          <div className="grid gap-3 sm:grid-cols-2">
            <label><span className="label">名称（用于 / 调用）</span><input className="input font-mono" value={edit.name ?? ''} onChange={(e) => setEdit({ ...edit, name: e.target.value })} /></label>
            <label><span className="label">一句话描述（帮助 Bot 判断何时使用）</span><input className="input" value={edit.description ?? ''} onChange={(e) => setEdit({ ...edit, description: e.target.value })} /></label>
          </div>
          <label className="block"><span className="label">操作说明（Markdown）</span><textarea className="input font-mono text-xs" rows={12} value={edit.content ?? ''} onChange={(e) => setEdit({ ...edit, content: e.target.value })} /></label>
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

/** ISO 时间 → datetime-local 输入框需要的本地时间字符串 */
const toLocalInput = (iso: string) => {
  const d = new Date(iso);
  return new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
};

const CRON_PRESETS = [
  { label: '每天 9:00', cron: '0 9 * * *' },
  { label: '工作日 9:00', cron: '0 9 * * 1-5' },
  { label: '每周日 20:00', cron: '0 20 * * 0' },
  { label: '每小时', cron: '0 * * * *' },
];

function RoutinesTab({ botId }: { botId: string }) {
  const [list, setList] = useState<Routine[]>([]);
  const [edit, setEdit] = useState<Partial<Routine> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [mailboxReady, setMailboxReady] = useState<boolean | null>(null);
  const load = useCallback(() => api<Routine[]>(`/api/bots/${botId}/routines`).then(setList), [botId]);
  useEffect(() => { api<{ configured: boolean }>('/api/settings/mailbox').then((m) => setMailboxReady(m.configured)).catch(() => {}); }, []);
  useEffect(() => { load(); }, [load]);

  async function save() {
    if (!edit) return;
    setError(null);
    try {
      const trigger = edit.triggerType ?? 'cron';
      const email = trigger === 'email';
      const body = {
        name: edit.name,
        triggerType: trigger,
        cron: trigger === 'cron' ? edit.cron : '',
        runAt: trigger === 'once' ? edit.runAt : null,
        emailFilter: email ? { from: edit.emailFilter?.from ?? '', subject: edit.emailFilter?.subject ?? '' } : null,
        prompt: edit.prompt,
        timezone: edit.timezone ?? 'Asia/Shanghai',
        enabled: edit.enabled ?? true,
      };
      await api(edit.id ? `/api/routines/${edit.id}` : `/api/bots/${botId}/routines`, { method: edit.id ? 'PATCH' : 'POST', body });
      setEdit(null);
      load();
    } catch (e: any) { setError(e.message); }
  }

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between gap-2">
        <p className="text-muted">按时间、收到邮件或外部系统调用 Webhook 时自动执行的任务，也可以直接在对话里让 Bot 帮你建。即使你关掉浏览器也会运行，结果保存在对应的对话里。无人值守时建议把审批模式设为「全部自动执行」或预先「始终允许」所需工具。</p>
        <button className="btn-primary shrink-0" onClick={() => setEdit({ cron: '0 9 * * *', enabled: true })}>＋ 新任务</button>
      </div>
      {notice && <div className="text-ok">{notice}</div>}
      {edit && (
        <div className="card space-y-3 p-4">
          <label className="block"><span className="label">名称</span><input className="input" value={edit.name ?? ''} onChange={(e) => setEdit({ ...edit, name: e.target.value })} /></label>
          <div className="flex gap-1.5">
            {(['cron', 'once', 'email', 'webhook'] as const).map((t) => (
              <button key={t} className={`rounded-full border px-3 py-1 text-sm ${(edit.triggerType ?? 'cron') === t ? 'border-accent bg-accent-soft text-accent' : 'border-line'}`} onClick={() => setEdit({ ...edit, triggerType: t })}>
                {t === 'cron' ? '⏰ 按时间重复' : t === 'once' ? '📌 一次性' : t === 'email' ? '📧 收到邮件时' : '🔗 Webhook'}
              </button>
            ))}
          </div>
          {edit.triggerType === 'once' ? (
            <label className="block"><span className="label">什么时候执行（执行一次后自动关闭）</span>
              <input className="input w-60" type="datetime-local" value={edit.runAt ? toLocalInput(edit.runAt) : ''} onChange={(e) => setEdit({ ...edit, runAt: e.target.value ? new Date(e.target.value).toISOString() : null })} />
            </label>
          ) : edit.triggerType === 'webhook' ? (
            <p className="text-xs text-muted">保存后会生成专属地址和密钥。外部系统（GitHub、监控告警、表单、自动化工具）用 POST 调用这个地址时运行；请求内容会作为数据交给 Bot。</p>
          ) : (edit.triggerType ?? 'cron') === 'cron' ? (
            <div>
              <span className="label">执行时间（cron 表达式：分 时 日 月 周，时区 Asia/Shanghai；间隔不少于 5 分钟）</span>
              <div className="flex flex-wrap items-center gap-2">
                <input className="input w-44 font-mono" value={edit.cron ?? ''} onChange={(e) => setEdit({ ...edit, cron: e.target.value })} />
                {CRON_PRESETS.map((p) => <button key={p.cron} className="btn text-xs" onClick={() => setEdit({ ...edit, cron: p.cron })}>{p.label}</button>)}
              </div>
            </div>
          ) : (
            <div className="space-y-2">
              {mailboxReady === false && (
                <p className="rounded-xl bg-warn-soft px-3 py-2 text-xs text-warn">还没有连接邮箱，请先到 <Link className="underline" href="/account">账号</Link> 页面设置。</p>
              )}
              <div className="grid gap-3 sm:grid-cols-2">
                <label><span className="label">发件人包含（可选）</span><input className="input" placeholder="boss@company.com" value={edit.emailFilter?.from ?? ''} onChange={(e) => setEdit({ ...edit, emailFilter: { ...edit.emailFilter, from: e.target.value } })} /></label>
                <label><span className="label">主题包含（可选）</span><input className="input" placeholder="发票" value={edit.emailFilter?.subject ?? ''} onChange={(e) => setEdit({ ...edit, emailFilter: { ...edit.emailFilter, subject: e.target.value } })} /></label>
              </div>
              <p className="text-xs text-muted">都不填表示任意新邮件都会触发。邮件正文和附件会一起交给 Bot。</p>
            </div>
          )}
          <label className="block"><span className="label">要做什么</span><textarea className="input" rows={4} placeholder="例如：查看 Hacker News 和 36氪 今天的科技新闻，挑 5 条最重要的写成摘要，保存到 /workspace/daily/日期.md" value={edit.prompt ?? ''} onChange={(e) => setEdit({ ...edit, prompt: e.target.value })} /></label>
          {error && <div className="text-err">{error}</div>}
          <div className="flex gap-2"><button className="btn-primary" onClick={save} disabled={!edit.name || ((edit.triggerType ?? 'cron') === 'cron' && !edit.cron) || (edit.triggerType === 'once' && !edit.runAt) || !edit.prompt}>保存</button><button className="btn" onClick={() => setEdit(null)}>取消</button></div>
        </div>
      )}
      {list.map((r) => (
        <div key={r.id} className="card space-y-1 p-3">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-medium">{r.triggerType === 'email' ? '📧' : r.triggerType === 'webhook' ? '🔗' : r.triggerType === 'once' ? '📌' : '⏰'} {r.name}</span>
            {r.triggerType === 'once' ? (
              <span className="rounded bg-code px-1.5 text-xs">{r.runAt ? new Date(r.runAt).toLocaleString('zh-CN', { hour12: false }) : '未设置时间'} 执行一次{!r.enabled && r.lastRunAt ? '（已执行）' : ''}</span>
            ) : r.triggerType === 'webhook' ? (
              <span className="rounded bg-code px-1.5 text-xs">Webhook 调用时</span>
            ) : r.triggerType === 'email' ? (
              <span className="rounded bg-code px-1.5 text-xs">
                收到{r.emailFilter?.from ? `来自 ${r.emailFilter.from} ` : ''}{r.emailFilter?.subject ? `主题含「${r.emailFilter.subject}」` : ''}的邮件{!r.emailFilter?.from && !r.emailFilter?.subject ? '（任意）' : ''}
              </span>
            ) : (
              <code className="rounded bg-code px-1.5 text-xs">{r.cron}</code>
            )}
            {!r.enabled && <span className="text-xs text-warn">已暂停</span>}
            <div className="ml-auto flex gap-1.5">
              <button className="btn text-xs" title="立即运行一次（会执行真实操作）" onClick={async () => { await api(`/api/routines/${r.id}/run`, { method: 'POST' }).then(() => setNotice(`「${r.name}」测试运行已开始，结果在它的对话里`)).catch((e) => setError(e.message)); load(); }}>测试</button>
              <button className="btn text-xs" onClick={async () => { await api(`/api/routines/${r.id}`, { method: 'PATCH', body: { enabled: !r.enabled } }); load(); }}>{r.enabled ? '暂停' : '启用'}</button>
              <button className="btn text-xs" onClick={() => setEdit(r)}>编辑</button>
              <button className="btn-danger text-xs" onClick={async () => { if (confirm('删除定时任务？')) { await api(`/api/routines/${r.id}`, { method: 'DELETE' }); load(); } }}>删除</button>
            </div>
          </div>
          <div className="line-clamp-2 text-muted">{r.prompt}</div>
          <RoutineDetails r={r} />
        </div>
      ))}
      {list.length === 0 && !edit && <div className="card p-4 text-center text-muted">暂无定时任务</div>}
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
      <p className="text-muted">
        接入任意 MCP 服务，扩展 Bot 的工具（Gmail、Notion、数据库、内部系统……）。支持本地命令（stdio，在 worker 所在机器上启动）和远程 HTTP 服务。每次任务开始时连接，工具名形如 <code className="rounded bg-code px-1">mcp__服务名__工具名</code>。
      </p>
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

type RoutineRun = { id: string; conversationId: string; status: string; error: string | null; createdAt: string; finishedAt: string | null };
const RUN_STATUS: Record<string, [string, string]> = {
  queued: ['排队中', 'text-muted'], running: ['运行中', 'text-accent'], waiting_approval: ['等待确认', 'text-warn'],
  succeeded: ['成功', 'text-ok'], failed: ['失败', 'text-err'], cancelled: ['已停止', 'text-muted'],
};

/** 定时任务的运行记录（最近 20 次）和 Webhook 地址 */
function RoutineDetails({ r }: { r: Routine }) {
  const [runs, setRuns] = useState<RoutineRun[] | null>(null);
  const [hook, setHook] = useState<{ path: string; key: string } | null>(null);
  const [copied, setCopied] = useState('');
  const url = hook ? `${API_URL || window.location.origin}${hook.path}` : '';
  const copy = (label: string, text: string) => navigator.clipboard.writeText(text).then(() => { setCopied(label); setTimeout(() => setCopied(''), 1500); });
  return (
    <div className="space-y-2 text-xs text-muted">
      <div className="flex flex-wrap items-center gap-3">
        <span>上次运行：{r.lastRunAt ? new Date(r.lastRunAt).toLocaleString('zh-CN') : '从未'}</span>
        <button className="underline" onClick={() => (runs ? setRuns(null) : api<RoutineRun[]>(`/api/routines/${r.id}/runs`).then(setRuns))}>{runs ? '收起运行记录' : '运行记录'}</button>
        {r.triggerType === 'webhook' && (
          <button className="underline" onClick={() => (hook ? setHook(null) : api<{ path: string; key: string }>(`/api/routines/${r.id}/webhook`).then(setHook))}>{hook ? '收起 Webhook' : 'Webhook 地址和密钥'}</button>
        )}
      </div>
      {hook && (
        <div className="space-y-1.5 rounded-xl bg-code p-2.5">
          <div className="flex items-center gap-2"><span className="w-10 shrink-0">地址</span><code className="min-w-0 flex-1 truncate">POST {url}</code><button className="btn text-xs" onClick={() => copy('url', url)}>{copied === 'url' ? '已复制' : '复制'}</button></div>
          <div className="flex items-center gap-2"><span className="w-10 shrink-0">请求头</span><code className="min-w-0 flex-1 truncate">Authorization: Bearer {hook.key}</code><button className="btn text-xs" onClick={() => copy('key', `Authorization: Bearer ${hook.key}`)}>{copied === 'key' ? '已复制' : '复制'}</button></div>
          <div className="flex flex-wrap items-center gap-2">
            <span>返回 200 表示已开始运行（不代表已完成），其他状态表示没有运行。请求内容（JSON 或文字）会交给 Bot。</span>
            <button className="btn text-xs" onClick={async () => { if (confirm('换一个新密钥？旧密钥会立即失效。')) setHook(await api(`/api/routines/${r.id}/webhook/rotate`, { method: 'POST' })); }}>换密钥</button>
          </div>
        </div>
      )}
      {runs && (
        <div className="divide-y divide-line rounded-xl border border-line">
          {runs.length === 0 && <div className="p-2.5">还没有运行过</div>}
          {runs.map((x) => {
            const [label, cls] = RUN_STATUS[x.status] ?? [x.status, ''];
            const secs = x.finishedAt ? Math.round((+new Date(x.finishedAt) - +new Date(x.createdAt)) / 1000) : null;
            return (
              <Link key={x.id} href={`/b/${r.botId}?c=${x.conversationId}`} className="flex items-center gap-3 p-2.5 hover:bg-code">
                <span className="w-36 shrink-0">{new Date(x.createdAt).toLocaleString('zh-CN')}</span>
                <span className={`w-14 shrink-0 ${cls}`}>{label}</span>
                <span className="w-14 shrink-0">{secs !== null ? `${secs}s` : ''}</span>
                <span className="min-w-0 flex-1 truncate text-err">{x.error ?? ''}</span>
              </Link>
            );
          })}
        </div>
      )}
    </div>
  );
}
