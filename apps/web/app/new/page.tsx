'use client';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';
import { Avatar } from '@/components/avatar';
import { PageHeader } from '@/components/shell';
import { api, refreshSidebar, type Bot, type Provider } from '@/lib/api';

type Template = { id: string; name: string; avatar: string; summary: string; role: string; engine: 'model' | 'codex' | 'claude-code'; skills: number; routines: number };
type ImportResult = { bot: Bot; notes: string[] };

export default function NewBotPage() {
  const router = useRouter();
  const [bots, setBots] = useState<Bot[]>([]);
  const [providers, setProviders] = useState<Provider[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [templates, setTemplates] = useState<Template[]>([]);
  const [busy, setBusy] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    api<Bot[]>('/api/bots').then(setBots).catch((e) => setError(e.message));
    api<Provider[]>('/api/providers').then(setProviders).catch(() => {});
    api<Template[]>('/api/templates').then(setTemplates).catch(() => {});
  }, []);

  const done = (r: ImportResult) => {
    refreshSidebar();
    if (r.notes.length) alert(r.notes.join('\n'));
    router.push(`/b/${r.bot.id}/settings`);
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
      template = JSON.parse(await file.text());
    } catch {
      return setError('文件不是有效的 JSON');
    }
    await run({ template });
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
              还没有接入模型服务商：可以直接用下面的 Codex / Claude Code 模板（驱动本机已登录的 Agent），或者 <Link href="/models" className="font-medium text-accent">接入模型 API →</Link>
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
            <button onClick={() => fileRef.current?.click()} disabled={busy} className="flex items-center justify-center gap-2 rounded-2xl border border-dashed border-line p-4 text-muted transition hover:bg-hover" title="导入别人分享的 .openbot.json 模板">
              ⤓ 导入模板文件
            </button>
            <input ref={fileRef} type="file" accept=".json,application/json" className="hidden" onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) importFile(f); }} />
          </div>
          <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); const v = new FormData(e.currentTarget).get('link'); if (v) run({ link: String(v).trim() }); }}>
            <input name="link" className="input" placeholder="粘贴模板分享链接或分享 ID" />
            <button className="btn shrink-0" disabled={busy}>导入</button>
          </form>
          {bots.length > 0 && <p className="text-center text-sm text-muted">你已经有 {bots.length} 个 Bot。</p>}
        </div>
      </div>
    </div>
  );
}
