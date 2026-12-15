'use client';

import Link from 'next/link';
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  CheckIcon,
  CopyIcon,
  ExternalIcon,
  FlowIcon,
  GroupChatIcon,
  KeyIcon,
  RefreshIcon,
} from '@/components/icons';
import { Field, Section, Toggle } from '@/components/settings-ui';
import { PageHeader } from '@/components/shell';
import { API_URL, api } from '@/lib/api';
import { useI18n, useMessages } from '@/lib/i18n';
import { marketMessages } from '@/lib/i18n/locales/market';

type OrderStatus = 'accepted' | 'awaiting_studio_review' | 'delivered' | 'failed';

interface MarketOrderItem {
  orderId: string;
  title: string;
  companyName: string;
  targetType: 'group' | 'factory';
  targetId: string;
  conversationId?: string;
  factoryRunId?: string;
  status: string;
  startedAt: string;
}

interface MarketConfigResponse {
  config: {
    enabled: boolean;
    humanReviewRequired: boolean;
    marketApiUrl: string | null;
    hasSecret: boolean;
    secretPreview: string | null;
  } | null;
  targets: {
    groups: { id: string; title: string; memberCount: number }[];
    factories: { id: string; name: string; stepCount: number }[];
  };
  recentOrders: MarketOrderItem[];
}

const DEFAULT_MARKET_URL = 'http://127.0.0.1:4200';

const ORDER_STATUS_STYLE: Record<OrderStatus, { badge: string; dot: string }> = {
  accepted: { badge: 'bg-accent-soft text-accent', dot: 'bg-accent' },
  awaiting_studio_review: { badge: 'bg-warn-soft text-warn', dot: 'bg-warn' },
  delivered: { badge: 'bg-ok/12 text-ok', dot: 'bg-ok' },
  failed: { badge: 'bg-err/10 text-err', dot: 'bg-err' },
};

function genSecret(): string {
  const arr = new Uint8Array(16);
  crypto.getRandomValues(arr);
  return 'nb_sec_' + Array.from(arr, (b) => b.toString(16).padStart(2, '0')).join('');
}

function formatOrderTime(iso: string, locale: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(locale, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export default function MarketSettingsPage() {
  const { locale } = useI18n();
  const t = useMessages(marketMessages);

  const [data, setData] = useState<MarketConfigResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);

  const [enabled, setEnabled] = useState(false);
  const [humanReviewRequired, setHumanReviewRequired] = useState(true);
  const [webhookSecret, setWebhookSecret] = useState('');
  const [marketApiUrl, setMarketApiUrl] = useState(DEFAULT_MARKET_URL);

  const [saving, setSaving] = useState(false);
  const [authorizing, setAuthorizing] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null);
  const [connectReq, setConnectReq] = useState<{
    studioId: string;
    studioName: string;
    secret: string;
    state: string;
    returnUrl: string;
  } | null>(null);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const sp = new URLSearchParams(window.location.search);
    if (sp.get('connect') === '1' && sp.get('studioId') && sp.get('secret') && sp.get('state') && sp.get('returnUrl')) {
      setConnectReq({
        studioId: sp.get('studioId')!,
        studioName: sp.get('studioName') || sp.get('studioId')!,
        secret: sp.get('secret')!,
        state: sp.get('state')!,
        returnUrl: sp.get('returnUrl')!,
      });
    }
  }, []);

  async function confirmOneClickConnect() {
    if (!connectReq) return;
    setAuthorizing(true);
    setNotice(null);
    try {
      let marketOrigin = DEFAULT_MARKET_URL;
      try {
        marketOrigin = new URL(connectReq.returnUrl).origin;
      } catch {
        // fallback to default
      }
      await api('/api/market/config', {
        method: 'PUT',
        body: {
          enabled: true,
          humanReviewRequired: true,
          webhookSecret: connectReq.secret,
          marketApiUrl: marketOrigin,
        },
      });
      const target = new URL(connectReq.returnUrl);
      target.searchParams.set('connectedStudio', connectReq.studioId);
      target.searchParams.set('state', connectReq.state);
      target.searchParams.set('relayUrl', localWebhookUrl);
      window.location.href = target.toString();
    } catch (e: any) {
      setNotice({ ok: false, text: e?.message ?? '授权连接失败，请确认已登录 Niuma Bot' });
      setAuthorizing(false);
    }
  }

  const localWebhookUrl =
    typeof window !== 'undefined'
      ? `${API_URL || window.location.origin.replace(':3000', ':4000')}/api/webhooks/market/orders`
      : 'http://127.0.0.1:4000/api/webhooks/market/orders';

  const load = useCallback(
    async (opts?: { silent?: boolean }) => {
      if (opts?.silent) setRefreshing(true);
      else setLoading(true);
      try {
        const res = await api<MarketConfigResponse>('/api/market/config');
        setData(res);
        setEnabled(Boolean(res.config?.enabled));
        setHumanReviewRequired(res.config?.humanReviewRequired ?? true);
        setMarketApiUrl(res.config?.marketApiUrl || DEFAULT_MARKET_URL);
        setNotice((prev) => (prev && !prev.ok ? null : prev));
      } catch (e: any) {
        setNotice({ ok: false, text: e?.message ?? t('market.loadError') });
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [t],
  );

  useEffect(() => {
    load();
  }, [load]);

  async function copyText(text: string, key: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 2000);
    } catch {
      setNotice({ ok: false, text: t('market.copyFail') });
    }
  }

  const hasSecret = Boolean(data?.config?.hasSecret);
  const isOnline = Boolean(data?.config?.enabled && hasSecret);

  const isDirty = useMemo(() => {
    if (!data) return false;
    const savedEnabled = Boolean(data.config?.enabled);
    const savedReview = data.config?.humanReviewRequired ?? true;
    const savedUrl = data.config?.marketApiUrl || DEFAULT_MARKET_URL;
    return (
      enabled !== savedEnabled ||
      humanReviewRequired !== savedReview ||
      marketApiUrl.trim() !== savedUrl ||
      webhookSecret.trim().length > 0
    );
  }, [data, enabled, humanReviewRequired, marketApiUrl, webhookSecret]);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (!hasSecret && !webhookSecret.trim()) {
      setNotice({ ok: false, text: t('market.config.needSecret') });
      return;
    }
    setSaving(true);
    setNotice(null);
    try {
      await api('/api/market/config', {
        method: 'PUT',
        body: {
          enabled,
          humanReviewRequired,
          ...(webhookSecret.trim() ? { webhookSecret: webhookSecret.trim() } : {}),
          ...(marketApiUrl.trim() ? { marketApiUrl: marketApiUrl.trim() } : {}),
        },
      });
      setWebhookSecret('');
      await load({ silent: true });
      setNotice({ ok: true, text: t('market.saved') });
    } catch (e: any) {
      setNotice({ ok: false, text: e?.message ?? t('market.saveError') });
    } finally {
      setSaving(false);
    }
  }

  const groups = data?.targets.groups ?? [];
  const factories = data?.targets.factories ?? [];
  const orders = data?.recentOrders ?? [];
  const activeOrdersCount = orders.filter(
    (o) => o.status === 'accepted' || o.status === 'awaiting_studio_review',
  ).length;
  const studioHref = `${(marketApiUrl.trim() || DEFAULT_MARKET_URL).replace(/\/$/, '')}/studio`;

  const statusMeta = isOnline
    ? { label: t('market.status.online'), pill: 'bg-accent-soft text-accent', dot: 'bg-accent' }
    : hasSecret
      ? { label: t('market.status.paused'), pill: 'bg-hover text-muted', dot: 'bg-muted/70' }
      : { label: t('market.status.unconfigured'), pill: 'bg-warn-soft text-warn', dot: 'bg-warn' };

  function orderStatusBadge(status: string) {
    const key = status as OrderStatus;
    const style = ORDER_STATUS_STYLE[key] ?? { badge: 'bg-hover text-muted', dot: 'bg-muted/70' };
    const labelMap: Record<OrderStatus, string> = {
      accepted: t('market.orders.status.accepted'),
      awaiting_studio_review: t('market.orders.status.awaiting_studio_review'),
      delivered: t('market.orders.status.delivered'),
      failed: t('market.orders.status.failed'),
    };
    return (
      <span className={`inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-medium ${style.badge}`}>
        <span className={`size-1.5 rounded-full ${style.dot}`} aria-hidden="true" />
        {labelMap[key] ?? status}
      </span>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <PageHeader title={t('market.title')} />
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-3xl space-y-5 px-4 py-6">
          {/* OAuth 风格一键授权接入卡片（从 Bot-Market 跳转携带配对参数时展示） */}
          {connectReq && (
            <section className="card border-accent/40 bg-accent-soft/40 p-4 sm:p-5 space-y-3">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="space-y-1">
                  <div className="inline-flex items-center gap-1.5 rounded-full bg-accent px-2.5 py-0.5 text-[11px] font-semibold text-white">
                    一键授权接入 · Niuma Market
                  </div>
                  <h2 className="text-base font-bold tracking-tight">
                    授权「{connectReq.studioName}」连接本机 Niuma Bot？
                  </h2>
                  <p className="text-xs text-muted leading-relaxed">
                    确认后将自动开启对外接单、对齐配对凭证，并立即跳回 Niuma Market 同步你的全部群聊与流水线，全程无需手工复制。
                  </p>
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2.5 pt-1">
                <button
                  type="button"
                  disabled={authorizing}
                  onClick={confirmOneClickConnect}
                  className="btn-primary h-9 px-4 text-xs font-semibold"
                >
                  {authorizing ? '正在授权并跳回 Bot-Market…' : '确认授权并自动同步团队 →'}
                </button>
                <button
                  type="button"
                  disabled={authorizing}
                  onClick={() => {
                    setConnectReq(null);
                    window.history.replaceState({}, '', '/market');
                  }}
                  className="btn-ghost h-9 px-3 text-xs"
                >
                  取消
                </button>
              </div>
            </section>
          )}

          {/* 顶部状态卡 */}
          <section className="card overflow-hidden">
            <div className="flex flex-wrap items-center justify-between gap-3 p-4 sm:p-5">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2.5">
                  <h1 className="text-lg font-semibold tracking-tight">{t('market.title')}</h1>
                  {!loading && (
                    <span
                      className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-medium ${statusMeta.pill}`}
                    >
                      <span className={`size-1.5 rounded-full ${statusMeta.dot}`} aria-hidden="true" />
                      {statusMeta.label}
                    </span>
                  )}
                </div>
                <p className="mt-1 text-xs text-muted">{t('market.subtitle')}</p>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                <button
                  type="button"
                  onClick={() => load({ silent: true })}
                  disabled={refreshing || loading}
                  aria-label={t('market.refresh')}
                  title={t('market.refresh')}
                  className="btn h-8 px-2.5 text-xs"
                >
                  <RefreshIcon className={`size-3.5 ${refreshing ? 'animate-spin' : ''}`} />
                </button>
                <a
                  href={studioHref}
                  target="_blank"
                  rel="noreferrer"
                  className="btn-primary h-8 px-3.5 text-xs"
                >
                  {t('market.openStudio')}
                  <ExternalIcon className="size-3.5" />
                </a>
              </div>
            </div>

            <div className="grid grid-cols-3 divide-x divide-line border-t border-line bg-bg/50">
              <div className="px-4 py-3 sm:px-5">
                <div className="text-[11px] text-muted">{t('market.kpi.targets')}</div>
                <div className="mt-0.5 text-base font-semibold tabular-nums">
                  {loading ? '—' : groups.length + factories.length}
                </div>
                <div className="mt-0.5 truncate text-[11px] text-muted">
                  {t('market.kpi.targetsSub', { groups: groups.length, factories: factories.length })}
                </div>
              </div>
              <div className="px-4 py-3 sm:px-5">
                <div className="text-[11px] text-muted">{t('market.kpi.review')}</div>
                <div className="mt-0.5 text-sm font-semibold">
                  {loading ? '—' : humanReviewRequired ? t('market.kpi.reviewHuman') : t('market.kpi.reviewAuto')}
                </div>
              </div>
              <div className="px-4 py-3 sm:px-5">
                <div className="text-[11px] text-muted">{t('market.kpi.orders')}</div>
                <div className="mt-0.5 text-base font-semibold tabular-nums">
                  {loading ? '—' : orders.length}
                </div>
                <div className={`mt-0.5 truncate text-[11px] ${activeOrdersCount > 0 ? 'font-medium text-accent' : 'text-muted'}`}>
                  {activeOrdersCount > 0
                    ? t('market.kpi.ordersActive', { n: activeOrdersCount })
                    : t('market.kpi.ordersIdle')}
                </div>
              </div>
            </div>

            {!loading && !isOnline && (
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 border-t border-line px-4 py-2.5 text-xs text-muted sm:px-5">
                {[
                  { n: 1, done: hasSecret, label: t('market.guide.step1') },
                  { n: 2, done: false, label: t('market.guide.step2') },
                  { n: 3, done: false, label: t('market.guide.step3') },
                ].map((step, i) => (
                  <div key={step.n} className="flex items-center gap-1.5">
                    {i > 0 && <span className="mr-1.5 text-muted/40" aria-hidden="true">→</span>}
                    <span
                      className={`inline-flex size-4 items-center justify-center rounded-full text-[10px] font-semibold ${
                        step.done ? 'bg-accent text-white' : 'bg-hover text-muted'
                      }`}
                    >
                      {step.done ? <CheckIcon className="size-2.5" /> : step.n}
                    </span>
                    <span className={step.done ? 'text-fg' : ''}>{step.label}</span>
                  </div>
                ))}
              </div>
            )}
          </section>

          {notice && (
            <div
              role={notice.ok ? 'status' : 'alert'}
              className={`rounded-xl border px-3.5 py-2.5 text-xs ${
                notice.ok
                  ? 'border-accent/30 bg-accent-soft text-accent'
                  : 'border-err/30 bg-err/10 text-err'
              }`}
            >
              {notice.text}
            </div>
          )}

          {/* 1. 近期外部订单（已在线时优先展示，方便第一时间跟进正在跑的订单） */}
          <Section title={t('market.orders.title')}>
            {!orders.length ? (
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-dashed border-line px-4 py-5 text-xs text-muted">
                <span>{t('market.orders.emptyTitle')}</span>
                <a
                  href={studioHref}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 font-medium text-accent hover:underline"
                >
                  {t('market.openStudio')}
                  <ExternalIcon className="size-3" />
                </a>
              </div>
            ) : (
              <div className="divide-y divide-line overflow-hidden rounded-xl border border-line bg-bg/40">
                {orders.map((o) => {
                  const orderKey = `order:${o.orderId}`;
                  const marketOrderHref = `${(marketApiUrl.trim() || DEFAULT_MARKET_URL).replace(/\/$/, '')}/orders/${o.orderId}`;
                  return (
                    <div
                      key={o.orderId}
                      className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-xs transition hover:bg-hover/40"
                    >
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-medium text-fg">{o.title}</span>
                          {orderStatusBadge(o.status)}
                          <span className="rounded-full bg-hover px-2 py-0.5 text-[11px] text-muted">
                            {o.targetType === 'group'
                              ? t('market.orders.typeGroup')
                              : t('market.orders.typeFactory')}
                          </span>
                        </div>
                        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-muted">
                          <span>{o.companyName}</span>
                          <span aria-hidden="true">·</span>
                          <span className="tabular-nums">{formatOrderTime(o.startedAt, locale)}</span>
                          <span aria-hidden="true">·</span>
                          <button
                            type="button"
                            onClick={() => copyText(o.orderId, orderKey)}
                            className="inline-flex items-center gap-1 font-mono transition hover:text-fg"
                            title={t('market.targets.copyId')}
                          >
                            {o.orderId}
                            {copiedKey === orderKey ? (
                              <CheckIcon className="size-3 text-ok" />
                            ) : (
                              <CopyIcon className="size-3 opacity-60" />
                            )}
                          </button>
                        </div>
                      </div>

                      <div className="flex shrink-0 items-center gap-1.5">
                        {o.conversationId && (
                          <Link
                            href={`/g/${o.conversationId}`}
                            className="btn h-8 px-3 text-xs text-accent hover:border-accent/40"
                          >
                            {t('market.orders.viewSession')} →
                          </Link>
                        )}
                        <a
                          href={marketOrderHref}
                          target="_blank"
                          rel="noreferrer"
                          className="btn h-8 px-2.5 text-xs"
                        >
                          {t('market.orders.viewMarketOrder')}
                          <ExternalIcon className="size-3" />
                        </a>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </Section>

          {/* 2. 可上架产线 */}
          <Section title={t('market.targets.title')}>
            <div className="grid gap-4 md:grid-cols-2">
              <div className="flex flex-col rounded-xl border border-line bg-bg/50 p-3.5">
                <div className="mb-2.5 flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 text-xs font-semibold">
                    <GroupChatIcon className="size-4 text-accent" />
                    <span>{t('market.targets.groups')}</span>
                  </div>
                  <span className="rounded-full bg-hover px-2 py-0.5 text-[11px] tabular-nums text-muted">
                    {groups.length}
                  </span>
                </div>

                {!groups.length ? (
                  <div className="flex flex-1 items-center rounded-xl border border-dashed border-line p-3.5 text-xs text-muted">
                    {t('market.targets.groupsEmpty')}
                  </div>
                ) : (
                  <div className="space-y-2">
                    {groups.map((g) => {
                      const k = `group:${g.id}`;
                      return (
                        <div
                          key={g.id}
                          className="flex items-center justify-between gap-2 rounded-xl border border-line bg-panel px-3 py-2.5 text-xs transition hover:border-accent/40"
                        >
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-1.5">
                              <Link
                                href={`/g/${g.id}`}
                                className="truncate font-medium transition hover:text-accent"
                              >
                                {g.title}
                              </Link>
                              <span className="shrink-0 rounded-full bg-hover px-1.5 py-0.5 text-[10px] text-muted">
                                {t('market.targets.memberCount', { n: g.memberCount })}
                              </span>
                            </div>
                          </div>
                          <div className="flex shrink-0 items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => copyText(g.id, k)}
                              title={t('market.targets.copyId')}
                              className="btn h-7 px-2 text-[11px]"
                            >
                              {copiedKey === k ? <CheckIcon className="size-3 text-ok" /> : <CopyIcon className="size-3" />}
                            </button>
                            <a
                              href={studioHref}
                              target="_blank"
                              rel="noreferrer"
                              className="btn h-7 px-2.5 text-[11px] text-accent hover:border-accent/40"
                            >
                              {t('market.openStudio')}
                              <ExternalIcon className="size-3" />
                            </a>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              <div className="flex flex-col rounded-xl border border-line bg-bg/50 p-3.5">
                <div className="mb-2.5 flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 text-xs font-semibold">
                    <FlowIcon className="size-4 text-accent" />
                    <span>{t('market.targets.factories')}</span>
                  </div>
                  <span className="rounded-full bg-hover px-2 py-0.5 text-[11px] tabular-nums text-muted">
                    {factories.length}
                  </span>
                </div>

                {!factories.length ? (
                  <div className="flex flex-1 items-center justify-between gap-2 rounded-xl border border-dashed border-line p-3.5 text-xs text-muted">
                    <span>{t('market.targets.factoriesEmpty')}</span>
                    <Link href="/factories" className="font-medium text-accent hover:underline">
                      {t('market.targets.goFactories')} →
                    </Link>
                  </div>
                ) : (
                  <div className="space-y-2">
                    {factories.map((f) => {
                      const k = `factory:${f.id}`;
                      return (
                        <div
                          key={f.id}
                          className="flex items-center justify-between gap-2 rounded-xl border border-line bg-panel px-3 py-2.5 text-xs transition hover:border-accent/40"
                        >
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-1.5">
                              <span className="truncate font-medium">{f.name}</span>
                              <span className="shrink-0 rounded-full bg-hover px-1.5 py-0.5 text-[10px] text-muted">
                                {t('market.targets.stepCount', { n: f.stepCount })}
                              </span>
                            </div>
                          </div>
                          <div className="flex shrink-0 items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => copyText(f.id, k)}
                              title={t('market.targets.copyId')}
                              className="btn h-7 px-2 text-[11px]"
                            >
                              {copiedKey === k ? <CheckIcon className="size-3 text-ok" /> : <CopyIcon className="size-3" />}
                            </button>
                            <a
                              href={studioHref}
                              target="_blank"
                              rel="noreferrer"
                              className="btn h-7 px-2.5 text-[11px] text-accent hover:border-accent/40"
                            >
                              {t('market.openStudio')}
                              <ExternalIcon className="size-3" />
                            </a>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          </Section>

          {/* 3. 接单设置（核心开关常驻，底层地址与密钥折叠至高级面板） */}
          <Section title={t('market.config.title')}>
            <form onSubmit={save} className="space-y-4">
              <div className="space-y-4">
                <Toggle
                  checked={enabled}
                  onChange={setEnabled}
                  title={t('market.config.enableTitle')}
                  desc={t('market.config.enableDesc')}
                />
                <div className="border-t border-line/70 pt-4">
                  <Toggle
                    checked={humanReviewRequired}
                    onChange={setHumanReviewRequired}
                    title={t('market.config.reviewTitle')}
                    desc={t('market.config.reviewDesc')}
                  />
                </div>
              </div>

              <details className="rounded-xl border border-line bg-bg/40 px-3.5 py-3">
                <summary className="flex cursor-pointer select-none items-center justify-between text-xs font-medium text-muted transition hover:text-fg">
                  <span>{t('market.config.advanced')}</span>
                  {hasSecret && data?.config?.secretPreview && (
                    <span className="inline-flex items-center gap-1 rounded-full bg-accent-soft px-2 py-0.5 font-mono text-[10.5px] text-accent">
                      <CheckIcon className="size-3" />
                      {t('market.config.secretConfigured')} · {data.config.secretPreview}
                    </span>
                  )}
                </summary>

                <div className="mt-4 space-y-4 border-t border-line/70 pt-4">
                  <Field label={t('market.config.webhookLabel')} hint={t('market.config.webhookHint')}>
                    <div className="mt-1 flex items-center gap-2">
                      <input
                        readOnly
                        value={localWebhookUrl}
                        onFocus={(e) => e.currentTarget.select()}
                        className="input flex-1 bg-bg/60 font-mono text-xs"
                      />
                      <button
                        type="button"
                        onClick={() => copyText(localWebhookUrl, 'url')}
                        className="btn h-9 shrink-0 text-xs"
                      >
                        {copiedKey === 'url' ? (
                          <>
                            <CheckIcon className="size-3.5 text-ok" />
                            {t('market.copied')}
                          </>
                        ) : (
                          <>
                            <CopyIcon className="size-3.5" />
                            {t('market.config.copyUrl')}
                          </>
                        )}
                      </button>
                    </div>
                  </Field>

                  <div>
                    <div className="mb-1 flex items-center justify-between gap-2">
                      <span className="text-xs font-medium text-muted">{t('market.config.secretLabel')}</span>
                    </div>
                    <div className="flex items-center gap-2">
                      <input
                        value={webhookSecret}
                        onChange={(e) => setWebhookSecret(e.target.value)}
                        placeholder={
                          hasSecret
                            ? t('market.config.secretPlaceholderKeep')
                            : t('market.config.secretPlaceholderNew')
                        }
                        className="input flex-1 font-mono text-xs"
                      />
                      <button
                        type="button"
                        onClick={() => {
                          const s = genSecret();
                          setWebhookSecret(s);
                          copyText(s, 'secret');
                        }}
                        className="btn h-9 shrink-0 text-xs"
                      >
                        {copiedKey === 'secret' ? (
                          <>
                            <CheckIcon className="size-3.5 text-ok" />
                            {t('market.copied')}
                          </>
                        ) : (
                          <>
                            <KeyIcon className="size-3.5" />
                            {t('market.config.generateSecret')}
                          </>
                        )}
                      </button>
                    </div>
                  </div>

                  <Field label={t('market.config.marketUrlLabel')}>
                    <input
                      type="url"
                      value={marketApiUrl}
                      onChange={(e) => setMarketApiUrl(e.target.value)}
                      placeholder={DEFAULT_MARKET_URL}
                      className="input mt-1 font-mono text-xs"
                    />
                  </Field>
                </div>
              </details>

              <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line pt-4">
                <span className="text-xs text-muted">
                  {isDirty ? t('market.config.unsaved') : '\u00A0'}
                </span>
                <button
                  type="submit"
                  disabled={saving || loading}
                  className="btn-primary h-9 px-4 text-xs"
                >
                  {saving ? t('market.config.saving') : t('market.config.save')}
                </button>
              </div>
            </form>
          </Section>
        </div>
      </div>
    </div>
  );
}
