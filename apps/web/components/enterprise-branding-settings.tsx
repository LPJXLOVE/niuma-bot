'use client';
import { useCallback, useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { useBranding, type PublicBranding } from '@/lib/branding';
import { useI18n } from '@/lib/i18n';

interface LicensePayload {
  v: 1;
  id: string;
  edition: 'managed_cloud' | 'enterprise' | 'oem';
  customer: string;
  issuedAt: string;
  expiresAt: string | null;
  features: string[];
  maxTeams?: number | null;
  maxSeats?: number | null;
  notes?: string;
}

interface EnterpriseLicenseResponse {
  status: 'community' | 'active' | 'expired' | 'invalid' | 'unconfigured_public_key';
  source: 'db' | 'env' | 'file' | 'none';
  edition: 'community' | 'managed_cloud' | 'enterprise' | 'oem';
  publicKeyConfigured: boolean;
  license: LicensePayload | null;
  features: string[];
  whiteLabelEnabled: boolean;
  error: string | null;
  branding: PublicBranding;
  configuredBranding: Partial<PublicBranding>;
}

const EDITION_LABEL: Record<string, { zh: string; en: string }> = {
  community: { zh: '开源社区版（AGPL-3.0）', en: 'Open Source (AGPL-3.0)' },
  managed_cloud: { zh: '专属云托管版', en: 'Dedicated Managed Cloud' },
  enterprise: { zh: '企业私有化版', en: 'Enterprise Edition' },
  oem: { zh: '白标 OEM 授权版', en: 'White-Label OEM Edition' },
};

const FEATURE_LABEL: Record<string, { zh: string; en: string }> = {
  commercial_waiver: { zh: 'AGPL 商业豁免', en: 'Commercial Waiver' },
  white_label: { zh: '白标定制', en: 'White-Label' },
  sso: { zh: '企业 SSO', en: 'Enterprise SSO' },
  custom_workflows: { zh: '行业定制支持', en: 'Custom Workflows' },
  priority_sla: { zh: '年度 SLA 维保', en: 'Annual SLA' },
};

const SOURCE_LABEL: Record<string, { zh: string; en: string }> = {
  db: { zh: '后台手动激活', en: 'Saved in database' },
  env: { zh: '环境变量（LICENSE_KEY）', en: 'Environment (LICENSE_KEY)' },
  file: { zh: '授权文件（LICENSE_KEY_FILE）', en: 'License file (LICENSE_KEY_FILE)' },
  none: { zh: '未配置', en: 'Not configured' },
};

export function EnterpriseBrandingSettings({ isAdmin }: { isAdmin: boolean }) {
  const { locale } = useI18n();
  const zh = locale === 'zh-CN';
  const { refreshBranding } = useBranding();

  const [data, setData] = useState<EnterpriseLicenseResponse | null>(null);
  const [licenseInput, setLicenseInput] = useState('');
  const [appName, setAppName] = useState('');
  const [logoUrl, setLogoUrl] = useState('');
  const [faviconUrl, setFaviconUrl] = useState('');
  const [loginSubtitle, setLoginSubtitle] = useState('');
  const [supportUrl, setSupportUrl] = useState('');
  const [hidePoweredBy, setHidePoweredBy] = useState(false);

  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const syncForm = useCallback((res: EnterpriseLicenseResponse) => {
    setData(res);
    const src = res.whiteLabelEnabled ? res.branding : { ...res.branding, ...res.configuredBranding };
    setAppName(src.appName ?? 'Niuma Bot');
    setLogoUrl(src.logoUrl ?? '/logo.png');
    setFaviconUrl(src.faviconUrl ?? '/icon.png');
    setLoginSubtitle(src.loginSubtitle ?? '');
    setSupportUrl(src.supportUrl ?? '');
    setHidePoweredBy(Boolean(src.hidePoweredBy));
  }, []);

  const load = useCallback(async () => {
    const res = await api<EnterpriseLicenseResponse>('/api/enterprise/license');
    syncForm(res);
  }, [syncForm]);

  useEffect(() => {
    void load().catch((e: any) => setMsg({ ok: false, text: e?.message || 'Failed to load license info' }));
  }, [load]);

  async function activateLicense() {
    setMsg(null);
    setBusy(true);
    try {
      const res = await api<EnterpriseLicenseResponse>('/api/enterprise/license', {
        method: 'PUT',
        body: { licenseKey: licenseInput.trim() },
      });
      syncForm(res);
      setLicenseInput('');
      await refreshBranding();
      setMsg({ ok: true, text: zh ? '商业许可证已离线校验并激活' : 'Commercial license verified offline and activated' });
    } catch (e: any) {
      setMsg({ ok: false, text: e?.message || (zh ? '激活失败' : 'Activation failed') });
    } finally {
      setBusy(false);
    }
  }

  async function removeLicense() {
    setMsg(null);
    setBusy(true);
    try {
      const res = await api<EnterpriseLicenseResponse>('/api/enterprise/license', { method: 'DELETE' });
      syncForm(res);
      await refreshBranding();
      setMsg({ ok: true, text: zh ? '已清除后台保存的商业许可证' : 'Removed stored commercial license' });
    } catch (e: any) {
      setMsg({ ok: false, text: e?.message || (zh ? '清除失败' : 'Failed to remove license') });
    } finally {
      setBusy(false);
    }
  }

  async function saveBranding(e: React.FormEvent) {
    e.preventDefault();
    setMsg(null);
    setBusy(true);
    try {
      await api('/api/enterprise/branding', {
        method: 'PUT',
        body: {
          appName: appName.trim() || 'Niuma Bot',
          logoUrl: logoUrl.trim(),
          faviconUrl: faviconUrl.trim(),
          loginSubtitle: loginSubtitle.trim(),
          supportUrl: supportUrl.trim(),
          hidePoweredBy,
        },
      });
      await load();
      await refreshBranding();
      setMsg({ ok: true, text: zh ? '白标品牌配置已生效' : 'White-label branding updated' });
    } catch (e: any) {
      setMsg({ ok: false, text: e?.message || (zh ? '保存失败' : 'Save failed') });
    } finally {
      setBusy(false);
    }
  }

  async function resetBranding() {
    setMsg(null);
    setBusy(true);
    try {
      await api('/api/enterprise/branding', { method: 'DELETE' });
      await load();
      await refreshBranding();
      setMsg({ ok: true, text: zh ? '已恢复默认品牌配置' : 'Reset branding to defaults' });
    } catch (e: any) {
      setMsg({ ok: false, text: e?.message || (zh ? '重置失败' : 'Reset failed') });
    } finally {
      setBusy(false);
    }
  }

  if (!data) {
    return <div className="card p-5 text-sm text-muted">{zh ? '正在加载授权状态…' : 'Loading license status…'}</div>;
  }

  const statusBadge =
    data.status === 'active'
      ? { cls: 'bg-ok/15 text-ok', text: zh ? '已激活' : 'Active' }
      : data.status === 'expired'
        ? { cls: 'bg-warn-soft text-warn', text: zh ? '已过期' : 'Expired' }
        : data.status === 'invalid' || data.status === 'unconfigured_public_key'
          ? { cls: 'bg-err/15 text-err', text: zh ? '校验异常' : 'Invalid' }
          : { cls: 'bg-hover text-muted', text: zh ? '开源版' : 'Community' };

  const ed = EDITION_LABEL[data.edition] ?? EDITION_LABEL.community;

  return (
    <div className="space-y-4">
      {msg && (
        <div className={`rounded-xl px-3.5 py-2.5 text-xs ${msg.ok ? 'bg-accent-soft text-accent' : 'bg-err/10 text-err'}`}>
          {msg.text}
        </div>
      )}

      {/* 商业授权状态卡 */}
      <div className="card space-y-4 p-4 sm:p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <div className="flex items-center gap-2">
              <h2 className="text-sm font-semibold">{zh ? '商业授权状态（离线 Ed25519 校验）' : 'Commercial License (Offline Ed25519)'}</h2>
              <span className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${statusBadge.cls}`}>{statusBadge.text}</span>
            </div>
            <p className="mt-1 text-xs text-muted">
              {zh
                ? '纯本地公钥离线验签，无需联网上报。开源版按 AGPL-3.0 免费运行；导入商业 License Key 后可豁免 AGPL 并解锁白标定制。'
                : 'Verified completely offline with Ed25519. Community edition runs free under AGPL-3.0; activate a commercial key to waive AGPL and unlock white-labeling.'}
            </p>
          </div>
          <span className="rounded-xl border border-line bg-hover/60 px-2.5 py-1 text-xs font-medium">
            {zh ? ed.zh : ed.en}
          </span>
        </div>

        {data.error && (
          <div className="rounded-xl bg-warn-soft px-3 py-2 text-xs text-warn">
            {data.error}
          </div>
        )}

        <div className="grid gap-2.5 rounded-2xl border border-line bg-hover/30 p-3.5 text-xs sm:grid-cols-2">
          <div>
            <span className="text-muted">{zh ? '授权主体' : 'Licensee'}：</span>
            <span className="font-medium">{data.license?.customer ?? (zh ? '开源社区用户' : 'Open Source Community')}</span>
          </div>
          <div>
            <span className="text-muted">{zh ? '配置来源' : 'Source'}：</span>
            <span className="font-medium">{zh ? SOURCE_LABEL[data.source]?.zh : SOURCE_LABEL[data.source]?.en}</span>
          </div>
          <div>
            <span className="text-muted">{zh ? '有效期' : 'Expires'}：</span>
            <span className="font-medium">
              {data.license
                ? data.license.expiresAt
                  ? data.license.expiresAt.slice(0, 10)
                  : (zh ? '永久授权' : 'Perpetual')
                : '—'}
            </span>
          </div>
          <div>
            <span className="text-muted">{zh ? '授权编号' : 'License ID'}：</span>
            <span className="font-mono">{data.license?.id ?? '—'}</span>
          </div>
          {data.features.length > 0 && (
            <div className="sm:col-span-2 flex flex-wrap items-center gap-1.5 pt-1">
              <span className="text-muted">{zh ? '已解锁能力' : 'Unlocked'}：</span>
              {data.features.map((f) => (
                <span key={f} className="rounded-full bg-accent-soft px-2 py-0.5 text-[11px] font-medium text-accent">
                  {zh ? (FEATURE_LABEL[f]?.zh ?? f) : (FEATURE_LABEL[f]?.en ?? f)}
                </span>
              ))}
            </div>
          )}
        </div>

        {isAdmin && (
          <div className="space-y-2 border-t border-line pt-4">
            <label className="block">
              <span className="label">{zh ? '导入 / 更新离线 License Key（NB1...）' : 'Activate / Update Offline License Key (NB1...)'}</span>
              <textarea
                rows={3}
                className="input font-mono text-xs"
                placeholder="NB1.eyJ2IjoxLC..."
                value={licenseInput}
                onChange={(e) => setLicenseInput(e.target.value)}
              />
            </label>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-[11px] text-muted">
                {zh ? '获取企业商业授权或白标 Key：' : 'Get a commercial or white-label key: '}
                <a
                  href="https://t136hk4p6g.feishu.cn/share/base/shrcn8KhvleidaicIKULJ0jV8Xe?theme=light"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-accent underline"
                >
                  {zh ? '在线预约表单' : 'Book a demo'}
                </a>
                {' · '}
                <a href="mailto:jasonai888888@gmail.com?subject=Niuma%20Bot%20License%20Key" className="text-accent underline">
                  jasonai888888@gmail.com
                </a>
              </span>
              <div className="flex gap-2">
                {data.source === 'db' && (
                  <button type="button" className="btn h-8 px-3 text-xs" disabled={busy} onClick={() => void removeLicense()}>
                    {zh ? '清除已存 Key' : 'Remove Key'}
                  </button>
                )}
                <button
                  type="button"
                  className="btn-primary h-8 px-3.5 text-xs"
                  disabled={busy || !licenseInput.trim()}
                  onClick={() => void activateLicense()}
                >
                  {zh ? '离线验签并激活' : 'Verify & Activate'}
                </button>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* 配置化白标卡 */}
      <form onSubmit={saveBranding} className="card space-y-4 p-4 sm:p-5">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <h2 className="text-sm font-semibold">{zh ? '配置化白标（White-Label）' : 'White-Label Branding'}</h2>
            <p className="mt-1 text-xs text-muted">
              {zh
                ? '替换产品名称、Logo、浏览器图标、登录页副标题并隐藏开源标识，无需修改源码分叉。'
                : 'Customize app name, logo, favicon, login subtitle, and hide open-source attribution without forking.'}
            </p>
          </div>
          <span className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${data.whiteLabelEnabled ? 'bg-ok/15 text-ok' : 'bg-hover text-muted'}`}>
            {data.whiteLabelEnabled ? (zh ? '已解锁' : 'Unlocked') : (zh ? '需白标商业授权' : 'Commercial License Required')}
          </span>
        </div>

        {!data.whiteLabelEnabled && (
          <div className="rounded-xl border border-line bg-hover/40 px-3.5 py-2.5 text-xs text-muted">
            {zh
              ? '当前为开源社区版（AGPL-3.0），必须保留 Niuma Bot 品牌标识。激活包含 white_label 权限的商业许可证后，以下配置项立即解锁并实时生效。'
              : 'Community edition (AGPL-3.0) requires keeping Niuma Bot branding. Activate a commercial license with white_label to unlock these controls.'}
          </div>
        )}

        <div className={`space-y-3 ${!data.whiteLabelEnabled ? 'opacity-60' : ''}`}>
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="block">
              <span className="label">{zh ? '产品 / 品牌名称' : 'Brand Name'}</span>
              <input
                className="input"
                value={appName}
                disabled={!isAdmin || !data.whiteLabelEnabled}
                onChange={(e) => setAppName(e.target.value)}
                placeholder="Niuma Bot"
              />
            </label>
            <label className="block">
              <span className="label">{zh ? '登录页副标题（可选）' : 'Login Subtitle (Optional)'}</span>
              <input
                className="input"
                value={loginSubtitle}
                disabled={!isAdmin || !data.whiteLabelEnabled}
                onChange={(e) => setLoginSubtitle(e.target.value)}
                placeholder={zh ? '例如：星辰科技内部 AI 协作平台' : 'e.g. Acme Internal AI Workspace'}
              />
            </label>
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <label className="block">
              <span className="label">{zh ? 'Logo 地址（/ 相对路径、HTTPS 或 Data URI）' : 'Logo URL (/path, HTTPS, or Data URI)'}</span>
              <div className="flex items-center gap-2">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  src={logoUrl || '/logo.png'}
                  alt=""
                  className="size-9 shrink-0 rounded-xl border border-line bg-panel object-contain p-0.5"
                />
                <input
                  className="input min-w-0 flex-1"
                  value={logoUrl}
                  disabled={!isAdmin || !data.whiteLabelEnabled}
                  onChange={(e) => setLogoUrl(e.target.value)}
                  placeholder="/logo.png"
                />
              </div>
            </label>
            <label className="block">
              <span className="label">{zh ? '浏览器 Favicon 地址' : 'Favicon URL'}</span>
              <input
                className="input"
                value={faviconUrl}
                disabled={!isAdmin || !data.whiteLabelEnabled}
                onChange={(e) => setFaviconUrl(e.target.value)}
                placeholder="/icon.png"
              />
            </label>
          </div>

          <label className="block">
            <span className="label">{zh ? '企业支持 / 帮助链接（可选）' : 'Support / Help URL (Optional)'}</span>
            <input
              className="input"
              value={supportUrl}
              disabled={!isAdmin || !data.whiteLabelEnabled}
              onChange={(e) => setSupportUrl(e.target.value)}
              placeholder="https://help.example.com 或 mailto:it@example.com"
            />
          </label>

          <label className="flex items-center gap-2.5 pt-1 text-sm">
            <input
              type="checkbox"
              checked={hidePoweredBy}
              disabled={!isAdmin || !data.whiteLabelEnabled}
              onChange={(e) => setHidePoweredBy(e.target.checked)}
              className="size-4 accent-accent"
            />
            <span>{zh ? '隐藏登录页与侧栏中的「Powered by Niuma Bot · AGPL-3.0」开源标识' : 'Hide "Powered by Niuma Bot · AGPL-3.0" attribution'}</span>
          </label>
        </div>

        {isAdmin && data.whiteLabelEnabled && (
          <div className="flex justify-end gap-2 border-t border-line pt-3">
            <button type="button" className="btn h-8 px-3 text-xs" disabled={busy} onClick={() => void resetBranding()}>
              {zh ? '恢复默认' : 'Reset'}
            </button>
            <button type="submit" className="btn-primary h-8 px-3.5 text-xs" disabled={busy}>
              {zh ? '保存白标配置' : 'Save Branding'}
            </button>
          </div>
        )}
      </form>
    </div>
  );
}
