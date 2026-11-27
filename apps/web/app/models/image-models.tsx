'use client';
import { useDeleteConfirmation } from '@/components/delete-confirmation';
import { Dialog } from '@/components/dialog';
import { useState, type ReactNode } from 'react';
import Link from 'next/link';
import { Avatar } from '@/components/avatar';
import { CheckIcon, PlusIcon, TrashIcon } from '@/components/icons';
import { ImageLimit, type ImageLimitState } from '@/components/image-limit';
import { api, type Bot, type Provider } from '@/lib/api';
import { useI18n, useMessages } from '@/lib/i18n';
import { pagesMessages } from '@/lib/i18n/locales/pages';
import { ChipInput, Editor, Notice, empty, uniq, type ImageTest, type Preset } from './editor';

type Sel = { providerId: string; modelId: string };
const keyOf = (s: Sel) => `${s.providerId}::${s.modelId}`;

/**
 * 「图片模型」标签：集中管理图片模型——
 * 登记 → 试生成 → 分配给 Bot，以及团队 24 小时生图上限。
 */
export function ImageModelsTab({ providers, bots, presets, isAdmin, onReload, onBotsChanged }: { providers: Provider[]; bots: Bot[]; presets: Preset[]; isAdmin: boolean; onReload: () => void; onBotsChanged: (b: Bot[]) => void }) {
  const { t: tc } = useI18n();
  const t = useMessages(pagesMessages);
  const confirmDelete = useDeleteConfirmation();
  const capable = providers.filter((p) => p.kind !== 'anthropic');
  const rows = capable.flatMap((p) => (p.imageModels ?? []).map((m) => ({ p, m })));
  const [adding, setAdding] = useState<null | { providerId?: string; preset?: Preset }>(null);
  const [limit, setLimit] = useState<ImageLimitState | null>(null);
  const [testedOk, setTestedOk] = useState<Set<string>>(new Set());
  const enabledBots = bots.filter((b) => b.agentConfig?.imageModel);
  const usedBy = (s: Sel) => bots.filter((b) => b.agentConfig?.imageModel && keyOf(b.agentConfig.imageModel) === keyOf(s));
  const tested = testedOk.size > 0 || Object.values(limit?.byModel30d ?? {}).some((n) => n > 0);
  const setupDone = rows.length > 0 && tested && enabledBots.length > 0;

  async function removeModel(p: Provider, m: string) {
    const users = usedBy({ providerId: p.id, modelId: m });
    if (!await confirmDelete({ title: t('models.img.removeTitle', { model: m }), description: users.length ? t('models.img.removeUsedDesc', { bots: users.map((b) => b.name).join(tc('activity.listSep')) }) : undefined, confirmLabel: tc('remove') })) return;
    await api(`/api/providers/${p.id}`, { method: 'PATCH', body: { imageModels: (p.imageModels ?? []).filter((x) => x !== m) } });
    onReload();
  }

  async function assign(bot: Bot, sel: Sel | null) {
    const updated = await api<Bot>(`/api/bots/${bot.id}`, { method: 'PATCH', body: { agentConfig: { ...bot.agentConfig, imageModel: sel } } });
    onBotsChanged(bots.map((b) => (b.id === bot.id ? updated : b)));
  }

  return (
    <div className="space-y-4">
      {/* 新手三步引导：全部完成后自动隐藏 */}
      {!setupDone && (
        <div className="card grid gap-3 p-4 sm:grid-cols-3">
          <Progress n={1} done={rows.length > 0} title={t('models.img.step1Title')} desc={rows.length ? t('models.img.step1Done', { n: rows.length }) : t('models.img.step1Todo')} />
          <Progress n={2} done={tested} title={t('models.img.step2Title')} desc={tested ? t('models.img.step2Done') : t('models.img.step2Todo')} />
          <Progress n={3} done={enabledBots.length > 0} title={t('models.img.step3Title')} desc={enabledBots.length ? t('models.img.step3Done', { n: enabledBots.length }) : t('models.img.step3Todo')} />
        </div>
      )}

      {/* 已登记的图片模型 */}
      <Section
        title={t('models.tab.image')}
        desc={t('models.img.sectionDesc')}
        right={
          <button type="button" className="btn-primary h-8 px-2.5 text-xs" onClick={() => setAdding({})}>
            <PlusIcon className="size-3.5" /> {t('models.img.addBtn')}
          </button>
        }
      >
        {rows.length > 0 ? (
          <div className="divide-y divide-line overflow-hidden rounded-xl border border-line">
            {rows.map(({ p, m }) => (
              <ModelRow
                key={`${p.id}::${m}`}
                p={p}
                m={m}
                users={usedBy({ providerId: p.id, modelId: m })}
                count={limit?.byModel30d?.[m] ?? 0}
                onTested={() => setTestedOk((s) => new Set(s).add(`${p.id}::${m}`))}
                onRemove={() => removeModel(p, m)}
              />
            ))}
          </div>
        ) : (
          <div className="rounded-xl bg-hover/40 px-4 py-6 text-center text-xs text-muted">
            {t('models.img.empty')}
          </div>
        )}
      </Section>

      {/* Bot 分配 */}
      {rows.length > 0 && bots.length > 0 && (
        <Section
          title={t('models.img.assignTitle')}
          desc={t('models.img.assignDesc')}
          right={<span className="rounded-full bg-hover px-2.5 py-1 text-xs tabular-nums text-muted">{t('models.img.enabledCount', { enabled: enabledBots.length, total: bots.length })}</span>}
        >
          <div className="divide-y divide-line overflow-hidden rounded-xl border border-line">
            {bots.map((b) => <BotRow key={b.id} bot={b} rows={rows} onChange={(sel) => assign(b, sel)} />)}
          </div>
        </Section>
      )}

      <ImageLimit isAdmin={isAdmin} onLoaded={setLimit} />

      {adding && (adding.preset ? (
        <Editor
          initial={{ ...empty, name: adding.preset.name, kind: adding.preset.kind, baseUrl: adding.preset.baseUrl, models: [...adding.preset.models], imageModels: [...(adding.preset.imageModels ?? [])] }}
          presets={[]}
          focusImage
          onCancel={() => setAdding(null)}
          onSaved={() => { setAdding(null); onReload(); }}
        />
      ) : (
        <AddImageModelDialog
          providers={capable}
          presets={presets}
          initialProvider={adding.providerId}
          onPreset={(preset) => setAdding({ preset })}
          onClose={() => setAdding(null)}
          onSaved={() => { setAdding(null); onReload(); }}
        />
      ))}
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

/** 添加图片模型弹窗：选择已有服务商填模型名，或按预设新建服务商 */
function AddImageModelDialog({ providers, presets, initialProvider, onPreset, onClose, onSaved }: { providers: Provider[]; presets: Preset[]; initialProvider?: string; onPreset: (p: Preset) => void; onClose: () => void; onSaved: () => void }) {
  const { t: tc } = useI18n();
  const t = useMessages(pagesMessages);
  const [providerId, setProviderId] = useState(initialProvider ?? providers[0]?.id ?? '');
  const p = providers.find((x) => x.id === providerId);
  const [models, setModels] = useState<string[]>([]);
  const [price, setPrice] = useState(p?.imagePriceUsd == null ? '' : String(p.imagePriceUsd));
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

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
    <Dialog
      title={t('models.img.addBtn')}
      description={t('models.img.addDialogDesc')}
      className="max-w-xl"
      onClose={onClose}
      busy={busy}
      footer={
        <>
          <button type="button" className="btn" disabled={busy} onClick={onClose}>{tc('cancel')}</button>
          {providers.length > 0 && (
            <button type="button" className="btn-primary" disabled={!models.length || priceBad || busy} onClick={save}>
              {busy ? tc('saving') : tc('add')}
            </button>
          )}
        </>
      }
    >
      <div className="space-y-4">
        {providers.length > 0 ? (
          <>
            <div className="grid gap-3 sm:grid-cols-[180px_1fr]">
              <label className="block">
                <span className="label">{t('models.img.providerLabel')}</span>
                <select className="input" value={providerId} onChange={(e) => { setProviderId(e.target.value); const np = providers.find((x) => x.id === e.target.value); setPrice(np?.imagePriceUsd == null ? '' : String(np.imagePriceUsd)); setModels([]); }}>
                  {providers.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
                </select>
              </label>
              <div>
                <span className="label">{t('models.img.modelNameLabel')}</span>
                <ChipInput values={models} onChange={setModels} placeholder={t('models.editor.imagePlaceholder')} />
              </div>
            </div>
            {p && !suggest.length && !(presets.find((pr) => pr.baseUrl === p.baseUrl)?.imageModels ?? []).length && (
              <p className="text-xs text-muted">{t('models.img.unsureHint', { name: p.name })}</p>
            )}
            {suggest.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted">
                <span>{t('models.img.commonLabel')}</span>
                {suggest.map((m) => (
                  <button key={m} type="button" className="rounded-full border border-dashed border-line px-2 py-0.5 font-mono hover:border-accent hover:text-accent" onClick={() => setModels(uniq([...models, m]))}>
                    + {m}
                  </button>
                ))}
              </div>
            )}
            <div className="flex flex-wrap items-center gap-2.5">
              <label className="flex items-center gap-2 text-xs text-muted">
                <span>{t('models.editor.imagePrice')}</span>
                <span className="relative">
                  <span className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2">$</span>
                  <input className={`input w-24 py-1 pl-6 text-sm ${priceBad ? 'border-err' : ''}`} type="number" min="0" step="0.001" placeholder="0.04" value={price} onChange={(e) => setPrice(e.target.value)} />
                </span>
              </label>
              <span className="text-xs text-muted">{t('models.img.priceHint')}</span>
            </div>
            {err && <Notice tone="err">{err}</Notice>}
          </>
        ) : (
          <p className="text-sm text-muted">{t('models.img.noCapableProvider')}</p>
        )}
        {imagePresets.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5 border-t border-line pt-3 text-xs text-muted">
            {providers.length > 0 && <span>{t('models.img.orNewProvider')}</span>}
            {imagePresets.map((pr) => (
              <button key={pr.name} type="button" className="btn h-7 px-2.5 text-xs" onClick={() => onPreset(pr)}>
                {pr.name}
              </button>
            ))}
            <button type="button" className="btn h-7 px-2.5 text-xs" onClick={() => onPreset({ name: '', kind: 'openai-compatible', baseUrl: '', models: [], imageModels: [] })}>
              {t('models.img.other')}
            </button>
          </div>
        )}
      </div>
    </Dialog>
  );
}

function ModelRow({ p, m, users, count, onTested, onRemove }: { p: Provider; m: string; users: Bot[]; count: number; onTested: () => void; onRemove: () => void }) {
  const { t: tc } = useI18n();
  const t = useMessages(pagesMessages);
  const [open, setOpen] = useState(false);
  const [prompt, setPrompt] = useState(() => t('models.img.defaultPrompt'));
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
          <div className="text-xs text-muted">{p.name}{p.imagePriceUsd != null && t('models.img.perImage', { price: p.imagePriceUsd })}{count > 0 && t('models.img.count30d', { n: count })}</div>
        </div>
        {users.length > 0
          ? <div className="flex items-center gap-1" title={users.map((b) => b.name).join(tc('activity.listSep'))}>
              <div className="flex -space-x-1.5">{users.slice(0, 4).map((b) => <Avatar key={b.id} id={b.id} emoji={b.avatar} size={20} />)}</div>
              <span className="text-xs text-muted">{t('models.img.botsCount', { n: users.length })}</span>
            </div>
          : <span className="text-xs text-muted">{t('models.img.unused')}</span>}
        <div className="flex items-center gap-1">
          <button type="button" className={`btn h-7 px-2.5 text-xs ${open ? 'bg-hover' : ''}`} onClick={() => setOpen(!open)}>{open ? tc('collapse') : t('models.img.tryGenerate')}</button>
          <button type="button" className="icon-btn size-7 hover:text-err" onClick={onRemove} title={tc('remove')} aria-label={t('models.chip.removeAria', { v: m })}><TrashIcon className="size-3.5" /></button>
        </div>
      </div>
      {open && (
        <div className="space-y-2.5 border-t border-line bg-bg/60 px-3.5 py-3">
          <div className="flex flex-wrap gap-2">
            <input className="input min-w-0 flex-1 py-1.5 text-sm" value={prompt} onChange={(e) => setPrompt(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing && !busy) test(); }} placeholder={t('models.img.promptPlaceholder')} />
            <button type="button" className="btn-primary h-9 px-3 text-xs" disabled={busy} onClick={test}>{busy ? t('models.img.generating') : t('models.img.generateOne')}</button>
          </div>
          <div className="text-xs text-muted">{t('models.img.quotaNote')}</div>
          {busy && <div className="size-32 animate-pulse rounded-lg bg-active" />}
          {img && (img.ok ? (
            <div className="flex flex-wrap items-end gap-3">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <a href={img.dataUrl} target="_blank" rel="noreferrer"><img src={img.dataUrl} alt={t('models.img.testAlt')} className="size-40 rounded-lg border border-line object-cover" /></a>
              <div className="space-y-0.5 text-xs">
                <div className="font-medium text-accent">{t('models.img.genSuccess', { model: img.model ?? '' })}</div>
                <div className="text-muted">{t('models.img.genLatency', { sec: (img.latencyMs / 1000).toFixed(1) })}{img.width && img.height ? ` · ${img.width}×${img.height}` : ''}</div>
              </div>
            </div>
          ) : (
            <Notice tone="err">
              <div className="break-words">{img.error}</div>
              <div className="mt-0.5 text-muted">{t('models.img.genErrHint')}</div>
            </Notice>
          ))}
        </div>
      )}
    </div>
  );
}

function BotRow({ bot, rows, onChange }: { bot: Bot; rows: { p: Provider; m: string }[]; onChange: (s: Sel | null) => Promise<void> }) {
  const { t: tc } = useI18n();
  const t = useMessages(pagesMessages);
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
      <Avatar id={bot.id} emoji={bot.avatar} size={26} />
      <Link href={`/b/${bot.id}?settings=基本设置`} className="min-w-24 flex-1 truncate text-sm hover:underline">{bot.name}</Link>
      {state === 'saving' && <span className="text-xs text-muted">{tc('saving')}</span>}
      {state === 'saved' && <span className="text-xs text-accent">{t('models.img.savedCheck')}</span>}
      {typeof state === 'object' && <span className="text-xs text-err">{state.err}</span>}
      <select className={`input h-8 w-full py-0 text-xs sm:w-auto ${cur ? 'font-mono' : 'text-muted'}`} value={cur ? keyOf(cur) : ''} disabled={state === 'saving'} onChange={(e) => change(e.target.value)}>
        <option value="">{t('models.img.disabledOption')}</option>
        {rows.map(({ p, m }) => <option key={`${p.id}::${m}`} value={`${p.id}::${m}`}>{t('models.img.optionLabel', { model: m, provider: p.name })}</option>)}
        {missing && <option value={keyOf(cur)}>{t('models.img.modelRemoved')}</option>}
      </select>
    </div>
  );
}
