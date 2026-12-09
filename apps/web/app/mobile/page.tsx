'use client';
import { Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { api, type BrowserProfile } from '@/lib/api';
import { Field, Section, Segmented } from '@/components/settings-ui';
import { MobileLiveView, type MobileDeviceItem } from '@/components/mobile-live-view';
import { LiveView } from '@/components/live-view';
import { BrowserProfiles } from '@/components/browser-profiles';
import { ChromeImport } from '@/components/chrome-import';
import { BrowserExtensionSettings } from '@/components/browser-extension-settings';
import { MonitorIcon, PlusIcon, RefreshIcon, SmartphoneIcon } from '@/components/icons';
import { Dialog } from '@/components/dialog';

interface DiscoveredDevice {
  serial: string;
  hardwareSerial?: string;
  state: string;
  model?: string;
  product?: string;
  transport: 'usb' | 'tcp';
}

interface DiscoveredIosDevice {
  udid: string;
  name: string;
  model?: string;
  iosVersion?: string;
  kind: 'physical' | 'simulator';
  state: string;
  wdaUrl: string;
}

interface MobileStatusResponse {
  adb: { ok: boolean; bin: string; version?: string; error?: string };
  ios?: { ok: boolean; wdaReachable: boolean; defaultWdaUrl: string };
  discovered: DiscoveredDevice[];
  discoveredIos?: DiscoveredIosDevice[];
  devices: MobileDeviceItem[];
}

interface SandboxStatusResponse {
  driver: 'docker' | 'local';
  ready: boolean;
  reason: 'ok' | 'docker-unavailable' | 'image-missing';
  image: string;
  message?: string;
}

type MainTab = 'cloud' | 'extension' | 'mobile';
type AddMode = 'discover' | 'pair' | 'android' | 'ios';

export default function DevicesCenterPage() {
  return (
    <Suspense fallback={<div className="p-6 text-xs text-muted">加载中…</div>}>
      <DevicesCenter />
    </Suspense>
  );
}

function DevicesCenter() {
  const searchParams = useSearchParams();
  const qTab = searchParams.get('tab');
  const initialTab: MainTab = qTab === 'cloud' ? 'cloud' : qTab === 'extension' ? 'extension' : 'mobile';
  const [tab, setTabState] = useState<MainTab>(initialTab);
  const setTab = (next: MainTab) => {
    setTabState(next);
    const u = new URL(window.location.href);
    u.searchParams.set('tab', next);
    window.history.replaceState(null, '', u.toString());
  };

  // 云电脑状态与预览
  const [sandbox, setSandbox] = useState<SandboxStatusResponse | null>(null);
  const [browserProfiles, setBrowserProfiles] = useState<BrowserProfile[]>([]);
  const [cloudPreview, setCloudPreview] = useState(false);
  const [cloudControl, setCloudControl] = useState(true);

  // 手机设备状态与预览
  const [data, setData] = useState<MobileStatusResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [addMode, setAddMode] = useState<AddMode>('discover');
  const [addOpen, setAddOpen] = useState(false);
  const [remoteName, setRemoteName] = useState('');
  const [remoteSerial, setRemoteSerial] = useState('');
  const [pairCode, setPairCode] = useState('');
  const [pairEndpoint, setPairEndpoint] = useState('');
  const [pairConnectEndpoint, setPairConnectEndpoint] = useState('');
  const [rePairTarget, setRePairTarget] = useState<{ id: string; name: string } | null>(null);
  const [pairing, setPairing] = useState(false);
  const [adding, setAdding] = useState(false);
  const pairInputRef = useRef<HTMLInputElement>(null);

  const openAddDialog = (mode: AddMode = 'discover') => {
    setError(null);
    setRePairTarget(null);
    setAddMode(mode);
    setAddOpen(true);
  };

  const closeAddDialog = () => {
    setAddOpen(false);
    setRePairTarget(null);
  };

  const jumpToPair = (target?: { id: string; name: string }) => {
    setError(null);
    setRePairTarget(target ?? null);
    setAddMode('pair');
    setAddOpen(true);
    window.setTimeout(() => {
      pairInputRef.current?.focus();
    }, 60);
  };
  const [previewId, setPreviewId] = useState<string | null>(null);
  const [previewControl, setPreviewControl] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [mob, sb] = await Promise.all([
        api<MobileStatusResponse>('/api/mobile/status'),
        api<SandboxStatusResponse>('/api/sandbox/status').catch(() => null),
      ]);
      setData(mob);
      if (sb) setSandbox(sb);
    } catch (e: any) {
      setError(e?.message ?? '加载设备状态失败');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  useEffect(() => {
    const t = searchParams.get('tab');
    if (t === 'cloud' || t === 'mobile') setTab(t);
  }, [searchParams]);

  const addDevice = async (opts: { name: string; serial: string; os: 'android' | 'ios'; driver?: 'adb' | 'wda'; wdaUrl?: string }) => {
    setAdding(true);
    setError(null);
    setNotice(null);
    try {
      await api('/api/mobile/devices', {
        method: 'POST',
        body: {
          name: opts.name,
          serial: opts.serial,
          os: opts.os,
          driver: opts.driver ?? (opts.os === 'ios' ? 'wda' : 'adb'),
          wdaUrl: opts.wdaUrl,
        },
      });
      setNotice(`已接入${opts.os === 'ios' ? ' iOS ' : ' Android '}设备「${opts.name}」`);
      setRemoteName('');
      setRemoteSerial('');
      setAddOpen(false);
      setRePairTarget(null);
      await load();
    } catch (e: any) {
      setError(e?.message ?? '接入设备失败');
    } finally {
      setAdding(false);
    }
  };

  const pairWireless = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanCode = pairCode.trim();
    if (!/^\d{6}$/.test(cleanCode)) {
      setError('请输入手机上显示的 6 位数字配对码');
      return;
    }
    setPairing(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api<{ message: string; ip?: string; connectedEndpoint?: string | null }>('/api/mobile/pair', {
        method: 'POST',
        body: {
          code: cleanCode,
          deviceId: rePairTarget?.id || undefined,
          name: rePairTarget?.name || undefined,
          pairingEndpoint: pairEndpoint.trim() || undefined,
          connectEndpoint: pairConnectEndpoint.trim() || undefined,
        },
      });
      setNotice(res.message);
      setPairCode('');
      setPairEndpoint('');
      setPairConnectEndpoint('');
      if (!res.connectedEndpoint && res.ip) {
        setAddMode('android');
        setRemoteName(rePairTarget?.name || 'Android 手机');
        setRemoteSerial(`${res.ip}:`);
      } else {
        setAddOpen(false);
        setRePairTarget(null);
      }
      await load();
    } catch (e: any) {
      setError(e?.message ?? '无线配对失败');
    } finally {
      setPairing(false);
    }
  };

  const removeDevice = async (d: MobileDeviceItem) => {
    setBusyId(d.id);
    setError(null);
    try {
      await api(`/api/mobile/devices/${d.id}`, { method: 'DELETE' });
      if (previewId === d.id) setPreviewId(null);
      await load();
    } catch (e: any) {
      setError(e?.message ?? '移除失败');
    } finally {
      setBusyId(null);
    }
  };

  const installPortal = async (d: MobileDeviceItem) => {
    setBusyId(d.id);
    setError(null);
    setNotice(null);
    try {
      const res = await api<{ message: string }>(`/api/mobile/devices/${d.id}/portal`, { method: 'POST' });
      setNotice(res.message);
      await load();
    } catch (e: any) {
      setError(e?.message ?? '安装 Portal 失败');
    } finally {
      setBusyId(null);
    }
  };

  const enableTcpip = async (d: MobileDeviceItem) => {
    setBusyId(d.id);
    setError(null);
    setNotice(null);
    try {
      const res = await api<{ endpoint: string | null; message: string }>(`/api/mobile/devices/${d.id}/tcpip`, { method: 'POST' });
      setNotice(res.message);
      if (res.endpoint) {
        setAddMode('android');
        setRemoteName(`${d.name}（无线）`);
        setRemoteSerial(res.endpoint);
        setAddOpen(true);
      }
      await load();
    } catch (e: any) {
      setError(e?.message ?? '开启无线调试失败');
    } finally {
      setBusyId(null);
    }
  };

  const devices = data?.devices ?? [];
  const onlineCount = devices.filter((d) => d.status?.online).length;
  const savedSerials = new Set(devices.map((d) => d.serial));
  const savedHwSerials = new Set(devices.map((d) => d.meta?.hardwareSerial).filter((x): x is string => !!x));
  const isAndroidAdded = (d: DiscoveredDevice) =>
    savedSerials.has(d.serial) ||
    (!!d.hardwareSerial && savedHwSerials.has(d.hardwareSerial)) ||
    [...savedHwSerials].some((hw) => d.serial.includes(hw));
  const isIosAdded = (d: DiscoveredIosDevice) => savedSerials.has(d.udid) || savedSerials.has(d.wdaUrl);
  const unaddedAndroid = (data?.discovered ?? []).filter((d) => !isAndroidAdded(d));
  const unaddedIos = (data?.discoveredIos ?? []).filter((d) => !isIosAdded(d));
  const unaddedCount = unaddedAndroid.length + unaddedIos.length;

  return (
    <div className="flex min-h-0 flex-1 overflow-hidden">
      <div className="min-w-0 flex-1 overflow-y-auto p-4 sm:p-6">
        <div className="mx-auto max-w-3xl space-y-5">
          {/* 顶部标题 + 双 Tab 切换 */}
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                {tab === 'cloud' ? <MonitorIcon className="size-5 text-fg" /> : <SmartphoneIcon className="size-5 text-fg" />}
                <h1 className="text-lg font-semibold">云电脑与设备</h1>
              </div>
              <p className="mt-1 text-xs text-muted">
                管理团队的云电脑浏览器、Chrome 扩展与 Android / iOS 手机设备，支持实时画面预览与人工接管。
              </p>
            </div>
            <button type="button" className="btn shrink-0 text-xs" onClick={load} disabled={loading}>
              <RefreshIcon className={`size-3.5 ${loading ? 'animate-spin' : ''}`} />
              刷新状态
            </button>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3">
            <Segmented
              value={tab}
              onChange={(next) => {
                setTab(next);
                if (next !== 'mobile') setPreviewId(null);
                if (next !== 'cloud') setCloudPreview(false);
              }}
              options={[
                { value: 'cloud', label: '云电脑' },
                { value: 'extension', label: 'Chrome 扩展' },
                { value: 'mobile', label: `手机设备 (${onlineCount}/${devices.length})` },
              ]}
            />
            {tab === 'cloud' ? (
              sandbox?.ready && sandbox.driver === 'docker' && (
                <button
                  type="button"
                  className={cloudPreview ? 'btn h-8 px-3 text-xs' : 'btn-primary h-8 px-3 text-xs'}
                  onClick={() => setCloudPreview((v) => !v)}
                >
                  <MonitorIcon className="size-3.5" />
                  {cloudPreview ? '收起实时画面' : '打开实时画面'}
                </button>
              )
            ) : tab === 'mobile' ? (
              <button
                type="button"
                className="btn-primary h-8 px-3 text-xs"
                onClick={() => openAddDialog()}
              >
                <PlusIcon className="size-3.5" />
                接入新设备
                {unaddedCount > 0 && (
                  <span className="ml-0.5 rounded-full bg-white/20 px-1.5 text-[10px] font-medium">
                    {unaddedCount}
                  </span>
                )}
              </button>
            ) : null}
          </div>

          {notice && <div className="rounded-xl border border-ok/30 bg-ok/10 px-3.5 py-2.5 text-xs text-fg">{notice}</div>}
          {error && !addOpen && <div className="rounded-xl border border-err/30 bg-err/10 px-3.5 py-2.5 text-xs text-err">{error}</div>}

          {tab === 'cloud' ? (
            <div className="space-y-5">
              {/* 环境状态胶囊 */}
              <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                <span className="inline-flex items-center gap-1.5 rounded-full border border-line bg-panel px-2.5 py-0.5 text-muted">
                  <span className={`size-1.5 rounded-full ${sandbox?.ready ? 'bg-ok' : 'bg-warn'}`} />
                  {sandbox?.ready ? '云电脑已就绪' : '云电脑暂不可用'}
                </span>
                {sandbox?.driver && (
                  <span
                    className="inline-flex items-center gap-1.5 rounded-full border border-line bg-panel px-2.5 py-0.5 text-muted"
                    title={sandbox.image ? `镜像：${sandbox.image}` : undefined}
                  >
                    <span className={`size-1.5 rounded-full ${sandbox.ready ? 'bg-ok' : 'bg-muted/50'}`} />
                    {sandbox.driver === 'docker' ? '独立容器 (Docker)' : '本机开发模式'}
                  </span>
                )}
                {browserProfiles.length > 0 && (
                  <span className="inline-flex items-center gap-1.5 rounded-full border border-line bg-panel px-2.5 py-0.5 text-muted">
                    浏览器身份 {browserProfiles.length} 个
                  </span>
                )}
              </div>

              {sandbox && !sandbox.ready && (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-warn/30 bg-warn/10 px-3.5 py-2.5 text-xs text-fg">
                  <span>{sandbox.message ?? '云电脑暂不可用，可先启动 Docker 或改用本机 Chrome 扩展。'}</span>
                  <button type="button" className="shrink-0 font-medium text-accent hover:underline" onClick={() => setTab('extension')}>
                    改用 Chrome 扩展 →
                  </button>
                </div>
              )}

              <BrowserProfiles onChange={setBrowserProfiles} />
              <ChromeImport targetProfiles={browserProfiles} />
            </div>
          ) : tab === 'extension' ? (
            <BrowserExtensionSettings />
          ) : (
            <div className="space-y-5">
              {/* 环境状态胶囊 */}
              <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                <span className="inline-flex items-center gap-1.5 rounded-full border border-line bg-panel px-2.5 py-0.5 text-muted">
                  <span className={`size-1.5 rounded-full ${onlineCount > 0 ? 'bg-ok' : 'bg-muted/50'}`} />
                  在线 {onlineCount} / {devices.length} 台
                </span>
                <span className="inline-flex items-center gap-1.5 rounded-full border border-line bg-panel px-2.5 py-0.5 text-muted">
                  <span className={`size-1.5 rounded-full ${data?.adb.ok ? 'bg-ok' : 'bg-muted/50'}`} />
                  Android ADB {data?.adb.ok ? '就绪' : '未安装'}
                </span>
                <span className="inline-flex items-center gap-1.5 rounded-full border border-line bg-panel px-2.5 py-0.5 text-muted">
                  <span className={`size-1.5 rounded-full ${data?.ios?.wdaReachable ? 'bg-ok' : data?.ios?.ok ? 'bg-warn' : 'bg-muted/50'}`} />
                  iOS WDA {data?.ios?.wdaReachable ? '在线' : data?.ios?.ok ? '待启动' : '未检测到 Xcode'}
                </span>
              </div>

              {/* 一、已接入的设备 */}
              <Section
                title="已接入的设备"
                desc="接入后可在 Bot 设置里绑定专属手机与专用视觉模型，或在对话页随时打开实时画面与人工接管。"
              >
                {devices.length > 0 ? (
                  <div className="space-y-3">
                    {devices.map((d) => {
                      const st = d.status;
                      const online = !!st?.online;
                      const isIos = d.os === 'ios' || d.driver === 'wda';
                      const portalOk = st?.portalEnabled ?? d.meta?.portalEnabled;
                      const portalInstalled = st?.portalInstalled ?? d.meta?.portalInstalled;
                      const isPreviewing = previewId === d.id;
                      const ver = st?.androidVersion || d.meta?.iosVersion || d.meta?.androidVersion;
                      const w = st?.width || d.meta?.width;
                      const h = st?.height || d.meta?.height;

                      return (
                        <div
                          key={d.id}
                          className={`rounded-xl border p-3.5 transition ${
                            isPreviewing ? 'border-accent/60 bg-accent-soft/40' : 'border-line bg-bg/40'
                          }`}
                        >
                          <div className="flex flex-wrap items-start justify-between gap-3">
                            <div className="min-w-0 flex-1">
                              <div className="flex flex-wrap items-center gap-2">
                                <span className={`size-2 shrink-0 rounded-full ${online ? 'bg-ok' : 'bg-muted/50'}`} />
                                <span className="text-sm font-semibold">{d.name}</span>
                                <span className="rounded-full bg-hover px-2 py-0.5 text-[10px] font-medium text-muted">
                                  {isIos ? 'iOS · WDA' : 'Android · ADB'}
                                </span>
                                {!isIos && (
                                  <span
                                    className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
                                      portalOk ? 'bg-ok/10 text-ok' : portalInstalled ? 'bg-warn/15 text-warn' : 'bg-hover text-muted'
                                    }`}
                                  >
                                    {portalOk ? 'Portal 已启用' : portalInstalled ? 'Portal 待开启无障碍' : '基础模式'}
                                  </span>
                                )}
                              </div>

                              <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted">
                                <span className={online ? 'text-ok' : ''}>{online ? '在线' : '离线'}</span>
                                <span className="font-mono text-[11px]">{isIos ? d.meta?.wdaUrl || d.serial : d.serial}</span>
                                {ver && <span>{isIos ? `iOS ${ver}` : `Android ${ver}`}</span>}
                                {w && h && <span>{w}×{h}{isIos ? ' pt' : ''}</span>}
                              </div>

                              {!online && st?.error && <p className="mt-1.5 text-xs text-warn">{st.error}</p>}
                            </div>

                            <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                              <button
                                type="button"
                                className={isPreviewing ? 'btn-primary text-xs' : 'btn text-xs'}
                                disabled={!online}
                                onClick={() => {
                                  if (isPreviewing) setPreviewId(null);
                                  else {
                                    setPreviewId(d.id);
                                    setPreviewControl(true);
                                  }
                                }}
                              >
                                {isPreviewing ? '预览中' : '实时画面'}
                              </button>
                              {!isIos && !online && d.serial.includes(':') && (
                                <button
                                  type="button"
                                  className="btn-primary text-xs"
                                  onClick={() => jumpToPair({ id: d.id, name: d.name })}
                                >
                                  重新配对
                                </button>
                              )}
                              {!isIos && !portalOk && (
                                <button
                                  type="button"
                                  className="btn text-xs"
                                  disabled={!online || busyId === d.id}
                                  onClick={() => installPortal(d)}
                                >
                                  {busyId === d.id ? '处理中…' : portalInstalled ? '打开无障碍' : '安装 Portal'}
                                </button>
                              )}
                              {!isIos && !d.serial.includes(':') && (
                                <button
                                  type="button"
                                  className="btn text-xs"
                                  disabled={!online || busyId === d.id}
                                  onClick={() => enableTcpip(d)}
                                >
                                  转无线
                                </button>
                              )}
                              <button
                                type="button"
                                className="btn text-xs text-err"
                                disabled={busyId === d.id}
                                onClick={() => removeDevice(d)}
                              >
                                移除
                              </button>
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                ) : (
                  <div className="space-y-3 rounded-xl border border-dashed border-line px-4 py-7 text-center">
                    <p className="text-xs text-muted">
                      当前团队还没有接入任何手机设备，支持 USB 直连、Android 无线配对或远程云真机。
                    </p>
                    <div className="flex flex-wrap justify-center gap-2">
                      <button
                        type="button"
                        className="btn-primary h-8 px-3.5 text-xs"
                        onClick={() => openAddDialog()}
                      >
                        <PlusIcon className="size-3.5" />
                        接入新设备
                      </button>
                    </div>
                  </div>
                )}
              </Section>
            </div>
          )}
        </div>
      </div>

      {addOpen && (
        <Dialog
          title={rePairTarget ? `重新配对 · ${rePairTarget.name}` : '接入新设备'}
          description="支持 USB 直连、Android 无线配对与远程云真机"
          className="max-w-xl"
          busy={adding || pairing}
          dismissOnBackdrop
          onClose={closeAddDialog}
        >
          <div className="space-y-4">
            {error && <div className="rounded-xl border border-err/30 bg-err/10 px-3 py-2 text-xs text-err">{error}</div>}
            <Segmented
              value={addMode}
              onChange={(v) => {
                setAddMode(v);
                setError(null);
                if (v === 'ios' && !remoteSerial) setRemoteSerial('http://127.0.0.1:8100');
                if (v === 'android' && remoteSerial === 'http://127.0.0.1:8100') setRemoteSerial('');
              }}
              options={[
                { value: 'discover', label: `自动发现${unaddedCount > 0 ? ` (${unaddedCount})` : ''}` },
                { value: 'pair', label: '无线配对' },
                { value: 'android', label: 'Android 直连' },
                { value: 'ios', label: 'iOS 连接' },
              ]}
            />

            {addMode === 'discover' && (
              unaddedAndroid.length > 0 || unaddedIos.length > 0 ? (
                <div className="space-y-2">
                  {unaddedAndroid.map((d) => {
                    const displayName = d.model || d.product || d.serial;
                    return (
                      <div key={`adb-${d.serial}`} className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-line px-3.5 py-2.5">
                        <div className="min-w-0">
                          <div className="flex items-center gap-2 text-sm font-medium">
                            <span className={`size-2 rounded-full ${d.state === 'device' ? 'bg-ok' : 'bg-warn'}`} />
                            <span className="truncate">{displayName}</span>
                            <span className="rounded-full bg-hover px-2 py-0.5 text-[10px] text-muted uppercase">Android · {d.transport}</span>
                          </div>
                          <div className="mt-0.5 text-xs text-muted">
                            {d.serial} · {d.state === 'device' ? '已授权在线' : d.state === 'unauthorized' ? '请在手机上允许 USB 调试' : d.state}
                          </div>
                        </div>
                        <button
                          type="button"
                          className="btn-primary text-xs"
                          disabled={adding || d.state !== 'device'}
                          onClick={() => addDevice({ name: displayName, serial: d.serial, os: 'android', driver: 'adb' })}
                        >
                          接入
                        </button>
                      </div>
                    );
                  })}
                  {unaddedIos.map((d) => (
                    <div key={`ios-${d.udid}`} className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-line px-3.5 py-2.5">
                      <div className="min-w-0">
                        <div className="flex items-center gap-2 text-sm font-medium">
                          <span className={`size-2 rounded-full ${data?.ios?.wdaReachable ? 'bg-ok' : 'bg-warn'}`} />
                          <span className="truncate">{d.name}</span>
                          <span className="rounded-full bg-hover px-2 py-0.5 text-[10px] text-muted">
                            iOS · {d.kind === 'simulator' ? '模拟器' : '真机'}
                          </span>
                        </div>
                        <div className="mt-0.5 text-xs text-muted">
                          {d.iosVersion ? `iOS ${d.iosVersion} · ` : ''}WDA {d.wdaUrl}
                        </div>
                      </div>
                      <button
                        type="button"
                        className="btn-primary text-xs"
                        disabled={adding}
                        onClick={() => addDevice({ name: d.name, serial: d.udid, os: 'ios', driver: 'wda', wdaUrl: d.wdaUrl })}
                      >
                        接入
                      </button>
                    </div>
                  ))}
                </div>
              ) : (
                <div className="rounded-xl border border-dashed border-line px-4 py-4 text-xs leading-relaxed text-muted">
                  <p>
                    {(data?.discovered?.length ?? 0) + (data?.discoveredIos?.length ?? 0) > 0
                      ? '本机已连接的设备均已接入。如需添加其他手机，可选择：'
                      : '未检测到新的本机 USB 或已配对设备。请连接数据线并开启调试，或直接选用：'}
                  </p>
                  <div className="mt-2 flex flex-wrap gap-3">
                    <button type="button" className="text-accent hover:underline" onClick={() => jumpToPair()}>
                      Android 无线配对 →
                    </button>
                    <button type="button" className="text-accent hover:underline" onClick={() => setAddMode('android')}>
                      填写远程 ADB 地址 →
                    </button>
                    <button type="button" className="text-accent hover:underline" onClick={() => { setAddMode('ios'); if (!remoteSerial) setRemoteSerial('http://127.0.0.1:8100'); }}>
                      连接 iOS WDA →
                    </button>
                  </div>
                </div>
              )
            )}

            {addMode === 'pair' && (
              <form className="space-y-3" onSubmit={pairWireless}>
                {rePairTarget && (
                  <div className="flex items-center justify-between gap-2 rounded-xl border border-accent/30 bg-accent-soft px-3 py-2 text-xs">
                    <span>
                      正在为 <b>{rePairTarget.name}</b> 重新配对，成功后将原地恢复连接
                    </span>
                    <button
                      type="button"
                      className="shrink-0 text-muted hover:text-fg"
                      onClick={() => setRePairTarget(null)}
                    >
                      取消
                    </button>
                  </div>
                )}

                <ol className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted">
                  <li><span className="mr-1 font-medium text-fg">1.</span>手机打开「无线调试 → 使用配对码配对设备」</li>
                  <li><span className="mr-1 font-medium text-fg">2.</span>保持弹窗，在下方输入 6 位配对码</li>
                </ol>

                <div className="flex flex-wrap items-center gap-2.5">
                  <input
                    ref={pairInputRef}
                    data-dialog-focus
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    aria-label="6 位无线配对码"
                    className="input h-10 w-44 text-center font-mono text-base tracking-[0.35em]"
                    placeholder="6 位配对码"
                    maxLength={6}
                    value={pairCode}
                    onChange={(e) => setPairCode(e.target.value.replace(/\D/g, ''))}
                  />
                  <button
                    type="submit"
                    className="btn-primary h-10 shrink-0 px-4 text-xs"
                    disabled={pairing || pairCode.trim().length !== 6}
                  >
                    {pairing ? '配对中…' : '开始配对'}
                  </button>
                  <span className="text-[11px] text-muted">同一 Wi-Fi 下自动发现并连接</span>
                </div>

                <details className="group text-xs text-muted">
                  <summary className="cursor-pointer list-none select-none hover:text-fg">
                    <span className="mr-1 inline-block transition group-open:rotate-90">›</span>
                    手动填写 IP 和端口（跨网段或未自动发现时）
                  </summary>
                  <div className="mt-2.5 grid gap-3 rounded-xl border border-line/70 bg-bg/40 p-3 sm:grid-cols-2">
                    <Field label="配对地址（IP:端口）">
                      <input
                        className="input w-full font-mono"
                        placeholder="192.168.0.106:41234"
                        value={pairEndpoint}
                        onChange={(e) => setPairEndpoint(e.target.value)}
                      />
                    </Field>
                    <Field label="连接地址（选填）">
                      <input
                        className="input w-full font-mono"
                        placeholder="192.168.0.106:37497"
                        value={pairConnectEndpoint}
                        onChange={(e) => setPairConnectEndpoint(e.target.value)}
                      />
                    </Field>
                  </div>
                </details>

                <p className="text-[11px] text-muted">
                  提示：在手机开发者选项中开启「停用 ADB 授权超时」，可避免 7 天未连接后证书自动过期。
                </p>
              </form>
            )}

            {(addMode === 'android' || addMode === 'ios') && (
              <div className="space-y-3">
                <form
                  className="grid gap-3 sm:grid-cols-2"
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (!remoteName.trim() || !remoteSerial.trim()) return;
                    void addDevice({
                      name: remoteName,
                      serial: remoteSerial,
                      os: addMode,
                      driver: addMode === 'ios' ? 'wda' : 'adb',
                      wdaUrl: addMode === 'ios' ? remoteSerial : undefined,
                    });
                  }}
                >
                  <Field label="设备名称">
                    <input
                      data-dialog-focus
                      className="input w-full"
                      placeholder={addMode === 'ios' ? 'iPhone 16 / 云 iPhone' : 'Pixel 5 / 云真机 01'}
                      value={remoteName}
                      onChange={(e) => setRemoteName(e.target.value)}
                    />
                  </Field>
                  <Field label={addMode === 'ios' ? 'WDA 地址' : 'ADB 地址（IP:端口）'}>
                    <input
                      className="input w-full font-mono"
                      placeholder={addMode === 'ios' ? 'http://127.0.0.1:8100' : '192.168.0.106:5555'}
                      value={remoteSerial}
                      onChange={(e) => setRemoteSerial(e.target.value)}
                    />
                  </Field>
                  <div className="flex items-center justify-between gap-2 sm:col-span-2">
                    <span className="text-[11px] text-muted">
                      {addMode === 'ios' ? '填写本机转发或云 iPhone 的 WebDriverAgent 地址' : '适用于已配对的无线真机、局域网设备或云真机'}
                    </span>
                    <button type="submit" className="btn-primary shrink-0 text-xs" disabled={adding || !remoteName.trim() || !remoteSerial.trim()}>
                      {adding ? '连接中…' : '连接设备'}
                    </button>
                  </div>
                </form>

                {addMode === 'ios' && (
                  <details className="group text-xs text-muted">
                    <summary className="cursor-pointer list-none select-none hover:text-fg">
                      <span className="mr-1 inline-block transition group-open:rotate-90">›</span>
                      查看本地 iPhone / 模拟器 WDA 启动步骤
                    </summary>
                    <ol className="mt-2 list-decimal space-y-1 rounded-xl border border-line/70 bg-bg/40 py-2.5 pr-3 pl-7 leading-relaxed">
                      <li>iPhone 打开「设置 → 隐私与安全性 → 开发者模式」并连上 Mac；</li>
                      <li>用 Xcode 打开 <code>WebDriverAgent</code>，为 <code>WebDriverAgentRunner</code> 配置签名并运行；</li>
                      <li>真机转发端口（<code>iproxy 8100 8100</code>）后，上方填 <code>http://127.0.0.1:8100</code> 即可连接。</li>
                    </ol>
                  </details>
                )}
              </div>
            )}
          </div>
        </Dialog>
      )}

      {cloudPreview && (
        <div className="mobile-panel fixed inset-0 z-40 lg:static lg:z-auto lg:w-[min(46vw,720px)] lg:shrink-0 lg:border-l lg:border-line">
          <LiveView
            control={cloudControl}
            onControlChange={setCloudControl}
            onClose={() => setCloudPreview(false)}
          />
        </div>
      )}

      {previewId && (
        <div className="mobile-panel fixed inset-0 z-40 lg:static lg:z-auto lg:w-[min(36vw,420px)] lg:shrink-0 lg:border-l lg:border-line">
          <MobileLiveView
            initialDeviceId={previewId}
            control={previewControl}
            onControlChange={setPreviewControl}
            onClose={() => setPreviewId(null)}
          />
        </div>
      )}
    </div>
  );
}
