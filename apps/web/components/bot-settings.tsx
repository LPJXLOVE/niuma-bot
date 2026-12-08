'use client';
import { useDeleteConfirmation } from '@/components/delete-confirmation';
import { Dialog } from '@/components/dialog';
import { McpTab } from '@/components/mcp-tab';
import { SkillsTab } from '@/components/skills-tab';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useState } from 'react';
import { Avatar, AvatarPicker } from '@/components/avatar';
import { ApprovalRules, NaturalRules } from '@/components/approval-rules';
import { ExpandIcon, XIcon } from '@/components/icons';
import { Markdown } from '@/components/markdown';
import { AgentModelPicker } from '@/components/agent-model-picker';
import { ModelPicker } from '@/components/model-picker';
import { Choice, Field, Section, Segmented, Toggle } from '@/components/settings-ui';
import { RoutinesTab } from '@/components/routines';
import { CopyButton } from '@/components/tool-card';
import { API_URL, api, botSubtitle, engineLabel, memoryKindLabel, refreshSidebar, toolLabel, type AgentConfig, type Bot, type BrowserProfile, type Engine, type LocalAgent, type Memory, type MemoryKind, type Provider, type ReasoningEffort, type Routine, type Skill } from '@/lib/api';
import { useI18n, useMessages } from '@/lib/i18n';
import { botSettingsMessages } from '@/lib/i18n/locales/bot-settings';

export const SETTINGS_TABS = ['基本设置', '记忆', '技能', '定时任务', '连接与工具'] as const;
const TABS = SETTINGS_TABS;
type Tab = (typeof TABS)[number];
const TAB_KEY: Record<Tab, keyof typeof botSettingsMessages & string> = {
  基本设置: 'tab.basic',
  记忆: 'tab.memory',
  技能: 'tab.skills',
  定时任务: 'tab.routines',
  连接与工具: 'tab.tools',
};
const ENGINES: Engine[] = ['model', 'codex', 'claude-code', 'antigravity', 'deepseek-harness', 'minimax-code', 'codebuddy-code', 'acp'];
const MEMORY_KINDS: MemoryKind[] = ['user', 'feedback', 'project', 'reference'];
/** 旧链接里的页签名 → 现在的页签 */
export const settingsTab = (t: string | null | undefined): Tab | undefined => {
  const name = t === 'MCP 工具' ? '连接与工具' : t;
  return name && (TABS as readonly string[]).includes(name) ? (name as Tab) : undefined;
};

/** Bot 设置：在对话右侧的面板里打开（和 Canvas、云电脑画面、资料库一样），不再是单独的整页 */
export function BotSettings({ id, initialTab, onClose, onUpdated }: { id: string; initialTab?: string; onClose: () => void; onUpdated?: (bot: Bot) => void }) {
  const { locale, t } = useI18n();
  const m = useMessages(botSettingsMessages);
  const confirmDelete = useDeleteConfirmation();
  const router = useRouter();
  const [bot, setBot] = useState<Bot | null>(null);
  const [tab, setTab] = useState<Tab>(settingsTab(initialTab) ?? '基本设置');
  // 从别处（侧栏右键菜单、模型页）指定了页签时跳过去
  useEffect(() => {
    const nextTab = settingsTab(initialTab);
    if (nextTab) setTab(nextTab);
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
    Promise.all([n(api(`/api/bots/${id}/memories`)), n(api(`/api/bots/${id}/skills`)), n(api(`/api/bots/${id}/routines`))]).then(([memCount, skillCount, routineCount]) =>
      setCounts({ 记忆: memCount, 技能: skillCount, 定时任务: routineCount }),
    );
  }, [id, tab]);

  // 有没保存的修改时，关页面前提醒
  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);

  async function patch(body: Partial<Bot>): Promise<Bot | null> {
    setError(null);
    try {
      const updated = await api<Bot>(`/api/bots/${id}`, { method: 'PATCH', body });
      setBot(updated);
      onUpdated?.(updated);
      refreshSidebar();
      return updated;
    } catch (e: any) {
      setError(e.message);
      return null;
    }
  }

  async function remove() {
    if (!await confirmDelete({ title: m('bot.deleteTitle', { name: bot?.name ?? '' }), description: m('bot.deleteDesc') })) return;
    await api(`/api/bots/${id}`, { method: 'DELETE' });
    setDirty(false);
    refreshSidebar();
    router.push('/');
  }

  /** 有没保存的修改时，关闭前确认 */
  const close = () => {
    if (dirty && !confirm(m('bot.unsavedCloseConfirm'))) return;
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
              {bot.isPrimary && <span className="shrink-0 rounded-full bg-accent-soft px-1.5 py-0.5 text-[10px] font-medium text-accent">{m('bot.primaryBadge')}</span>}
            </div>
            <div className="truncate text-[11px] text-muted">
              {engineLabel(bot.engine, locale)}
              {botSubtitle(bot, locale) !== engineLabel(bot.engine, locale) && <> · <span className="font-mono">{botSubtitle(bot, locale)}</span></>}
            </div>
          </div>
        </>
      ) : (
        <h2 className="min-w-0 flex-1 truncate text-sm font-semibold">{m('bot.title')}</h2>
      )}
      <button type="button" className="icon-btn" onClick={close} aria-label={m('bot.closeAria')} title={t('close')}><XIcon /></button>
    </div>
  );
  if (!bot) return <div className="flex h-full min-h-0 flex-col bg-bg">{header}<div className="p-6 text-muted">{error ?? t('loading')}</div></div>;
  const count = (tabName: Tab) => (tabName === '连接与工具' ? (bot.mcpServers?.length ?? 0) + (bot.agentConfig?.connectors?.length ?? connectorCount) : counts[tabName]);

  return (
    <div className="flex h-full min-h-0 flex-col bg-bg">
      {header}
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="space-y-4 px-4 pt-3.5 pb-6">
          {importNotes.length > 0 && (
            <div role="status" className="space-y-2 rounded-2xl border border-line p-4">
              <div className="flex items-center justify-between gap-3">
                <h2 className="text-sm font-medium">{m('bot.importedTitle')}</h2>
                <button type="button" className="btn text-xs" onClick={() => {
                  setImportNotes([]);
                  try { sessionStorage.removeItem(`bot-import-notes:${id}`); } catch {}
                }}>{m('bot.dismissNotice')}</button>
              </div>
              <ul className="list-disc space-y-1 pl-4 text-sm text-muted">
                {importNotes.map((note, index) => <li key={index}>{note}</li>)}
              </ul>
            </div>
          )}
          <div className="-mx-4 overflow-x-auto px-4">
            <div className="flex w-fit gap-1 rounded-full bg-hover p-1">
              {TABS.map((tabName) => (
                <button
                  key={tabName}
                  onClick={() => setTab(tabName)}
                  className={`flex shrink-0 items-center gap-1.5 rounded-full px-3 py-1 text-xs transition ${tab === tabName ? 'bg-panel font-medium text-fg shadow-soft' : 'text-muted hover:text-fg'}`}
                >
                  {m(TAB_KEY[tabName])}
                  {tabName === '基本设置' && dirty && <span className="size-1.5 rounded-full bg-warn" title={m('bot.unsavedTooltip')} />}
                  {!!count(tabName) && <span className="rounded-full bg-fg/8 px-1.5 text-[10px] tabular-nums text-muted">{count(tabName)}</span>}
                </button>
              ))}
            </div>
          </div>
          {error && <div className="rounded-xl bg-err/10 px-3 py-2 text-sm text-err">{error}</div>}
          {/* 基本设置一直挂着：切到别的页签再回来，没保存的修改还在 */}
          <div hidden={tab !== '基本设置'}>
            <BasicTab bot={bot} patch={patch} saveError={error} onRemove={remove} onDirtyChange={setDirty} active={tab === '基本设置'} />
          </div>
          {tab === '记忆' && <MemoryTab botId={bot.id} />}
          {tab === '技能' && <SkillsTab botId={bot.id} />}
          {tab === '定时任务' && <RoutinesTab botId={bot.id} />}
          {tab === '连接与工具' && <McpTab bot={bot} patch={async (b) => !!(await patch(b))} onConnectorCount={setConnectorCount} />}
        </div>
      </div>
    </div>
  );
}

// ---------------- 基本设置 ----------------

/** 模板分享链接：拿到链接的人可以导入这个 Bot（不含密钥；可选是否带记忆） */
function ShareLink({ botId }: { botId: string }) {
  const m = useMessages(botSettingsMessages);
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
          <div className="font-medium">{m('bot.shareTitle')}</div>
          <div className="text-xs text-muted">{m('bot.shareDesc')}</div>
        </div>
        {s ? (
          <div className="flex gap-1.5">
            <button className="btn" onClick={make}>{m('bot.shareUpdate')}</button>
            <button className="btn-danger" onClick={async () => { await api(`/api/bots/${botId}/share-template`, { method: 'DELETE' }); setS(null); }}>{m('bot.shareStop')}</button>
          </div>
        ) : (
          <button className="btn" onClick={make}>{m('bot.shareCreate')}</button>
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
        {m('bot.shareIncludeMemory')}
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
      reasoningEffort: ac.reasoningEffort ?? null,
      sandbox: ac.sandbox,
      cloudComputer: ac.cloudComputer,
      browserProfileId: ac.browserProfileId || null,
      mobileDeviceId: ac.mobileDeviceId || null,
      cloudDelegate: ac.cloudDelegate ?? null,
      mobileDelegate: ac.mobileDelegate ?? null,
    },
    temperature: f.temperature,
    maxSteps: f.maxSteps,
    isPrimary: f.isPrimary,
    approvalMode: f.approvalMode,
  };
}
const REASONING_VALUES: (ReasoningEffort | 'default')[] = ['default', 'low', 'medium', 'high', 'max'];

function ReasoningEffortField({ value, onChange }: { value: ReasoningEffort | null; onChange: (v: ReasoningEffort | null) => void }) {
  const m = useMessages(botSettingsMessages);
  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div>
        <div className="text-xs font-medium text-muted">{m('bot.reasoningTitle')}</div>
        <div className="text-[11px] text-muted/80">{m('bot.reasoningDesc')}</div>
      </div>
      <Segmented
        value={value ?? 'default'}
        onChange={(v) => onChange(v === 'default' ? null : v)}
        options={REASONING_VALUES.map((val) => ({ value: val, label: m(`bot.reasoning.${val}`) }))}
      />
    </div>
  );
}

/** 忽略对象键顺序与 undefined 键的稳定序列化（避免 Postgres jsonb 键重排导致误判未保存） */
function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(',')}}`;
}

const sameForm = (a: Bot, b: Bot) => stableJson(formPayload(a)) === stableJson(formPayload(b));

function BasicTab({ bot, patch, saveError, onRemove, onDirtyChange, active }: { bot: Bot; patch: (b: Partial<Bot>) => Promise<Bot | null>; saveError: string | null; onRemove: () => void; onDirtyChange: (d: boolean) => void; active: boolean }) {
  const { locale, t } = useI18n();
  const m = useMessages(botSettingsMessages);
  const router = useRouter();
  const [f, setF] = useState(bot);
  const [providers, setProviders] = useState<Provider[]>([]);
  const [agents, setAgents] = useState<LocalAgent[]>([]);
  const [saving, setSaving] = useState(false);
  const [email, setEmail] = useState<string | null>(null);
  useEffect(() => { api<{ address: string | null }>(`/api/bots/${bot.id}/email`).then((r) => setEmail(r.address)).catch(() => {}); }, [bot.id]);
  const [saved, setSaved] = useState(false);
  // 云电脑是否可用（Docker 连不上 / 镜像还没构建时给出提示，而不是等任务跑到一半才报错）
  const [sandbox, setSandbox] = useState<{ ready: boolean; message?: string } | null>(null);
  const [browserProfiles, setBrowserProfiles] = useState<BrowserProfile[]>([]);
  const [mobileDevices, setMobileDevices] = useState<{ id: string; name: string; os: string; serial: string }[]>([]);
  useEffect(() => {
    api<Provider[]>('/api/providers').then(setProviders).catch(() => {});
    api<{ ready: boolean; message?: string }>('/api/sandbox/status').then(setSandbox).catch(() => {});
    api<BrowserProfile[]>('/api/sandbox/browser-profiles').then(setBrowserProfiles).catch(() => {});
    api<{ id: string; name: string; os: string; serial: string }[]>('/api/mobile/devices').then(setMobileDevices).catch(() => {});
    api<LocalAgent[]>('/api/local-agents').then(setAgents).catch(() => {});
  }, []);
  const ac = f.agentConfig ?? {};
  const setAc = (patchAc: Partial<AgentConfig>) => setF((cur) => ({ ...cur, agentConfig: { ...(cur.agentConfig ?? {}), ...patchAc } }));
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
  const engineName = engineLabel(f.engine, locale);

  async function save() {
    if (!dirty || saving) return;
    if (!f.name.trim()) return alert(m('bot.nameRequired'));
    setSaving(true);
    // 连接与工具页签里的设置会立即保存：以服务器上最新的为准，别被表单里的旧值盖掉
    const body = formPayload(f);
    const cur = bot.agentConfig ?? {};
    body.agentConfig = { ...body.agentConfig, connectors: cur.connectors, mcpToolPolicy: cur.mcpToolPolicy, oneAtATime: cur.oneAtATime };
    const updated = await patch(body);
    setSaving(false);
    if (updated) {
      // 直接用服务端返回值同步表单与基线，确保保存后立即清除 dirty 并显示「已保存」
      setF(updated);
      setBase(updated);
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
    const withMem = confirm(m('bot.exportConfirm'));
    const tpl = await api(`/api/bots/${bot.id}/export${withMem ? '?memories=1' : ''}`);
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([JSON.stringify(tpl, null, 2)], { type: 'application/json' }));
    a.download = `${bot.name}.openbot.json`;
    a.click();
    URL.revokeObjectURL(a.href);
  }
  async function duplicate() {
    const name = prompt(m('bot.duplicatePrompt'), m('bot.duplicateSuffix', { name: bot.name }));
    if (!name) return;
    const r = await api<{ botId: string; routines: number }>(`/api/bots/${bot.id}/duplicate`, { method: 'POST', body: { name } });
    refreshSidebar();
    if (r.routines) alert(m('bot.duplicateRoutinesAlert', { count: r.routines }));
    router.push(`/b/${r.botId}?settings=基本设置`);
  }

  const [avatarOpen, setAvatarOpen] = useState(false);
  const [roleExpanded, setRoleExpanded] = useState(false);
  const [roleDraft, setRoleDraft] = useState('');
  const [rolePreview, setRolePreview] = useState(false);
  const [acpProbing, setAcpProbing] = useState(false);
  const [acpProbeResult, setAcpProbeResult] = useState<{ ok: boolean; text: string } | null>(null);
  const approvalOptions = [
    { value: 'smart' as const, title: m('bot.approval.smart.title'), desc: f.engine === 'deepseek-harness' ? m('bot.approval.smart.descHarness') : m('bot.approval.smart.desc') },
    { value: 'ask' as const, title: m('bot.approval.ask.title'), desc: f.engine === 'deepseek-harness' ? m('bot.approval.ask.descHarness') : m('bot.approval.ask.desc') },
    { value: 'auto' as const, title: m('bot.approval.auto.title'), desc: f.engine === 'deepseek-harness' ? m('bot.approval.auto.descHarness') : f.engine === 'claude-code' || f.engine === 'antigravity' || f.engine === 'minimax-code' || f.engine === 'codebuddy-code' || f.engine === 'acp' ? m('bot.approval.auto.descLocal') : m('bot.approval.auto.descModel') },
  ];
  const ruleCount = (bot.approvalRules?.length ?? 0) + (bot.allowInstructions?.length ?? 0) + (bot.blockInstructions?.length ?? 0) + bot.alwaysAllow.length;

  return (
    <div className="space-y-4">
      <Section title={m('bot.section.basic')}>
        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={() => setAvatarOpen((v) => !v)}
            aria-label={avatarOpen ? m('bot.avatarCollapseAria') : m('bot.avatarChangeAria')}
            aria-expanded={avatarOpen}
            className={`group/av relative shrink-0 rounded-2xl p-0.5 transition ring-2 ${avatarOpen ? 'ring-accent' : 'ring-transparent hover:ring-line-strong'}`}
          >
            <Avatar id={bot.id} emoji={f.avatar} size={44} />
            <span className="pointer-events-none absolute inset-0.5 grid place-items-center rounded-[14px] bg-black/45 text-[10px] font-medium text-white opacity-0 transition group-hover/av:opacity-100">
              {avatarOpen ? m('bot.avatarCollapse') : m('bot.avatarChange')}
            </span>
          </button>
          <div className="min-w-0 flex-1">
            <label className="block">
              <span className="label">{m('bot.nameLabel')}</span>
              <input className="input" value={f.name} maxLength={60} placeholder={m('bot.namePlaceholder')} onChange={(e) => setF({ ...f, name: e.target.value })} />
            </label>
          </div>
        </div>
        {avatarOpen && (
          <div className="rounded-xl bg-hover/40 p-3">
            <AvatarPicker value={f.avatar} onChange={(avatar) => setF({ ...f, avatar })} />
          </div>
        )}
        <div className="block">
          <div className="mb-1 flex items-center justify-between gap-2">
            <label htmlFor={`bot-role-${bot.id}`} className="label mb-0">{m('bot.roleLabel')}</label>
            <div className="flex items-center gap-2 text-[11px] text-muted">
              <span className="tabular-nums">{m('bot.roleCharCount', { count: f.role.length })}</span>
              {f.role.length > 2000 && (
                <span className="rounded-full bg-warn-soft px-1.5 py-0.2 text-[10px] text-warn" title={m('bot.roleTooLongTitle')}>
                  {m('bot.roleTooLongBadge')}
                </span>
              )}
              <button
                type="button"
                onClick={() => { setRoleDraft(f.role); setRolePreview(!!f.role.trim()); setRoleExpanded(true); }}
                className="inline-flex cursor-pointer items-center gap-1 rounded-md px-1.5 py-0.5 text-muted transition hover:bg-hover hover:text-fg"
                title={m('bot.roleExpandTitle')}
              >
                <ExpandIcon className="size-3" />
                <span>{m('bot.roleExpand')}</span>
              </button>
            </div>
          </div>
          <textarea
            id={`bot-role-${bot.id}`}
            className="input min-h-20 max-h-36 resize-y text-sm leading-relaxed"
            rows={4}
            value={f.role}
            placeholder={m('bot.rolePlaceholder')}
            onChange={(e) => setF({ ...f, role: e.target.value })}
          />
        </div>
        {roleExpanded && (
          <Dialog
            title={m('bot.roleDialogTitle', { name: f.name || bot.name })}
            className="max-w-3xl"
            dismissOnBackdrop={roleDraft === f.role}
            onClose={() => setRoleExpanded(false)}
            footer={
              <>
                <span className="mr-auto text-xs text-muted tabular-nums">
                  {m('bot.roleStats', { chars: roleDraft.length, lines: roleDraft.split('\n').length })}
                  {roleDraft.length > 2000 ? m('bot.roleStatsHint') : ''}
                </span>
                <button type="button" className="btn py-1.5 text-xs" onClick={() => setRoleExpanded(false)}>
                  {roleDraft === f.role ? t('close') : t('cancel')}
                </button>
                <button
                  type="button"
                  className="btn-primary py-1.5 text-xs"
                  disabled={saving || (roleDraft === f.role && !dirty)}
                  onClick={async () => {
                    const nextForm = { ...f, role: roleDraft };
                    setF(nextForm);
                    setSaving(true);
                    const body = formPayload(nextForm);
                    const cur = bot.agentConfig ?? {};
                    body.agentConfig = { ...body.agentConfig, connectors: cur.connectors, mcpToolPolicy: cur.mcpToolPolicy, oneAtATime: cur.oneAtATime };
                    const updated = await patch(body);
                    setSaving(false);
                    if (updated) {
                      setF(updated);
                      setBase(updated);
                      setSaved(true);
                      setTimeout(() => setSaved(false), 1800);
                      setRoleExpanded(false);
                    }
                  }}
                >
                  {saving ? t('saving') : t('save')}
                </button>
              </>
            }
          >
            <div className="space-y-3">
              <div className="flex items-center justify-between gap-2">
                <div className="inline-flex rounded-full border border-line bg-bg p-0.5 text-xs">
                  <button
                    type="button"
                    onClick={() => setRolePreview(true)}
                    className={`rounded-full px-3 py-1 transition ${rolePreview ? 'bg-panel font-medium text-fg shadow-xs' : 'text-muted hover:text-fg'}`}
                  >
                    {m('bot.preview')}
                  </button>
                  <button
                    type="button"
                    onClick={() => setRolePreview(false)}
                    className={`rounded-full px-3 py-1 transition ${!rolePreview ? 'bg-panel font-medium text-fg shadow-xs' : 'text-muted hover:text-fg'}`}
                  >
                    {t('edit')}
                  </button>
                </div>
                <span className="text-[11px] text-muted">{m('bot.roleMarkdownHint')}</span>
              </div>
              {rolePreview ? (
                <div className="h-[58vh] overflow-y-auto rounded-2xl border border-line bg-bg/50 p-4 text-sm">
                  {roleDraft.trim() ? <Markdown text={roleDraft} /> : <p className="text-muted">{m('bot.roleEmpty')}</p>}
                </div>
              ) : (
                <textarea
                  data-dialog-focus
                  aria-label={m('bot.roleFullAria')}
                  className="input h-[58vh] resize-none text-sm leading-7"
                  value={roleDraft}
                  placeholder={m('bot.roleFullPlaceholder')}
                  onChange={(e) => setRoleDraft(e.target.value)}
                />
              )}
            </div>
          </Dialog>
        )}
        <details className="group border-t border-line pt-3">
          <summary className="flex cursor-pointer list-none items-center justify-between text-xs text-muted select-none hover:text-fg group-open:mb-3">
            <span><span className="mr-1 inline-block transition group-open:rotate-90">›</span>{m('bot.moreBasicSummary')}</span>
            <span className="text-[11px] text-muted/80">{[f.isPrimary ? m('bot.primaryBadge') : null, ac.notifyOnUpdates === false ? m('bot.mutedBadge') : null, email ? m('bot.emailEnabledBadge') : null].filter(Boolean).join(' · ') || m('bot.defaultValue')}</span>
          </summary>
          <div className="space-y-3">
            <Toggle checked={f.isPrimary} onChange={(isPrimary) => setF({ ...f, isPrimary })} title={m('bot.setPrimaryTitle')} desc={m('bot.setPrimaryDesc')} />
            <Toggle checked={ac.notifyOnUpdates !== false} onChange={(v) => setAc({ notifyOnUpdates: v })} title={m('bot.notifyTitle')} desc={m('bot.notifyDesc')} />
            <div>
              <span className="label">{m('bot.emailLabel')}</span>
              {email ? (
                <div className="flex items-center gap-1.5">
                  <code className="min-w-0 truncate rounded-lg bg-code px-2 py-1 text-xs">{email}</code>
                  <CopyButton text={email} />
                </div>
              ) : (
                <p className="text-xs text-muted">{m('bot.emailNotEnabled')}<Link className="underline" href="/team?tab=邮箱">{m('bot.emailSetupLink')}</Link></p>
              )}
            </div>
          </div>
        </details>
      </Section>

      <Section title={m('bot.section.engine')}>
        <Choice
          compact
          value={f.engine}
          onChange={(e) => setF({ ...f, engine: e, ...(e !== f.engine ? { agentConfig: { ...(f.agentConfig ?? {}), model: undefined } } : {}) })}
          options={ENGINES.map((e) => {
            const a = agents.find((x) => x.id === e);
            return {
              value: e,
              title: engineLabel(e, locale),
              desc: e === 'model' ? m('bot.engineDesc.model') : e === 'acp' ? m('bot.engineDesc.acp') : a ? (a.installed ? m('bot.engineDesc.localVersion', { version: a.version ?? '' }) : m('bot.engineDesc.notInstalled')) : m('bot.engineDesc.detecting'),
              disabled: e !== 'model' && e !== 'acp' && agents.length > 0 && !a?.installed,
            };
          })}
        />

        {f.engine === 'model' ? (
          <>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label={m('bot.providerLabel')}>
                <select
                  className={`input ${providerMissing ? 'border-warn' : ''}`}
                  value={provider ? f.providerId! : ''}
                  onChange={(e) => {
                    const p = providers.find((x) => x.id === e.target.value);
                    setF({ ...f, providerId: e.target.value || null, modelId: p?.models[0] ?? null });
                  }}
                >
                  <option value="">{m('bot.selectPlaceholder')}</option>
                  {providers.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                </select>
              </Field>
              <Field label={m('bot.modelLabel')}>
                <ModelPicker key={f.providerId ?? ''} models={provider?.models ?? []} value={f.modelId ?? ''} onChange={(v) => setF({ ...f, modelId: v || null })} />
              </Field>
            </div>
            {providerMissing && (
              <p className="rounded-lg bg-warn-soft px-3 py-2 text-xs text-warn">
                {f.providerId ? m('bot.providerDeleted') : m('bot.providerNotSelected')}{m('bot.providerMissingTail')}
              </p>
            )}
            {providers.length === 0 && (
              <p className="rounded-lg bg-warn-soft px-3 py-2 text-xs text-warn">
                {m('bot.noProvidersPrefix')}<Link className="underline" href="/models">{m('bot.noProvidersLink')}</Link>{m('bot.noProvidersSuffix')}
              </p>
            )}
            <ReasoningEffortField value={ac.reasoningEffort ?? null} onChange={(reasoningEffort) => setAc({ reasoningEffort })} />
            <details className="group border-t border-line pt-3">
              <summary className="flex cursor-pointer list-none items-center justify-between text-xs text-muted select-none hover:text-fg group-open:mb-3">
                <span><span className="mr-1 inline-block transition group-open:rotate-90">›</span>{m('bot.advancedModelSummary')}</span>
                <span className="text-[11px] text-muted/80">{[ac.fallbackModel?.modelId ? m('bot.fallbackConfiguredBadge') : null, ac.imageModel?.modelId ? m('bot.imageConfiguredBadge') : null, f.temperature != null ? `T=${f.temperature}` : null, f.maxSteps > 0 ? m('bot.maxStepsBadge', { n: f.maxSteps }) : null].filter(Boolean).join(' · ') || m('bot.defaultValue')}</span>
              </summary>
              <div className="space-y-3">
                <Field label={m('bot.fallbackModelLabel')} hint={m('bot.fallbackModelHint')}>
                  <select
                    className="input"
                    value={ac.fallbackModel ? `${ac.fallbackModel.providerId}::${ac.fallbackModel.modelId}` : ''}
                    onChange={(e) => {
                      const [providerId, ...rest] = e.target.value.split('::');
                      setAc({ fallbackModel: e.target.value ? { providerId, modelId: rest.join('::') } : null });
                    }}
                  >
                    <option value="">{m('bot.fallbackModelOff')}</option>
                    {providers.filter((p) => (p.models ?? []).length > 0).map((p) => (
                      <optgroup key={p.id} label={p.name}>
                        {p.models
                          .filter((modelId) => !(p.id === f.providerId && modelId === f.modelId))
                          .map((modelId) => <option key={modelId} value={`${p.id}::${modelId}`}>{p.name} · {modelId}</option>)}
                      </optgroup>
                    ))}
                    {ac.fallbackModel && !providers.some((p) => p.id === ac.fallbackModel!.providerId && p.models?.includes(ac.fallbackModel!.modelId)) && (
                      <option value={`${ac.fallbackModel.providerId}::${ac.fallbackModel.modelId}`}>{m('bot.fallbackModelDeleted')}</option>
                    )}
                  </select>
                </Field>
                <Field label={m('bot.imageModelLabel')} hint={providers.some((p) => p.kind !== 'anthropic' && (p.imageModels ?? []).length) ? <>{m('bot.imageModelHintReadyPrefix')}<Link className="underline" href="/models?tab=image">{m('bot.imageModelHintReadyLink')}</Link>{m('bot.imageModelHintReadySuffix')}</> : <>{m('bot.imageModelHintEmptyPrefix')}<Link className="underline" href="/models?tab=image">{m('bot.imageModelHintReadyLink')}</Link>{m('bot.imageModelHintEmptySuffix')}</>}>
                  <select
                    className="input"
                    value={ac.imageModel ? `${ac.imageModel.providerId}::${ac.imageModel.modelId}` : ''}
                    onChange={(e) => {
                      const [providerId, ...rest] = e.target.value.split('::');
                      setAc({ imageModel: e.target.value ? { providerId, modelId: rest.join('::') } : null });
                    }}
                  >
                    <option value="">{m('bot.imageModelOff')}</option>
                    {providers.filter((p) => p.kind !== 'anthropic' && (p.imageModels ?? []).length).map((p) => (
                      <optgroup key={p.id} label={p.name}>
                        {p.imageModels.map((imgModel) => <option key={imgModel} value={`${p.id}::${imgModel}`}>{p.name} · {imgModel}</option>)}
                      </optgroup>
                    ))}
                    {ac.imageModel && !providers.some((p) => p.id === ac.imageModel!.providerId && p.imageModels?.includes(ac.imageModel!.modelId)) && (
                      <option value={`${ac.imageModel.providerId}::${ac.imageModel.modelId}`}>{m('bot.imageModelDeleted')}</option>
                    )}
                  </select>
                </Field>
                <div className="grid gap-3 sm:grid-cols-2">
                  <Field label={m('bot.temperatureLabel')}>
                    <input className="input" type="number" step="0.1" min="0" max="2" placeholder={m('bot.defaultValue')} value={f.temperature ?? ''} onChange={(e) => setF({ ...f, temperature: e.target.value === '' ? null : Number(e.target.value) })} />
                  </Field>
                  <Field label={m('bot.maxStepsLabel')} hint={m('bot.maxStepsHint')}>
                    <input className="input" type="number" min="0" value={f.maxSteps} onChange={(e) => setF({ ...f, maxSteps: Math.max(0, Math.floor(Number(e.target.value) || 0)) })} />
                  </Field>
                </div>
              </div>
            </details>
          </>
        ) : (
          <>
            {(() => {
              const cur = agents.find((a) => a.id === f.engine);
              if (cur && !cur.installed) {
                return (
                  <p className="rounded-lg bg-warn-soft px-3 py-2 text-xs text-warn">
                    {m('bot.localNotInstalledPrefix', { name: cur.name })}<Link className="underline" href="/models?tab=local">{m('bot.localNotLoggedInLink')}</Link>{m('bot.localNotInstalledSuffix')}
                  </p>
                );
              }
              if (cur?.installed && cur.auth?.loggedIn === false) {
                return (
                  <p className="rounded-lg bg-warn-soft px-3 py-2 text-xs text-warn">
                    {m('bot.localNotLoggedInPrefix', { name: cur.name })}<Link className="underline" href="/models?tab=local">{m('bot.localNotLoggedInLink')}</Link>{m('bot.localNotLoggedInSuffix')}
                  </p>
                );
              }
              return null;
            })()}
            {f.engine === 'acp' && (
              <div className="space-y-3 rounded-xl border border-line bg-hover/30 p-3">
                <div className="grid gap-3 sm:grid-cols-2">
                  <Field label={m('bot.acpCommandLabel')} hint={m('bot.acpCommandHint')}>
                    <input
                      className="input font-mono text-xs"
                      placeholder="opencode"
                      value={ac.acpCommand ?? ''}
                      onChange={(e) => { setAcpProbeResult(null); setAc({ acpCommand: e.target.value }); }}
                    />
                  </Field>
                  <Field label={m('bot.acpArgsLabel')} hint={m('bot.acpArgsHint')}>
                    <input
                      className="input font-mono text-xs"
                      placeholder="acp"
                      value={(ac.acpArgs ?? []).join(' ')}
                      onChange={(e) => {
                        setAcpProbeResult(null);
                        const parts = e.target.value.trim() ? e.target.value.trim().split(/\s+/) : [];
                        setAc({ acpArgs: parts });
                      }}
                    />
                  </Field>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] text-muted">{m('bot.acpDesc')}</span>
                  <button
                    type="button"
                    disabled={acpProbing || !ac.acpCommand?.trim()}
                    onClick={async () => {
                      setAcpProbing(true);
                      setAcpProbeResult(null);
                      try {
                        const res = await api<{ ok: boolean; agentName?: string; agentVersion?: string; protocolVersion?: number }>('/api/local-agents/acp/probe', {
                          method: 'POST',
                          body: { command: ac.acpCommand?.trim(), args: ac.acpArgs ?? [] },
                        });
                        setAcpProbeResult({
                          ok: true,
                          text: m('bot.acpProbeSuccess', {
                            name: res.agentName ?? ac.acpCommand ?? '',
                            version: res.agentVersion ? ` v${res.agentVersion}` : '',
                            protocol: res.protocolVersion ?? 1,
                          }),
                        });
                      } catch (err: any) {
                        setAcpProbeResult({ ok: false, text: err?.message || m('bot.acpProbeFailed') });
                      } finally {
                        setAcpProbing(false);
                      }
                    }}
                    className="btn-ghost h-7 shrink-0 px-2.5 text-xs"
                  >
                    {acpProbing ? m('bot.acpProbing') : m('bot.acpProbeBtn')}
                  </button>
                </div>
                {acpProbeResult && (
                  <div className={`text-xs ${acpProbeResult.ok ? 'text-ok' : 'text-err'}`}>{acpProbeResult.text}</div>
                )}
              </div>
            )}
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <span className="label">{m('bot.modelLabel')}</span>
                {f.engine === 'deepseek-harness' ? (
                  <>
                    <input aria-label={m('bot.harnessModelAria')} className="input font-mono" placeholder={m('bot.harnessModelPlaceholder')} value={ac.model ?? ''} onChange={(e) => setAc({ model: e.target.value })} />
                    <p className="mt-1 text-xs text-muted">{m('bot.harnessModelHint')}</p>
                  </>
                ) : (
                  <AgentModelPicker key={f.engine} agent={agents.find((a) => a.id === f.engine)} value={ac.model ?? ''} onChange={(model) => setAc({ model })} />
                )}
              </div>
              {f.engine === 'codex' && (
                <Field label={m('bot.sandboxLabel')}>
                  <select className="input" value={ac.sandbox ?? 'workspace-write'} onChange={(e) => setAc({ sandbox: e.target.value as AgentConfig['sandbox'] })}>
                    <option value="read-only">{m('bot.sandbox.readOnly')}</option>
                    <option value="workspace-write">{m('bot.sandbox.workspaceWrite')}</option>
                    <option value="danger-full-access">{m('bot.sandbox.fullAccess')}</option>
                  </select>
                </Field>
              )}
            </div>
            <ReasoningEffortField value={ac.reasoningEffort ?? null} onChange={(reasoningEffort) => setAc({ reasoningEffort })} />
            <Field label={m('bot.cwdLabel')} hint={m('bot.cwdHint')}>
              <input className="input font-mono text-xs" placeholder={`data/agents/${bot.id}`} value={ac.cwd ?? ''} onChange={(e) => setAc({ cwd: e.target.value })} />
            </Field>
          </>
        )}
      </Section>

      <Section
        title={m('bot.section.approval')}
        desc={f.engine === 'codex' ? (cloud ? m('bot.approvalCodexCloudDesc') : m('bot.approvalCodexLocalDesc')) : undefined}
      >
        {(f.engine !== 'codex' || cloud) && (
          <>
            <Choice value={f.approvalMode} onChange={(approvalMode) => setF({ ...f, approvalMode })} options={approvalOptions} />
            <details className="group border-t border-line pt-3">
              <summary className="flex cursor-pointer list-none items-center justify-between text-xs text-muted select-none hover:text-fg group-open:mb-3">
                <span><span className="mr-1 inline-block transition group-open:rotate-90">›</span>{m('bot.customRulesSummary')}</span>
                <span className="text-[11px] tabular-nums text-muted/80">{ruleCount > 0 ? m('bot.ruleCount', { count: ruleCount }) : m('bot.notConfigured')}</span>
              </summary>
              <div className="space-y-3">
                <p className="text-[11px] text-muted">{m('bot.rulesImmediateHint')}</p>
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
                    <div className="label">{m('bot.alwaysAllowLabel')}</div>
                    <div className="flex flex-wrap gap-1.5">
                      {bot.alwaysAllow.map((tool) => (
                        <button key={tool} className="btn py-1 text-xs" onClick={() => patch({ alwaysAllow: bot.alwaysAllow.filter((x) => x !== tool) })}>{toolLabel(tool, locale)} ×</button>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            </details>
          </>
        )}
      </Section>

      <Section title={m('bot.section.cloud')} desc={m('bot.section.cloudDesc')}>
        <div className="space-y-3.5">
          <div className="text-xs font-medium text-muted">{m('bot.sub.cloudComputer')}</div>
          {sandbox && !sandbox.ready && (
            <p className="rounded-lg bg-warn-soft px-3 py-2 text-xs text-warn">{sandbox.message}</p>
          )}
          {local && <Toggle
            checked={ac.cloudComputer !== false}
            onChange={(v) => setAc({ cloudComputer: v })}
            title={m('bot.cloudToggleTitle')}
            desc={m('bot.cloudToggleDesc')}
          />}
          {local && cloud && (
            <Field label={m('bot.deliveryLabel')} hint={m('bot.deliveryHint')}>
              <select className="input" value={ac.deliveryLocation ?? 'cloud'} onChange={(e) => setAc({ deliveryLocation: e.target.value === 'local' ? 'local' : 'cloud' })}>
                <option value="cloud">{m('bot.delivery.cloud')}</option>
                <option value="local">{m('bot.delivery.local')}</option>
              </select>
            </Field>
          )}
          {cloud && browserProfiles.length > 0 && (
            <Field
              label={m('bot.browserProfileLabel')}
              hint={
                <span>
                  {m('bot.browserProfileHint')}{' '}
                  <Link href="/mobile?tab=cloud" className="text-accent hover:underline">
                    {m('bot.manageProfiles')}
                  </Link>
                </span>
              }
            >
              <select
                className="input"
                value={ac.browserProfileId || 'default'}
                onChange={(e) => setAc({ browserProfileId: e.target.value === 'default' ? null : e.target.value })}
              >
                {browserProfiles.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.isDefault ? (locale === 'en' ? 'Default Shared' : p.name) : p.name}
                    {p.description ? ` · ${p.description}` : ''}
                  </option>
                ))}
              </select>
            </Field>
          )}
          {cloud && (
            <details className="group rounded-xl border border-line/70 bg-bg/40 px-3 py-2.5">
              <summary className="flex cursor-pointer list-none items-center justify-between text-xs text-muted select-none hover:text-fg group-open:mb-3">
                <span><span className="mr-1 inline-block transition group-open:rotate-90">›</span>{m('bot.cloudDelegateSummary')}</span>
                <span className="text-[11px] text-muted/80">{ac.cloudDelegate?.modelId ?? m('bot.followMainModel')}</span>
              </summary>
              <Field label={m('bot.cloudDelegateLabel')} hint={m('bot.cloudDelegateHint')}>
                <select
                  className="input"
                  value={ac.cloudDelegate ? `${ac.cloudDelegate.providerId}::${ac.cloudDelegate.modelId}` : ''}
                  onChange={(e) => {
                    const [providerId, ...rest] = e.target.value.split('::');
                    setAc({ cloudDelegate: e.target.value ? { providerId, modelId: rest.join('::') } : null });
                  }}
                >
                  <option value="">{local ? m('bot.followEngine', { engine: engineName }) : m('bot.followMainModel')}</option>
                  {providers.filter((p) => p.models.length).map((p) => (
                    <optgroup key={p.id} label={p.name}>
                      {p.models.map((mod) => <option key={mod} value={`${p.id}::${mod}`}>{p.name} · {mod}</option>)}
                    </optgroup>
                  ))}
                  {ac.cloudDelegate && providers.length > 0 && !providers.some((p) => p.id === ac.cloudDelegate!.providerId) && (
                    <option value={`${ac.cloudDelegate.providerId}::${ac.cloudDelegate.modelId}`}>{m('bot.providerDeletedOpt')}</option>
                  )}
                </select>
              </Field>
            </details>
          )}
        </div>

        <div className="space-y-3.5 border-t border-line pt-4">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-muted">{m('bot.sub.mobileDevice')}</span>
            <Link href="/mobile" className="text-xs text-accent hover:underline">
              {m('bot.manageMobile')}
            </Link>
          </div>
          {mobileDevices.length > 0 ? (
            <>
              <Field label={m('bot.mobileDeviceLabel')} hint={m('bot.mobileDeviceHint')}>
                <select
                  className="input"
                  value={ac.mobileDeviceId || ''}
                  onChange={(e) => setAc({ mobileDeviceId: e.target.value || null })}
                >
                  <option value="">{m('bot.mobileDeviceDefault')}</option>
                  {mobileDevices.map((d) => (
                    <option key={d.id} value={d.id}>
                      {d.name} ({d.os === 'ios' ? 'iOS' : 'Android'} · {d.serial})
                    </option>
                  ))}
                </select>
              </Field>
              <details className="group rounded-xl border border-line/70 bg-bg/40 px-3 py-2.5">
                <summary className="flex cursor-pointer list-none items-center justify-between text-xs text-muted select-none hover:text-fg group-open:mb-3">
                  <span>
                    <span className="mr-1 inline-block transition group-open:rotate-90">›</span>
                    {m('bot.mobileDelegateSummary')}
                  </span>
                  <span className="text-[11px] text-muted/80">{ac.mobileDelegate?.modelId ?? m('bot.followMainModel')}</span>
                </summary>
                <Field label={m('bot.mobileDelegateLabel')} hint={m('bot.mobileDelegateHint')}>
                  <select
                    className="input"
                    value={ac.mobileDelegate ? `${ac.mobileDelegate.providerId}::${ac.mobileDelegate.modelId}` : ''}
                    onChange={(e) => {
                      const [providerId, ...rest] = e.target.value.split('::');
                      setAc({ mobileDelegate: e.target.value ? { providerId, modelId: rest.join('::') } : null });
                    }}
                  >
                    <option value="">{local ? m('bot.followEngine', { engine: engineName }) : m('bot.followMainModel')}</option>
                    {providers.filter((p) => p.models.length).map((p) => (
                      <optgroup key={p.id} label={p.name}>
                        {p.models.map((mod) => (
                          <option key={mod} value={`${p.id}::${mod}`}>
                            {p.name} · {mod}
                          </option>
                        ))}
                      </optgroup>
                    ))}
                    {ac.mobileDelegate && providers.length > 0 && !providers.some((p) => p.id === ac.mobileDelegate!.providerId) && (
                      <option value={`${ac.mobileDelegate.providerId}::${ac.mobileDelegate.modelId}`}>{m('bot.providerDeletedOpt')}</option>
                    )}
                  </select>
                </Field>
              </details>
            </>
          ) : (
            <p className="text-xs text-muted">{m('bot.mobileEmptyHint')}</p>
          )}
        </div>
      </Section>

      <details className="group rounded-2xl border border-line bg-panel px-4 py-3 [&[open]]:pb-4">
        <summary className="cursor-pointer list-none text-sm font-medium text-muted select-none hover:text-fg group-open:mb-3">
          <span className="mr-1.5 inline-block transition group-open:rotate-90">›</span>{m('bot.shareExportSummary')}
        </summary>
        <div className="space-y-3">
          <ShareLink botId={bot.id} />
          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line pt-3">
            <div className="min-w-0 text-sm">
              <div className="font-medium">{m('bot.exportTitle')}</div>
              <div className="text-xs text-muted">{m('bot.exportDesc')}</div>
            </div>
            <button className="btn h-8 px-3 text-xs" onClick={exportTemplate}>{m('bot.exportBtn')}</button>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line pt-3">
            <div className="min-w-0 text-sm">
              <div className="font-medium">{m('bot.duplicateTitle')}</div>
              <div className="text-xs text-muted">{m('bot.duplicateDesc')}</div>
            </div>
            <button className="btn h-8 px-3 text-xs" onClick={duplicate}>{t('copy')}</button>
          </div>
        </div>
      </details>

      <div className="flex items-center justify-between gap-3 rounded-2xl border border-err/25 bg-panel px-4 py-3">
        <div className="min-w-0">
          <div className="text-sm font-medium text-err">{m('bot.deleteSectionTitle')}</div>
          <div className="text-xs text-muted">{m('bot.deleteSectionDesc')}</div>
        </div>
        <button className="btn-danger h-8 shrink-0 px-3 text-xs" onClick={onRemove}>{t('delete')}</button>
      </div>

      {/* 有改动时出现在底部，不用滚到最后找保存按钮 */}
      {(dirty || saved) && (
        <div className="sticky bottom-3 z-10 space-y-1.5 rounded-2xl border border-line bg-panel/95 px-4 py-2.5 shadow-soft backdrop-blur">
          {saveError && dirty && (
            <div className="rounded-lg bg-err/10 px-2.5 py-1.5 text-xs text-err">{m('bot.saveFailed', { error: saveError })}</div>
          )}
          <div className="flex items-center gap-2">
            {dirty ? (
              <>
                <span className="size-2 shrink-0 rounded-full bg-warn" />
                <span className="min-w-0 flex-1 truncate text-sm">{m('bot.unsavedChanges')}</span>
                <button type="button" className="btn" onClick={() => setF(base)} disabled={saving}>{m('bot.discard')}</button>
                <button type="button" className="btn-primary" onClick={save} disabled={saving} title="⌘S">{saving ? t('saving') : t('save')}</button>
              </>
            ) : (
              <span className="flex-1 text-sm text-ok">{m('bot.savedCheck')}</span>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

function MemoryTab({ botId }: { botId: string }) {
  const { locale, t } = useI18n();
  const m = useMessages(botSettingsMessages);
  const [list, setList] = useState<Memory[]>([]);
  const [text, setText] = useState('');
  const [kind, setKind] = useState<MemoryKind | ''>('');
  const [importing, setImporting] = useState(false);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');
  const [promoted, setPromoted] = useState<Record<string, boolean>>({});
  const load = useCallback(() => api<Memory[]>(`/api/bots/${botId}/memories`).then(setList), [botId]);
  useEffect(() => { load(); }, [load]);

  async function addMemory() {
    if (!text.trim()) return;
    await api(`/api/bots/${botId}/memories`, { method: 'POST', body: { content: text.trim(), ...(kind ? { kind } : {}) } });
    setText('');
    load();
  }

  const pending = list.filter((item) => item.trust === 'pending');
  const active = list.filter((item) => item.trust !== 'pending');

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between gap-2">
        <p className="text-xs text-muted">{m('memory.intro')}</p>
        <div className="flex shrink-0 gap-2">
          <button className="btn h-8 px-2.5 text-xs" disabled={busy} title={m('memory.consolidateTitle')} onClick={async () => {
            setBusy(true);
            setNote('');
            try {
              const r = await api<{ skipped?: string; merged: number; updated: number; deleted: number; before: number; after: number }>(`/api/bots/${botId}/memories/consolidate`, { method: 'POST' });
              setNote(r.skipped ?? m('memory.consolidateDone', { merged: r.merged, updated: r.updated, deleted: r.deleted, before: r.before, after: r.after }));
              load();
            } catch (e: any) {
              setNote(String(e?.message ?? e));
            } finally {
              setBusy(false);
            }
          }}>{busy ? m('memory.consolidating') : m('memory.consolidateBtn')}</button>
          <button className="btn h-8 px-2.5 text-xs" onClick={() => setImporting(true)}>{m('memory.importBtn')}</button>
        </div>
      </div>
      {note && <div className="text-xs text-muted">{note}</div>}
      {importing && <MemoryImport botId={botId} onDone={() => { setImporting(false); load(); }} />}
      <div className="flex gap-2">
        <select className="input w-auto shrink-0 text-xs" value={kind} onChange={(e) => setKind(e.target.value as MemoryKind | '')} title={m('memory.kindTitle')}>
          <option value="">{m('memory.kindPlaceholder')}</option>
          {MEMORY_KINDS.map((k) => <option key={k} value={k}>{memoryKindLabel(k, locale)}</option>)}
        </select>
        <input
          className="input text-sm"
          placeholder={m('memory.inputPlaceholder')}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
              e.preventDefault();
              addMemory();
            }
          }}
        />
        <button className="btn-primary shrink-0 px-3 text-xs" disabled={!text.trim()} onClick={addMemory}>{t('add')}</button>
      </div>
      {pending.length > 0 && (
        <div className="space-y-2 rounded-2xl border border-warn/30 bg-warn-soft p-3">
          <div className="text-xs font-medium">{m('memory.pendingTitle', { count: pending.length })}</div>
          <p className="text-xs text-muted">{m('memory.pendingDesc')}</p>
          {pending.map((item) => (
            <div key={item.id} className="flex items-start gap-2 rounded-xl bg-panel/80 p-2.5 text-sm">
              <div className="min-w-0 flex-1">
                <div className="break-words whitespace-pre-wrap">{item.content}</div>
                {item.trustNote && <div className="mt-0.5 text-xs text-warn">{item.trustNote}</div>}
              </div>
              <button className="btn-primary h-7 shrink-0 px-2 text-xs" onClick={async () => { await api(`/api/memories/${item.id}/approve`, { method: 'POST' }); load(); }}>{t('confirm')}</button>
              <button className="btn h-7 shrink-0 px-2 text-xs" onClick={async () => { await api(`/api/memories/${item.id}`, { method: 'DELETE' }); load(); }}>{t('delete')}</button>
            </div>
          ))}
        </div>
      )}
      {active.length === 0 && pending.length === 0 ? (
        <div className="card p-5 text-center text-sm text-muted">{m('memory.empty')}</div>
      ) : active.length > 0 && (
        <div className="card divide-y divide-line overflow-hidden">
          {active.map((item) => (
            <div key={item.id} className="group/mem flex items-start gap-2.5 px-3.5 py-2.5 text-sm transition hover:bg-hover/30">
              <div className="min-w-0 flex-1 break-words whitespace-pre-wrap">
                {item.kind && <span className="mr-1.5 rounded-full bg-hover px-2 py-0.5 align-middle text-[11px] font-medium text-muted">{memoryKindLabel(item.kind, locale)}</span>}
                {item.content}
              </div>
              <div className="flex shrink-0 items-center gap-2 pt-0.5 text-[11px] text-muted">
                <span title={new Date(item.updatedAt ?? item.createdAt).toLocaleString(locale)}>
                  {item.source === 'reflection' ? m('memory.source.reflection') : item.source === 'user' ? m('memory.source.user') : m('memory.source.chat')}
                  {item.conversationId && <> · <Link className="underline" href={`/b/${botId}?c=${item.conversationId}`}>{m('memory.sourceLink')}</Link></>}
                </span>
                <button
                  className={`transition ${promoted[item.id] ? 'text-ok' : 'opacity-65 hover:text-accent group-hover/mem:opacity-100'}`}
                  disabled={promoted[item.id]}
                  title={m('memory.promoteTitle')}
                  onClick={async () => {
                    const r = await api<{ existed?: boolean }>(`/api/memories/${item.id}/promote`, { method: 'POST' });
                    setPromoted((p) => ({ ...p, [item.id]: true }));
                    setNote(r.existed ? m('memory.promoteExisted') : m('memory.promoteDone'));
                  }}
                >
                  {promoted[item.id] ? m('memory.promoted') : m('memory.promote')}
                </button>
                <button className="opacity-65 transition hover:text-err group-hover/mem:opacity-100" onClick={async () => { await api(`/api/memories/${item.id}`, { method: 'DELETE' }); load(); }}>{t('delete')}</button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/** 粘贴别的 AI 助手给出的记忆列表 → 逐条勾选 → 存进这个 Bot 的记忆 */
function MemoryImport({ botId, onDone }: { botId: string; onDone: () => void }) {
  const { t } = useI18n();
  const m = useMessages(botSettingsMessages);
  const exportPrompt = m('memory.exportPrompt');
  const [raw, setRaw] = useState('');
  const [skip, setSkip] = useState<Set<number>>(new Set());
  const [msg, setMsg] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const items = raw
    .split('\n')
    .map((l) => l.replace(/^\s*(?:[-*•·]|\d+[.、)])\s*/, '').replace(/\*\*/g, '').trim())
    .filter((l) => l.length >= 2 && !l.startsWith('#') && !/[:：]$/.test(l));
  const pickedCount = items.length - skip.size;
  async function save() {
    const picked = items.filter((_, i) => !skip.has(i));
    if (!picked.length || saving) return;
    setSaving(true);
    try {
      const r = await api<{ added: number; skipped: number }>(`/api/bots/${botId}/memories/import`, { method: 'POST', body: { items: picked.slice(0, 200) } });
      setMsg(m('memory.importDone', { added: r.added, skipped: r.skipped ? m('memory.importSkipped', { count: r.skipped }) : '' }));
      setTimeout(onDone, 900);
    } finally {
      setSaving(false);
    }
  }
  return (
    <Dialog
      title={m('memory.importTitle')}
      description={m('memory.importDesc')}
      className="max-w-xl"
      onClose={onDone}
      busy={saving}
      footer={
        <>
          <button type="button" className="btn" disabled={saving} onClick={onDone}>{t('cancel')}</button>
          <button type="button" className="btn-primary" disabled={!pickedCount || saving} onClick={save}>
            {saving ? m('memory.importing') : m('memory.importAction', { count: pickedCount ? ` (${pickedCount})` : '' })}
          </button>
        </>
      }
    >
      <div className="space-y-3">
        <div className="text-xs font-medium text-muted">{m('memory.importStep1')}</div>
        <div className="relative">
          <pre className="max-h-36 overflow-auto rounded-xl bg-code p-3 pr-10 text-xs whitespace-pre-wrap">{exportPrompt}</pre>
          <div className="absolute top-1.5 right-1.5"><CopyButton text={exportPrompt} /></div>
        </div>
        <div className="text-xs font-medium text-muted">{m('memory.importStep2')}</div>
        <textarea data-dialog-focus className="input text-sm" rows={5} value={raw} onChange={(e) => { setRaw(e.target.value); setSkip(new Set()); }} placeholder={m('memory.importPlaceholder')} />
        {items.length > 0 && (
          <>
            <div className="text-xs font-medium text-muted">{m('memory.importStep3', { count: pickedCount })}</div>
            <div className="max-h-52 space-y-1 overflow-y-auto rounded-xl border border-line p-2">
              {items.map((x, i) => (
                <label key={i} className="flex items-start gap-2 rounded-lg px-2 py-1 text-sm hover:bg-hover">
                  <input type="checkbox" className="mt-1" checked={!skip.has(i)} onChange={() => { const n = new Set(skip); if (n.has(i)) n.delete(i); else n.add(i); setSkip(n); }} />
                  <span>{x}</span>
                </label>
              ))}
            </div>
          </>
        )}
        {msg && <div className="text-xs text-ok">{msg}</div>}
      </div>
    </Dialog>
  );
}

