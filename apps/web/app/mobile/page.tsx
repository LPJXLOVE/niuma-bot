'use client';
import { Suspense, useCallback, useEffect, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { api, type BrowserProfile } from '@/lib/api';
import { Field, Section, Segmented } from '@/components/settings-ui';
import { MobileLiveView, type MobileDeviceItem } from '@/components/mobile-live-view';
import { LiveView } from '@/components/live-view';
import { BrowserProfiles } from '@/components/browser-profiles';
import { ChromeImport } from '@/components/chrome-import';
import { MonitorIcon, RefreshIcon, SmartphoneIcon } from '@/components/icons';

interface DiscoveredDevice {
  serial: string;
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

type MainTab = 'cloud' | 'mobile';
type AddMode = 'discover' | 'android' | 'ios';

export default function DevicesCenterPage() {
  return (
    <Suspense fallback={<div className="p-6 text-xs text-muted">加载中…</div>}>
      <DevicesCenter />
    </Suspense>
  );
}

function DevicesCenter() {
  const searchParams = useSearchParams();
  const initialTab: MainTab = searchParams.get('tab') === 'cloud' ? 'cloud' : 'mobile';
  const [tab, setTab] = useState<MainTab>(initialTab);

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
  const [remoteName, setRemoteName] = useState('');
  const [remoteSerial, setRemoteSerial] = useState('');
  const [adding, setAdding] = useState(false);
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
      await load();
    } catch (e: any) {
      setError(e?.message ?? '接入设备失败');
    } finally {
      setAdding(false);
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
  const discoveredAndroid = data?.discovered ?? [];
  const discoveredIos = data?.discoveredIos ?? [];
  const unaddedCount =
    discoveredAndroid.filter((d) => !savedSerials.has(d.serial)).length +
    discoveredIos.filter((d) => !savedSerials.has(d.udid) && !savedSerials.has(d.wdaUrl)).length;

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
                统一管理团队的云电脑执行环境、浏览器身份，以及 Android / iOS 真机与云真机。
              </p>
            </div>
            <button type="button" className="btn shrink-0 text-xs" onClick={load} disabled={loading}>
              <RefreshIcon className={`size-3.5 ${loading ? 'animate-spin' : ''}`} />
              刷新状态
            </button>
          </div>

          <Segmented
            value={tab}
            onChange={(next) => {
              setTab(next);
              if (next === 'cloud') setPreviewId(null);
              else setCloudPreview(false);
            }}
            options={[
              { value: 'cloud', label: `云电脑${sandbox?.ready ? ' · 就绪' : ''}` },
              { value: 'mobile', label: `手机设备 (${onlineCount}/${devices.length})` },
            ]}
          />

          {notice && <div className="rounded-xl border border-ok/30 bg-ok/10 px-3.5 py-2.5 text-xs text-fg">{notice}</div>}
          {error && <div className="rounded-xl border border-err/30 bg-err/10 px-3.5 py-2.5 text-xs text-err">{error}</div>}

          {tab === 'cloud' ? (
            <div className="space-y-5">
              <Section
                title="云电脑运行状态"
                desc="每个团队拥有独立的 Linux + Chromium 容器，工作区与浏览器登录态持久保留。"
              >
                <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-line bg-bg/40 p-3.5">
                  <div className="min-w-0 space-y-1">
                    <div className="flex items-center gap-2 text-sm font-medium">
                      <span className={`size-2 rounded-full ${sandbox?.ready ? 'bg-ok' : 'bg-warn'}`} />
                      <span>{sandbox?.ready ? '云电脑已就绪' : '云电脑暂不可用'}</span>
                      {sandbox?.driver && (
                        <span className="rounded-full bg-hover px-2 py-0.5 text-[10px] text-muted uppercase">
                          {sandbox.driver}
                        </span>
                      )}
                    </div>
                    <p className="text-xs text-muted">
                      {sandbox?.ready
                        ? sandbox.image
                          ? `镜像：${sandbox.image}`
                          : '当前以本机开发模式运行'
                        : sandbox?.message ?? '正在检测 Docker 与云电脑镜像状态…'}
                    </p>
                  </div>
                  {sandbox?.ready && sandbox.driver === 'docker' && (
                    <button
                      type="button"
                      className={cloudPreview ? 'btn-primary text-xs' : 'btn text-xs'}
                      onClick={() => setCloudPreview((v) => !v)}
                    >
                      <MonitorIcon className="size-3.5" />
                      {cloudPreview ? '收起画面' : '打开实时画面'}
                    </button>
                  )}
                </div>
              </Section>

              <div className="space-y-3">
                <BrowserProfiles onChange={setBrowserProfiles} />
                <ChromeImport targetProfiles={browserProfiles} />
              </div>
            </div>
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
                  <div className="rounded-xl border border-dashed border-line px-4 py-6 text-center text-xs text-muted">
                    当前团队还没有接入任何手机设备，可在下方自动发现本机设备或手动添加远程云真机。
                  </div>
                )}
              </Section>

              {/* 二、添加新设备 */}
              <Section title="添加手机设备" desc="支持自动发现本机 USB / 无线真机与模拟器，或手动接入局域网与云真机。">
                <Segmented
                  value={addMode}
                  onChange={(v) => {
                    setAddMode(v);
                    if (v === 'ios' && !remoteSerial) setRemoteSerial('http://127.0.0.1:8100');
                    if (v === 'android' && remoteSerial === 'http://127.0.0.1:8100') setRemoteSerial('');
                  }}
                  options={[
                    { value: 'discover', label: `本机自动发现${unaddedCount > 0 ? ` (${unaddedCount})` : ''}` },
                    { value: 'android', label: 'Android 远程 / 无线' },
                    { value: 'ios', label: 'iOS / 云 iPhone' },
                  ]}
                />

                {addMode === 'discover' && (
                  discoveredAndroid.length > 0 || discoveredIos.length > 0 ? (
                    <div className="space-y-2">
                      {discoveredAndroid.map((d) => {
                        const added = savedSerials.has(d.serial);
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
                            {added ? (
                              <span className="text-xs text-muted">已接入</span>
                            ) : (
                              <button
                                type="button"
                                className="btn-primary text-xs"
                                disabled={adding || d.state !== 'device'}
                                onClick={() => addDevice({ name: displayName, serial: d.serial, os: 'android', driver: 'adb' })}
                              >
                                接入设备
                              </button>
                            )}
                          </div>
                        );
                      })}
                      {discoveredIos.map((d) => {
                        const added = savedSerials.has(d.udid) || savedSerials.has(d.wdaUrl);
                        return (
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
                            {added ? (
                              <span className="text-xs text-muted">已接入</span>
                            ) : (
                              <button
                                type="button"
                                className="btn-primary text-xs"
                                disabled={adding}
                                onClick={() => addDevice({ name: d.name, serial: d.udid, os: 'ios', driver: 'wda', wdaUrl: d.wdaUrl })}
                              >
                                接入设备
                              </button>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  ) : (
                    <div className="rounded-xl border border-dashed border-line px-4 py-4 text-xs leading-relaxed text-muted">
                      暂未发现本机连接的设备。将 Android 真机开启「USB 调试」连线，或启动 iOS 模拟器 / 连接 iPhone 后点右上角「刷新状态」。
                    </div>
                  )
                )}

                {addMode !== 'discover' && (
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
                          className="input w-full"
                          placeholder={addMode === 'ios' ? '例如：iPhone 16 / 云 iPhone' : '例如：Pixel 5 / 云真机 01'}
                          value={remoteName}
                          onChange={(e) => setRemoteName(e.target.value)}
                        />
                      </Field>
                      <Field label={addMode === 'ios' ? 'WebDriverAgent 地址' : 'ADB 地址（IP:端口）'}>
                        <input
                          className="input w-full"
                          placeholder={addMode === 'ios' ? 'http://127.0.0.1:8100' : '192.168.1.20:5555'}
                          value={remoteSerial}
                          onChange={(e) => setRemoteSerial(e.target.value)}
                        />
                      </Field>
                      <div className="sm:col-span-2">
                        <button type="submit" className="btn-primary text-xs" disabled={adding || !remoteName.trim() || !remoteSerial.trim()}>
                          {adding ? '连接中…' : '连接并接入'}
                        </button>
                      </div>
                    </form>

                    {addMode === 'ios' && (
                      <details className="rounded-xl border border-line/70 bg-bg/40 px-3.5 py-2.5 text-xs text-muted">
                        <summary className="cursor-pointer select-none font-medium text-fg/80">查看本地 iPhone / 模拟器 WDA 配置步骤</summary>
                        <ol className="mt-2 list-decimal space-y-1 pl-4 leading-relaxed">
                          <li>iPhone 打开「设置 → 隐私与安全性 → 开发者模式」并连上 Mac；</li>
                          <li>用 Xcode 打开 <code>WebDriverAgent</code> 工程，为 <code>WebDriverAgentRunner</code> 选好签名并运行到真机或模拟器；</li>
                          <li>真机需做端口转发（<code>iproxy 8100 8100</code>），随后在上方填写 <code>http://127.0.0.1:8100</code> 接入。</li>
                        </ol>
                      </details>
                    )}
                  </div>
                )}
              </Section>
            </div>
          )}
        </div>
      </div>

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
