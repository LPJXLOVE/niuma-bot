'use client';
import { useCallback, useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { Field, Section, Segmented } from '@/components/settings-ui';
import { MobileLiveView, type MobileDeviceItem } from '@/components/mobile-live-view';
import { RefreshIcon } from '@/components/icons';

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

export default function MobileDevicesPage() {
  const [data, setData] = useState<MobileStatusResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [addOs, setAddOs] = useState<'android' | 'ios'>('android');
  const [remoteName, setRemoteName] = useState('');
  const [remoteSerial, setRemoteSerial] = useState('');
  const [adding, setAdding] = useState(false);
  const [previewId, setPreviewId] = useState<string | null>(null);
  const [previewControl, setPreviewControl] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api<MobileStatusResponse>('/api/mobile/status');
      setData(res);
    } catch (e: any) {
      setError(e?.message ?? '加载手机设备状态失败');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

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
      setNotice(`已添加${opts.os === 'ios' ? ' iOS ' : ' Android '}设备「${opts.name}」`);
      setRemoteName('');
      setRemoteSerial('');
      await load();
    } catch (e: any) {
      setError(e?.message ?? '添加设备失败');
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
      setError(e?.message ?? '删除失败');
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
      setError(e?.message ?? '安装 DroidRun Portal 失败');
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
        setAddOs('android');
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

  const savedSerials = new Set((data?.devices ?? []).map((d) => d.serial));
  const iosDiscovered = data?.discoveredIos ?? [];

  return (
    <div className="flex min-h-0 flex-1 overflow-hidden">
      <div className="min-w-0 flex-1 overflow-y-auto p-4 sm:p-6">
        <div className="mx-auto max-w-3xl space-y-5">
          <div className="flex items-center justify-between gap-3">
            <div>
              <h1 className="text-lg font-semibold">手机设备（Android / iOS 真机与云真机）</h1>
              <p className="mt-0.5 text-xs text-muted">
                支持连接 Android（USB / 无线 / 远程 ADB）与 iOS（真机 / 模拟器 / 云 iPhone WebDriverAgent），Bot 即可操控 App 并支持实时画面人工接管。
              </p>
            </div>
            <button type="button" className="btn shrink-0" onClick={load} disabled={loading}>
              <RefreshIcon className={`size-3.5 ${loading ? 'animate-spin' : ''}`} />
              刷新检测
            </button>
          </div>

          {notice && <div className="rounded-xl border border-ok/30 bg-ok/10 px-3.5 py-2.5 text-xs text-fg">{notice}</div>}
          {error && <div className="rounded-xl border border-err/30 bg-err/10 px-3.5 py-2.5 text-xs text-err">{error}</div>}

          <Section
            title="本机自动发现（Android ADB & iOS）"
            desc={
              <span>
                Android：{data?.adb.ok ? `ADB 已就绪（${data.adb.version ?? data.adb.bin}）` : '未检测到 ADB'}
                {' · '}
                iOS：{data?.ios?.ok ? (data.ios.wdaReachable ? 'Xcode 已就绪，本机 WDA(8100) 在线' : 'Xcode 已就绪（本机 WDA 8100 未启动）') : '未检测到 Xcode CLI'}
              </span>
            }
          >
            {(data && data.discovered.length > 0) || iosDiscovered.length > 0 ? (
              <div className="space-y-2">
                {data?.discovered.map((d) => {
                  const added = savedSerials.has(d.serial);
                  const displayName = d.model || d.product || d.serial;
                  return (
                    <div key={`adb-${d.serial}`} className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-line px-3.5 py-2.5">
                      <div className="min-w-0">
                        <div className="flex items-center gap-2 text-sm font-medium">
                          <span className={`size-2 rounded-full ${d.state === 'device' ? 'bg-ok' : 'bg-warn'}`} />
                          <span className="truncate">{displayName}</span>
                          <span className="rounded bg-hover px-1.5 py-0.5 text-[10px] text-muted uppercase">Android · {d.transport}</span>
                        </div>
                        <div className="mt-0.5 text-xs text-muted">
                          序列号：{d.serial} · 状态：{d.state === 'device' ? '已授权在线' : d.state === 'unauthorized' ? '请在手机上点「允许 USB 调试」' : d.state}
                        </div>
                      </div>
                      {added ? (
                        <span className="text-xs text-muted">已添加到团队</span>
                      ) : (
                        <button
                          type="button"
                          className="btn-primary text-xs"
                          disabled={adding || d.state !== 'device'}
                          onClick={() => addDevice({ name: displayName, serial: d.serial, os: 'android', driver: 'adb' })}
                        >
                          添加到团队
                        </button>
                      )}
                    </div>
                  );
                })}
                {iosDiscovered.map((d) => {
                  const added = savedSerials.has(d.udid) || savedSerials.has(d.wdaUrl);
                  return (
                    <div key={`ios-${d.udid}`} className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-line px-3.5 py-2.5">
                      <div className="min-w-0">
                        <div className="flex items-center gap-2 text-sm font-medium">
                          <span className={`size-2 rounded-full ${data?.ios?.wdaReachable ? 'bg-ok' : 'bg-warn'}`} />
                          <span className="truncate">{d.name}</span>
                          <span className="rounded bg-hover px-1.5 py-0.5 text-[10px] text-muted uppercase">
                            iOS · {d.kind === 'simulator' ? 'Simulator' : '真机'}
                          </span>
                        </div>
                        <div className="mt-0.5 text-xs text-muted">
                          UDID：{d.udid.slice(0, 18)}…{d.iosVersion ? ` · iOS ${d.iosVersion}` : ''} · WDA：{d.wdaUrl}
                        </div>
                      </div>
                      {added ? (
                        <span className="text-xs text-muted">已添加到团队</span>
                      ) : (
                        <button
                          type="button"
                          className="btn-primary text-xs"
                          disabled={adding}
                          onClick={() => addDevice({ name: d.name, serial: d.udid, os: 'ios', driver: 'wda', wdaUrl: d.wdaUrl })}
                        >
                          添加到团队
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            ) : (
              <div className="rounded-xl border border-dashed border-line px-4 py-4 text-xs leading-relaxed text-muted">
                暂未发现已连接的本机设备。
                <br />• <b>Android</b>：开启「USB 调试」连线，或在下方填写无线/云真机 ADB 地址。
                <br />• <b>iOS</b>：连接 iPhone（开启开发者模式）或启动 Xcode 模拟器，并运行 WebDriverAgent（默认端口 8100）。
              </div>
            )}
          </Section>

          <Section title="已绑定的手机设备" desc="添加到团队后，所有 Bot 会自动获得手机操控工具；可在对话页右上角随时打开实时画面。">
            {data && data.devices.length > 0 ? (
              <div className="space-y-3">
                {data.devices.map((d) => {
                  const st = d.status;
                  const isIos = d.os === 'ios' || d.driver === 'wda';
                  const portalOk = st?.portalEnabled ?? d.meta?.portalEnabled;
                  const portalInstalled = st?.portalInstalled ?? d.meta?.portalInstalled;
                  return (
                    <div key={d.id} className="rounded-xl border border-line p-3.5">
                      <div className="flex flex-wrap items-start justify-between gap-3">
                        <div className="min-w-0">
                          <div className="flex items-center gap-2 text-sm font-medium">
                            <span className={`size-2 rounded-full ${st?.online ? 'bg-ok' : 'bg-muted/50'}`} />
                            <span>{d.name}</span>
                            <span className="rounded bg-hover px-1.5 py-0.5 text-[10px] font-medium text-muted uppercase">
                              {isIos ? 'iOS · WDA' : 'Android · ADB'}
                            </span>
                            <span className="truncate rounded bg-hover px-1.5 py-0.5 text-[10px] text-muted">
                              {isIos ? d.meta?.wdaUrl || d.serial : d.serial}
                            </span>
                          </div>
                          <div className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted">
                            <span>{st?.online ? '在线' : `离线${st?.error ? `（${st.error}）` : ''}`}</span>
                            {(st?.model || d.meta?.model) && <span>型号：{st?.model || d.meta?.model}</span>}
                            {(st?.androidVersion || d.meta?.androidVersion || d.meta?.iosVersion) && (
                              <span>
                                {isIos ? 'iOS ' : 'Android '}
                                {st?.androidVersion || d.meta?.iosVersion || d.meta?.androidVersion}
                              </span>
                            )}
                            {(st?.width || d.meta?.width) && (
                              <span>
                                {st?.width || d.meta?.width}×{st?.height || d.meta?.height}
                                {isIos ? ' pt' : ''}
                              </span>
                            )}
                            {!isIos && (
                              <span>
                                Portal：
                                {portalOk ? (
                                  <span className="text-ok">已启用（高速 UI 树 + 中文输入）</span>
                                ) : portalInstalled ? (
                                  <span className="text-warn">已安装，请在手机无障碍里开启</span>
                                ) : (
                                  <span>未安装（使用原生 uiautomator 兜底）</span>
                                )}
                              </span>
                            )}
                          </div>
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <button
                            type="button"
                            className="btn text-xs"
                            disabled={!st?.online}
                            onClick={() => {
                              setPreviewId(d.id);
                              setPreviewControl(true);
                            }}
                          >
                            实时画面
                          </button>
                          {!isIos && !portalOk && (
                            <button
                              type="button"
                              className="btn text-xs"
                              disabled={!st?.online || busyId === d.id}
                              onClick={() => installPortal(d)}
                            >
                              {busyId === d.id ? '处理中…' : portalInstalled ? '重装/打开无障碍' : '一键安装 Portal'}
                            </button>
                          )}
                          {!isIos && !d.serial.includes(':') && (
                            <button
                              type="button"
                              className="btn text-xs"
                              disabled={!st?.online || busyId === d.id}
                              onClick={() => enableTcpip(d)}
                            >
                              切无线调试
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
              <div className="text-xs text-muted">当前团队还没有绑定任何手机设备。</div>
            )}
          </Section>

          <Section
            title="手动添加远程 / 本机设备"
            desc="Android 填无线或云真机 ADB 地址（IP:端口）；iOS 填本地或云 iPhone 的 WebDriverAgent HTTP 地址（默认 http://127.0.0.1:8100）。"
          >
            <Segmented
              value={addOs}
              onChange={(v) => {
                setAddOs(v);
                if (v === 'ios' && !remoteSerial) setRemoteSerial('http://127.0.0.1:8100');
                if (v === 'android' && remoteSerial === 'http://127.0.0.1:8100') setRemoteSerial('');
              }}
              options={[
                { value: 'android', label: 'Android (ADB)' },
                { value: 'ios', label: 'iOS (WebDriverAgent)' },
              ]}
            />
            <form
              className="grid gap-3 sm:grid-cols-2"
              onSubmit={(e) => {
                e.preventDefault();
                if (!remoteName.trim() || !remoteSerial.trim()) return;
                void addDevice({
                  name: remoteName,
                  serial: remoteSerial,
                  os: addOs,
                  driver: addOs === 'ios' ? 'wda' : 'adb',
                  wdaUrl: addOs === 'ios' ? remoteSerial : undefined,
                });
              }}
            >
              <Field label="设备名称">
                <input
                  className="input w-full"
                  placeholder={addOs === 'ios' ? '例如：iPhone 15 / 云 iPhone 01' : '例如：Pixel 5 / 云真机 01'}
                  value={remoteName}
                  onChange={(e) => setRemoteName(e.target.value)}
                />
              </Field>
              <Field label={addOs === 'ios' ? 'WebDriverAgent 地址' : 'ADB 地址（IP:端口）'}>
                <input
                  className="input w-full"
                  placeholder={addOs === 'ios' ? 'http://127.0.0.1:8100' : '192.168.1.20:5555'}
                  value={remoteSerial}
                  onChange={(e) => setRemoteSerial(e.target.value)}
                />
              </Field>
              <div className="sm:col-span-2">
                <button type="submit" className="btn-primary text-xs" disabled={adding || !remoteName.trim() || !remoteSerial.trim()}>
                  {adding ? '连接中…' : '连接并添加'}
                </button>
              </div>
            </form>
            {addOs === 'ios' && (
              <div className="rounded-xl bg-hover/60 px-3.5 py-2.5 text-xs leading-relaxed text-muted">
                <b>本地 iPhone 接入简明步骤：</b>
                <br />1. iPhone 打开「设置 → 隐私与安全性 → 开发者模式」并连上 Mac；
                <br />2. 用 Xcode 打开 Appium <code>WebDriverAgent</code> 工程，给 <code>WebDriverAgentRunner</code> 选好你的 Apple ID 签名并运行到真机（或模拟器）；
                <br />3. 如连真机需端口转发（如 <code>iproxy 8100 8100</code> 或 <code>ios forward 8100 8100</code>），随后在上方填 <code>http://127.0.0.1:8100</code> 即可接入。
              </div>
            )}
          </Section>
        </div>
      </div>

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
