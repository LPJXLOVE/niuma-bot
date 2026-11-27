'use client';
import { useCallback, useEffect, useState } from 'react';
import { Switch } from '@/components/settings-ui';
import { CopyButton } from '@/components/tool-card';
import { api, type Bot } from '@/lib/api';
import { useI18n, useMessages } from '@/lib/i18n';
import { pagesMessages } from '@/lib/i18n/locales/pages';

interface ImState {
  supported: boolean; readable: boolean; reason: string | null; enabled: boolean; defaultBotId: string | null;
  links: { handle: string; email: string; mine: boolean }[];
}

/** 团队设置 · iMessage：仅 macOS 支持（需「完全磁盘访问权限」） */
export function ImessageSettings({ isAdmin, embedded }: { isAdmin: boolean; embedded?: boolean }) {
  const { t: tc } = useI18n();
  const t = useMessages(pagesMessages);
  const [st, setSt] = useState<ImState | null>(null);
  const [bots, setBots] = useState<Bot[]>([]);
  const [code, setCode] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const s = await api<ImState>('/api/imessage');
      setSt(s);
      if (s.links.some((l) => l.mine)) setCode(null);
    } catch {
      setSt(null);
    }
  }, []);

  useEffect(() => {
    void load();
    api<Bot[]>('/api/bots').then(setBots).catch(() => {});
  }, [load]);

  // 生成绑定码后自动轮询，绑定成功自动更新
  useEffect(() => {
    if (!code) return;
    const t = setInterval(load, 3000);
    const stop = setTimeout(() => clearInterval(t), 10 * 60_000);
    return () => { clearInterval(t); clearTimeout(stop); };
  }, [code, load]);

  if (!st) return null;
  if (!st.supported) return embedded ? <p className="text-xs text-muted">{t('imessage.macOnly')}</p> : null;

  const save = (body: Partial<ImState>) =>
    api('/api/imessage', { method: 'PUT', body: { enabled: st.enabled, defaultBotId: st.defaultBotId, ...body } })
      .then(load)
      .catch((e) => setErr(e.message));
  const mine = st.links.find((l) => l.mine);

  return (
    <div className={embedded ? 'space-y-3' : 'card space-y-3 p-4'}>
      {!embedded && <div className="font-medium">iMessage</div>}

      {isAdmin && (
        <div className="space-y-3 rounded-xl bg-hover/60 p-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <span className="text-muted">{t('imessage.hint')}</span>
            <div className="flex shrink-0 items-center gap-2">
              <span className="text-muted">{st.enabled ? t('imessage.enabled') : t('imessage.disabled')}</span>
              <Switch checked={st.enabled} label={t('imessage.toggleAria')} onChange={(enabled) => void save({ enabled })} />
            </div>
          </div>

          {!st.readable && st.reason && (
            <p className="rounded-lg bg-warn-soft px-3 py-2 text-xs text-warn">{st.reason}</p>
          )}

          {st.enabled && (
            <div className="flex flex-wrap items-center gap-x-5 gap-y-2 border-t border-line pt-2.5 text-xs">
              <label className="flex items-center gap-2 text-muted">
                <span>{t('channel.defaultBot')}</span>
                <select className="input h-7 w-auto py-0 text-xs text-fg" value={st.defaultBotId ?? ''} onChange={(e) => void save({ defaultBotId: e.target.value || null })}>
                  <option value="">{t('channel.primaryBot')}</option>
                  {bots.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
                </select>
              </label>
            </div>
          )}
        </div>
      )}

      {st.enabled ? (
        <div className="space-y-2">
          {mine ? (
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs">
              <span className="font-medium text-fg">{t('imessage.boundMine', { handle: mine.handle })}</span>
              <button
                type="button"
                className="ml-auto text-muted hover:text-err"
                onClick={async () => {
                  await api(`/api/imessage/links/${encodeURIComponent(mine.handle)}`, { method: 'DELETE' });
                  void load();
                }}
              >
                {t('channel.unbind')}
              </button>
            </div>
          ) : (
            <div className="space-y-2">
              <button
                type="button"
                className="btn h-8 px-3 text-xs"
                onClick={async () => {
                  try { setCode((await api<{ code: string }>('/api/imessage/link-code', { method: 'POST' })).code); } catch (e: any) { setErr(e.message); }
                }}
              >
                {t('imessage.bindBtn')}
              </button>
              {code && (
                <div className="space-y-1.5 rounded-xl border border-dashed border-line p-3 text-xs">
                  <div className="flex items-center justify-between gap-2 text-muted">
                    <span>{t('imessage.sendInstruction')}</span>
                    <span>{t('channel.codeValid')}</span>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <code className="rounded bg-code px-1.5 py-0.5 font-mono select-all">link {code}</code>
                    <CopyButton text={`link ${code}`} />
                  </div>
                </div>
              )}
            </div>
          )}
          {isAdmin && st.links.length > 0 && (
            <div className="text-[11px] text-muted">{t('channel.linkedMembers', { n: st.links.length, list: st.links.map((l) => `${l.email} (${l.handle})`).join(tc('activity.listSep')) })}</div>
          )}
        </div>
      ) : (
        !isAdmin && <p className="text-xs text-muted">{t('imessage.askAdmin')}</p>
      )}

      {err && <div className="rounded-lg bg-err/10 px-3 py-2 text-xs text-err">{err}</div>}
    </div>
  );
}
