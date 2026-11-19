'use client';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';
import { Avatar } from '@/components/avatar';
import { PageHeader } from '@/components/shell';
import { API_URL, api, refreshSidebar, type Bot, type Provider } from '@/lib/api';
import { isGrokRosterFile, readGrokRoster } from './grok-roster';

type Template = { id: string; name: string; avatar: string; summary: string; role: string; engine: 'model' | 'codex' | 'claude-code' | 'antigravity'; skills: number; routines: number };
type ImportResult = { bot: Bot; notes: string[] };
type GrokChoice = { id: string; name: string; request: { template: unknown } | { grokBotId: string } };

export default function NewBotPage() {
  const router = useRouter();
  const [bots, setBots] = useState<Bot[]>([]);
  const [providers, setProviders] = useState<Provider[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [templates, setTemplates] = useState<Template[]>([]);
  const [busy, setBusy] = useState(false);
  const [grokBots, setGrokBots] = useState<GrokChoice[]>([]);
  const [grokSelection, setGrokSelection] = useState('');
  const [canReadLocal, setCanReadLocal] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const rosterRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const localHosts = ['localhost', '127.0.0.1', '[::1]'];
    setCanReadLocal(localHosts.includes(window.location.hostname) &&
      localHosts.includes(new URL(API_URL || window.location.origin).hostname));
    api<Bot[]>('/api/bots').then(setBots).catch((e) => setError(e.message));
    api<Provider[]>('/api/providers').then(setProviders).catch(() => {});
    api<Template[]>('/api/templates').then(setTemplates).catch(() => {});
  }, []);

  const done = (r: ImportResult) => {
    refreshSidebar();
    if (r.notes.length) {
      try { sessionStorage.setItem(`bot-import-notes:${r.bot.id}`, JSON.stringify(r.notes)); } catch {}
    }
    router.push(`/b/${r.bot.id}?settings=基本设置`);
  };
  async function run(body: unknown) {
    setBusy(true);
    setError(null);
    try {
      done(await api<ImportResult>('/api/bots/import', { method: 'POST', body }));
    } catch (e: any) {
      setError(e.message);
    }
    setBusy(false);
  }
  async function blank() {
    const p = providers.find((x) => x.models.length) ?? providers[0];
    try {
      const bot = await api<Bot>('/api/bots', { method: 'POST', body: { name: '新 Bot', avatar: 'img:bot-gray', role: '', approvalMode: 'smart', providerId: p?.id ?? null, modelId: p?.models[0] ?? null } });
      done({ bot, notes: [] });
    } catch (e: any) {
      setError(e.message);
    }
  }
  async function importFile(file: File) {
    let template: unknown;
    try {
      template = JSON.parse((await file.text()).replace(/^\uFEFF/, ''));
    } catch {
      return setError('文件不是有效的 JSON');
    }
    const roster = readGrokRoster(template);
    if (roster !== null) return showFileRoster(roster);
    await run({ template });
  }

  function showRoster(roster: typeof grokBots) {
    setGrokBots(roster);
    setGrokSelection(roster.length === 1 ? roster[0].id : '');
    setError(roster.length ? null : '本地名单里没有可迁移的个人 Bot。');
  }

  function showFileRoster(roster: NonNullable<ReturnType<typeof readGrokRoster>>) {
    showRoster(roster.map(({ name, template }, index) => ({ id: String(index), name, request: { template } })));
  }

  async function loadLocalRoster() {
    setBusy(true);
    setError(null);
    setGrokBots([]);
    try {
      const list = await api<{ id: string; name: string }[]>('/api/bots/import/grok-local', { method: 'POST', body: {} });
      showRoster(list.map(({ id, name }) => ({ id, name, request: { grokBotId: id } })));
    } catch (e) {
      setError(e instanceof Error ? e.message : '无法读取 Grok Bot 名单');
    } finally {
      setBusy(false);
    }
  }

  async function importRoster(files: FileList) {
    setError(null);
    setGrokBots([]);
    const candidates = Array.from(files).filter((file) => isGrokRosterFile(file.name));
    if (!candidates.length) return setError('找不到 Grok Bot 名单。请选择 sand-client-persistence 文件夹。');
    setBusy(true);
    const results = await Promise.allSettled(candidates.map(async (file) => readGrokRoster(JSON.parse(await file.text()))));
    const rosters = results.flatMap((result) => result.status === 'fulfilled' && result.value !== null ? [result.value] : []);
    setBusy(false);
    if (!rosters.length) return setError('无法读取 Grok Bot 名单。请先打开本地 Grok Bot，让名单加载完成。');
    showFileRoster(rosters.flat());
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <PageHeader title="新建 Bot" />
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-2xl space-y-6 px-4 py-8">
          <div className="text-center">
            <h1 className="text-2xl font-semibold">添加一位 AI 同事</h1>
            <p className="mt-1 text-muted">选一个模板开始，之后可以随时修改角色和模型。</p>
          </div>
          {error && <div className="text-center text-err">{error}</div>}
          {providers.length === 0 && (
            <div className="rounded-2xl bg-hover px-4 py-3 text-center text-sm text-muted">
              还没有接入模型服务商：可以直接用下面的 Codex / Claude Code / Antigravity 模板（驱动本机已登录的 Agent），或者 <Link href="/models" className="font-medium text-accent">接入模型 API →</Link>
            </div>
          )}
          <div className="grid gap-3 sm:grid-cols-2">
            {templates.map((t) => (
              <button key={t.id} disabled={busy} onClick={() => run({ templateId: t.id })} className="flex gap-3 rounded-2xl border border-line p-4 text-left transition hover:bg-hover">
                <Avatar id={t.name} emoji={t.avatar} size={44} />
                <span className="min-w-0">
                  <span className="flex flex-wrap items-center gap-1.5 font-medium">
                    {t.name}
                    {t.engine !== 'model' && <span className="rounded-full bg-accent-soft px-1.5 py-0.5 text-[10px] text-accent">本机 Agent</span>}
                  </span>
                  <span className="line-clamp-2 text-sm text-muted">{t.summary || t.role}</span>
                  {(t.skills > 0 || t.routines > 0) && (
                    <span className="mt-1 block text-xs text-muted">{[t.skills && `${t.skills} 个技能`, t.routines && `${t.routines} 个定时任务`].filter(Boolean).join(' · ')}</span>
                  )}
                </span>
              </button>
            ))}
            <button onClick={blank} disabled={busy} className="flex items-center justify-center gap-2 rounded-2xl border border-dashed border-line p-4 text-muted transition hover:bg-hover">
              ＋ 空白 Bot
            </button>
            <button onClick={() => fileRef.current?.click()} disabled={busy} className="flex items-center justify-center gap-2 rounded-2xl border border-dashed border-line p-4 text-muted transition hover:bg-hover" title="支持 OpenBot 模板和 Grok Bot 模板 JSON">
              ⤓ 导入模板文件
            </button>
            <input ref={fileRef} type="file" accept=".json,.blob,application/json" className="hidden" onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) importFile(f); }} />
          </div>
          <section className="space-y-3 rounded-2xl border border-line p-4">
            <h2 className="font-medium">从本机 Grok Bot 迁移</h2>
            <p className="text-sm text-muted">打开 Grok Bot 并等名单加载后，即可迁移所选 Bot 的名称和角色说明。</p>
            <div className="flex flex-wrap gap-2">
              {canReadLocal && <button type="button" className="btn-primary" disabled={busy} onClick={loadLocalRoster}>读取本机 Grok Bot</button>}
              <button type="button" className="btn" disabled={busy} onClick={() => rosterRef.current?.click()}>手动选择缓存文件夹</button>
            </div>
            <input ref={rosterRef} type="file" {...{ webkitdirectory: '' }} className="hidden" onChange={(e) => {
              if (e.target.files?.length) void importRoster(e.target.files);
              e.target.value = '';
            }} />
            {grokBots.length > 0 && (
              <form className="flex flex-wrap gap-2" onSubmit={(e) => {
                e.preventDefault();
                const selected = grokBots.find((bot) => bot.id === grokSelection);
                if (selected && !busy) void run(selected.request);
              }}>
                <select aria-label="要迁移的 Grok Bot" className="input min-w-0 flex-1" value={grokSelection} onChange={(e) => setGrokSelection(e.target.value)}>
                  <option value="">选择要迁移的 Bot</option>
                  {grokBots.map((bot) => <option key={bot.id} value={bot.id}>{bot.name}</option>)}
                </select>
                <button className="btn-primary" disabled={busy || !grokSelection}>迁移 Bot</button>
              </form>
            )}
          </section>
          <div className="space-y-2">
            <form className="flex gap-2" onSubmit={(e) => {
              e.preventDefault();
              const link = String(new FormData(e.currentTarget).get('link') ?? '').trim();
              if (link && !busy) void run({ link });
            }}>
              <input name="link" className="input min-w-0" aria-label="Bot 模板分享链接或 ID" placeholder="粘贴 OpenBot 或 Grok Bot 分享链接" disabled={busy} />
              <button className="btn shrink-0" disabled={busy}>导入</button>
            </form>
            <p className="text-xs text-muted">Grok Bot 公开链接会导入名称和简介。用「导入模板文件」可同时带入模板中的角色指令、技能、记忆和定时任务。</p>
          </div>
          {bots.length > 0 && <p className="text-center text-sm text-muted">你已经有 {bots.length} 个 Bot。</p>}
        </div>
      </div>
    </div>
  );
}
