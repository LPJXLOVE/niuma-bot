'use client';
import { useDeleteConfirmation } from '@/components/delete-confirmation';
import { useState, type ReactNode } from 'react';
import Link from 'next/link';
import { Avatar } from '@/components/avatar';
import { CheckIcon, PlusIcon, TrashIcon } from '@/components/icons';
import { ImageLimit, type ImageLimitState } from '@/components/image-limit';
import { api, type Bot, type Provider } from '@/lib/api';
import { ChipInput, Editor, Notice, empty, uniq, type ImageTest, type Preset } from './editor';

const DEFAULT_PROMPT = '一只戴着小围巾的橙色猫咪，扁平插画风格，纯色背景';
type Sel = { providerId: string; modelId: string };
const keyOf = (s: Sel) => `${s.providerId}::${s.modelId}`;

/**
 * 「图片模型」标签：图片模型挂在服务商下面登记，但在这里集中管理——
 * 登记 → 测试一张 → 给 Bot 启用，加上团队的每日张数上限。
 */
export function ImageModelsTab({ providers, bots, presets, isAdmin, onReload, onBotsChanged }: { providers: Provider[]; bots: Bot[]; presets: Preset[]; isAdmin: boolean; onReload: () => void; onBotsChanged: (b: Bot[]) => void }) {
  const confirmDelete = useDeleteConfirmation();
  const capable = providers.filter((p) => p.kind !== 'anthropic');
  const rows = capable.flatMap((p) => (p.imageModels ?? []).map((m) => ({ p, m })));
  const [adding, setAdding] = useState<null | { providerId?: string; preset?: Preset }>(rows.length ? null : {});
  const [limit, setLimit] = useState<ImageLimitState | null>(null);
  const [testedOk, setTestedOk] = useState<Set<string>>(new Set());
  const enabledBots = bots.filter((b) => b.agentConfig?.imageModel);
  const usedBy = (s: Sel) => bots.filter((b) => b.agentConfig?.imageModel && keyOf(b.agentConfig.imageModel) === keyOf(s));
  const tested = testedOk.size > 0 || Object.values(limit?.byModel30d ?? {}).some((n) => n > 0);

  async function removeModel(p: Provider, m: string) {
    const users = usedBy({ providerId: p.id, modelId: m });
    if (!await confirmDelete({ title: `从「${p.name}」移除图片模型 ${m}？`, description: users.length ? `${users.map((b) => b.name).join('、')} 正在用它，移除后这些 Bot 就不能画图了。` : undefined, confirmLabel: '移除' })) return;
    await api(`/api/providers/${p.id}`, { method: 'PATCH', body: { imageModels: (p.imageModels ?? []).filter((x) => x !== m) } });
    onReload();
  }

  async function assign(bot: Bot, sel: Sel | null) {
    const updated = await api<Bot>(`/api/bots/${bot.id}`, { method: 'PATCH', body: { agentConfig: { ...bot.agentConfig, imageModel: sel } } });
    onBotsChanged(bots.map((b) => (b.id === bot.id ? updated : b)));
  }

  return (
    <div className="space-y-4">
      {/* 三步进度 */}
      <div className="card grid gap-3 p-4 sm:grid-cols-3">
        <Progress n={1} done={rows.length > 0} title="登记图片模型" desc={rows.length ? `已登记 ${rows.length} 个` : '在服务商下面添加，例如 gpt-image-1'} />
        <Progress n={2} done={tested} title="试生成一张" desc={tested ? '已确认能出图' : '确认 Key 和模型名没问题'} />
        <Progress n={3} done={enabledBots.length > 0} title="给 Bot 启用" desc={enabledBots.length ? `${enabledBots.length} 个 Bot 能画图` : '选了图片模型的 Bot 才能画图'} />
      </div>

      {/* 已登记的图片模型 */}
      <Section
        title="图片模型"
        desc="图片模型挂在服务商下面，用同一个 Key。服务商要提供 OpenAI 兼容的 /images/generations 接口。"
        right={!adding && <button className="btn text-xs" onClick={() => setAdding({})}><PlusIcon className="size-3.5" />添加图片模型</button>}
      >
        {adding && (adding.preset
          ? <Editor initial={{ ...empty, name: adding.preset.name, kind: adding.preset.kind, baseUrl: adding.preset.baseUrl, models: [...adding.preset.models], imageModels: [...(adding.preset.imageModels ?? [])] }} presets={[]} focusImage onCancel={() => setAdding(null)} onSaved={() => { setAdding(null); onReload(); }} />
          : <AddForm providers={capable} presets={presets} initialProvider={adding.providerId} onPreset={(preset) => setAdding({ preset })} onCancel={rows.length ? () => setAdding(null) : undefined} onSaved={() => { setAdding(null); onReload(); }} />)}

        {rows.length > 0 && (
          <div className="divide-y divide-line overflow-hidden rounded-xl border border-line">
            {rows.map(({ p, m }) => (
              <ModelRow key={`${p.id}::${m}`} p={p} m={m} users={usedBy({ providerId: p.id, modelId: m })} count={limit?.byModel30d?.[m] ?? 0}
                onTested={() => setTestedOk((s) => new Set(s).add(`${p.id}::${m}`))} onRemove={() => removeModel(p, m)} />
            ))}
          </div>
        )}
      </Section>

      {/* 哪些 Bot 能画图 */}
      {rows.length > 0 && bots.length > 0 && (
        <Section title="哪些 Bot 能画图" desc="选了图片模型，Bot 就多一个「生成图片」的能力；不选就不能画图。也可以在每个 Bot 的设置里改。">
          <div className="divide-y divide-line overflow-hidden rounded-xl border border-line">
            {bots.map((b) => <BotRow key={b.id} bot={b} rows={rows} onChange={(sel) => assign(b, sel)} />)}
          </div>
        </Section>
      )}

      <ImageLimit isAdmin={isAdmin} onLoaded={setLimit} />
    </div>
  );
}

function Section({ title, desc, right, children }: { title: string; desc?: ReactNode; right?: ReactNode; children: ReactNode }) {
  return (
    <section className="card space-y-3 p-4 sm:p-5">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h2 className="font-semibold">{title}</h2>
          {desc && <p className="mt-0.5 text-xs text-muted">{desc}</p>}
        </div>
        {right}
      </div>
      {children}
    </section>
  );
}

function Progress({ n, done, title, desc }: { n: number; done: boolean; title: string; desc: string }) {
  return (
    <div className="flex items-start gap-2.5">
      <span className={`flex size-6 shrink-0 items-center justify-center rounded-full text-xs font-semibold ${done ? 'bg-accent text-white' : 'bg-active text-muted'}`}>{done ? <CheckIcon className="size-3.5" /> : n}</span>
      <div className="min-w-0">
        <div className={`text-sm font-medium ${done ? '' : 'text-fg/80'}`}>{title}</div>
        <div className="text-xs text-muted">{desc}</div>
      </div>
    </div>
  );
}

/** 添加：选已有服务商 + 填模型名；还没接入的服务商就走预设，打开完整的服务商表单 */
function AddForm({ providers, presets, initialProvider, onPreset, onCancel, onSaved }: { providers: Provider[]; presets: Preset[]; initialProvider?: string; onPreset: (p: Preset) => void; onCancel?: () => void; onSaved: () => void }) {
  const [providerId, setProviderId] = useState(initialProvider ?? providers[0]?.id ?? '');
  const p = providers.find((x) => x.id === providerId);
  const [models, setModels] = useState<string[]>([]);
  const [price, setPrice] = useState(p?.imagePriceUsd == null ? '' : String(p.imagePriceUsd));
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  // 这家服务商在预设里的推荐图片模型（只是常见名字，以服务商文档为准）
  const suggest = p ? (presets.find((pr) => pr.baseUrl === p.baseUrl)?.imageModels ?? []).filter((m) => !(p.imageModels ?? []).includes(m) && !models.includes(m)) : [];
  const imagePresets = presets.filter((pr) => pr.kind !== 'anthropic' && (pr.imageModels ?? []).length && !providers.some((x) => x.baseUrl === pr.baseUrl));
  const priceBad = price !== '' && !(Number(price) >= 0);

  async function save() {
    if (!p || !models.length || priceBad) return;
    setBusy(true); setErr(null);
    try {
      await api(`/api/providers/${p.id}`, { method: 'PATCH', body: { imageModels: uniq([...(p.imageModels ?? []), ...models]), imagePriceUsd: price.trim() === '' ? null : Number(price) } });
      onSaved();
    } catch (e: any) { setErr(e.message); setBusy(false); }
  }

  return (
    <div className="space-y-3 rounded-xl bg-bg p-3.5">
      {providers.length > 0 ? (
        <>
          <div className="grid gap-3 sm:grid-cols-[200px_1fr]">
            <label>
              <span className="label">服务商</span>
              <select className="input" value={providerId} onChange={(e) => { setProviderId(e.target.value); const np = providers.find((x) => x.id === e.target.value); setPrice(np?.imagePriceUsd == null ? '' : String(np.imagePriceUsd)); setModels([]); }}>
                {providers.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
              </select>
            </label>
            <div>
              <span className="label">模型名（回车添加，可以加多个）</span>
              <ChipInput values={models} onChange={setModels} placeholder="例如 gpt-image-1" />
            </div>
          </div>
          {p && !suggest.length && !(presets.find((pr) => pr.baseUrl === p.baseUrl)?.imageModels ?? []).length && (
            <div className="text-xs text-muted">不确定「{p.name}」有没有图片接口：添加后点「试生成」确认，不行就移除。</div>
          )}
          {suggest.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted">
              常见：{suggest.map((m) => <button key={m} className="rounded-full border border-dashed border-line px-2 py-0.5 font-mono hover:border-accent hover:text-accent" onClick={() => setModels(uniq([...models, m]))}>+ {m}</button>)}
            </div>
          )}
          <div className="flex flex-wrap items-center gap-2">
            <label className="flex items-center gap-2 text-xs text-muted">
              单张估价
              <span className="relative">
                <span className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2">$</span>
                <input className={`input w-24 py-1 pl-6 text-sm ${priceBad ? 'border-err' : ''}`} type="number" min="0" step="0.001" placeholder="0.04" value={price} onChange={(e) => setPrice(e.target.value)} />
              </span>
            </label>
            <span className="text-xs text-muted">只用来估算花费，可不填</span>
            <div className="ml-auto flex gap-2">
              {onCancel && <button className="btn" onClick={onCancel}>取消</button>}
              <button className="btn-primary" disabled={!models.length || priceBad || busy} onClick={save}>{busy ? '保存中…' : '添加'}</button>
            </div>
          </div>
          {err && <Notice tone="err">{err}</Notice>}
        </>
      ) : (
        <p className="text-sm text-muted">还没有能画图的服务商（Anthropic 原生接口不提供图片生成）。从下面选一家接入：</p>
      )}
      {imagePresets.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 border-t border-line pt-3 text-xs text-muted">
          {providers.length > 0 ? '或者接入新的服务商：' : ''}
          {imagePresets.map((pr) => <button key={pr.name} className="btn text-xs" onClick={() => onPreset(pr)}>{pr.name}</button>)}
          <button className="btn text-xs" onClick={() => onPreset({ name: '', kind: 'openai-compatible', baseUrl: '', models: [], imageModels: [] })}>其他…</button>
        </div>
      )}
    </div>
  );
}

function ModelRow({ p, m, users, count, onTested, onRemove }: { p: Provider; m: string; users: Bot[]; count: number; onTested: () => void; onRemove: () => void }) {
  const [open, setOpen] = useState(false);
  const [prompt, setPrompt] = useState(DEFAULT_PROMPT);
  const [busy, setBusy] = useState(false);
  const [img, setImg] = useState<ImageTest | null>(null);
  async function test() {
    setBusy(true); setImg(null);
    try {
      const r = await api<ImageTest>(`/api/providers/${p.id}/test-image`, { method: 'POST', body: { modelId: m, prompt: prompt.trim().length >= 2 ? prompt.trim().slice(0, 300) : undefined } });
      setImg(r); if (r.ok) onTested();
    } catch (e: any) { setImg({ ok: false, error: e.message, latencyMs: 0 }); }
    finally { setBusy(false); }
  }
  return (
    <div className="bg-panel">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 px-3.5 py-3">
        <div className="min-w-0 flex-1">
          <div className="truncate font-mono text-sm">{m}</div>
          <div className="text-xs text-muted">{p.name}{p.imagePriceUsd != null && ` · $${p.imagePriceUsd}/张`}{count > 0 && ` · 近 30 天 ${count} 张`}</div>
        </div>
        {users.length > 0
          ? <div className="flex items-center gap-1" title={users.map((b) => b.name).join('、')}>
              <div className="flex -space-x-1.5">{users.slice(0, 4).map((b) => <Avatar key={b.id} id={b.id} emoji={b.avatar} size={20} />)}</div>
              <span className="text-xs text-muted">{users.length} 个 Bot</span>
            </div>
          : <span className="text-xs text-muted">没有 Bot 在用</span>}
        <div className="flex gap-1">
          <button className={`btn text-xs ${open ? 'bg-hover' : ''}`} onClick={() => setOpen(!open)}>试生成</button>
          <button className="icon-btn hover:text-err" onClick={onRemove} title="移除" aria-label={`移除 ${m}`}><TrashIcon className="size-4" /></button>
        </div>
      </div>
      {open && (
        <div className="space-y-2.5 border-t border-line bg-bg/60 px-3.5 py-3">
          <div className="flex flex-wrap gap-2">
            <input className="input min-w-0 flex-1 py-1.5 text-sm" value={prompt} onChange={(e) => setPrompt(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && !busy) test(); }} placeholder="描述想要的画面" />
            <button className="btn-primary text-sm" disabled={busy} onClick={test}>{busy ? '生成中…' : '生成一张'}</button>
          </div>
          <div className="text-xs text-muted">会真的调用服务商、按 1 张计费，也计入每日张数。</div>
          {busy && <div className="size-32 animate-pulse rounded-lg bg-active" />}
          {img && (img.ok ? (
            <div className="flex flex-wrap items-end gap-3">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <a href={img.dataUrl} target="_blank" rel="noreferrer"><img src={img.dataUrl} alt="测试图片" className="size-40 rounded-lg border border-line object-cover" /></a>
              <div className="space-y-0.5 text-xs"><div className="font-medium text-accent">✓ {img.model} 能出图</div><div className="text-muted">耗时 {(img.latencyMs / 1000).toFixed(1)} 秒{img.width && img.height ? ` · ${img.width}×${img.height}` : ''}</div></div>
            </div>
          ) : (
            <Notice tone="err">
              <div className="break-words">{img.error}</div>
              <div className="mt-0.5 text-muted">检查：Key 要有图片生成权限；模型名要和服务商文档一致；这家是否提供 OpenAI 兼容的 /images/generations 接口。</div>
            </Notice>
          ))}
        </div>
      )}
    </div>
  );
}

function BotRow({ bot, rows, onChange }: { bot: Bot; rows: { p: Provider; m: string }[]; onChange: (s: Sel | null) => Promise<void> }) {
  const [state, setState] = useState<'idle' | 'saving' | 'saved' | { err: string }>('idle');
  const cur = bot.agentConfig?.imageModel ?? null;
  const missing = cur && !rows.some(({ p, m }) => p.id === cur.providerId && m === cur.modelId);
  async function change(v: string) {
    setState('saving');
    const [providerId, ...rest] = v.split('::');
    try { await onChange(v ? { providerId, modelId: rest.join('::') } : null); setState('saved'); setTimeout(() => setState('idle'), 1500); }
    catch (e: any) { setState({ err: e.message }); }
  }
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 bg-panel px-3.5 py-2.5">
      <Avatar id={bot.id} emoji={bot.avatar} size={28} />
      <Link href={`/b/${bot.id}?settings=基本设置`} className="min-w-24 flex-1 truncate text-sm hover:underline">{bot.name}</Link>
      {state === 'saving' && <span className="text-xs text-muted">保存中…</span>}
      {state === 'saved' && <span className="text-xs text-accent">✓ 已保存</span>}
      {typeof state === 'object' && <span className="text-xs text-err">{state.err}</span>}
      <select className={`input w-full py-1 text-xs sm:w-auto ${cur ? 'font-mono' : 'text-muted'}`} value={cur ? keyOf(cur) : ''} disabled={state === 'saving'} onChange={(e) => change(e.target.value)}>
        <option value="">不能画图</option>
        {rows.map(({ p, m }) => <option key={`${p.id}::${m}`} value={`${p.id}::${m}`}>{m}（{p.name}）</option>)}
        {missing && <option value={keyOf(cur)}>（已移除的模型，现在不能画图）</option>}
      </select>
    </div>
  );
}
