import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireTeamAdmin, tenant } from '../lib/tenant.js';
import {
  adbAvailable,
  createMobileDriver,
  deleteMobileDevice,
  discoverAdbDevices,
  discoverIosDevices,
  getTeamMobileDevice,
  iosToolchainAvailable,
  listTeamMobileDevices,
  pairWirelessAdb,
  probeMobileDevice,
  registerMobileDevice,
} from '../mobile/index.js';
import type { MobileKey } from '../mobile/types.js';

export async function mobileRoutes(app: FastifyInstance) {
  /** 环境状态 + 自动发现本机 Android(ADB) / iOS(真机与模拟器) 设备 + 当前团队已配置设备 */
  app.get('/api/mobile/status', async (req) => {
    const { teamId } = tenant(req);
    const [adb, ios] = await Promise.all([adbAvailable(), iosToolchainAvailable()]);
    const [discovered, discoveredIos, saved] = await Promise.all([
      adb.ok ? discoverAdbDevices().catch(() => []) : Promise.resolve([]),
      ios.ok ? discoverIosDevices().catch(() => []) : Promise.resolve([]),
      listTeamMobileDevices(teamId),
    ]);
    const devices = await Promise.all(
      saved.map(async (d) => ({
        ...d,
        status: await probeMobileDevice(d),
      })),
    );
    return { adb, ios, discovered, discoveredIos, devices };
  });

  /** 仅列出团队已配置的手机设备（供对话页快速判断是否显示“手机画面”按钮） */
  app.get('/api/mobile/devices', async (req) => {
    const { teamId } = tenant(req);
    const saved = await listTeamMobileDevices(teamId);
    return Promise.all(saved.map(async (d) => ({ ...d, status: await probeMobileDevice(d) })));
  });

  /** 添加/绑定手机（支持 Android USB/无线/远程 ADB，以及 iOS 真机/模拟器/云 iPhone 的 WDA 地址） */
  app.post('/api/mobile/devices', async (req) => {
    const { teamId } = requireTeamAdmin(req);
    const body = z
      .object({
        name: z.string().trim().min(1).max(60),
        serial: z.string().trim().min(1).max(200),
        driver: z.enum(['adb', 'wda', 'cloud']).optional(),
        os: z.enum(['android', 'ios']).optional(),
        wdaUrl: z.string().trim().max(200).optional(),
      })
      .parse(req.body);
    const created = await registerMobileDevice(teamId, {
      name: body.name,
      serial: body.serial,
      driver: body.driver,
      os: body.os,
      meta: body.wdaUrl ? { wdaUrl: body.wdaUrl } : undefined,
    });
    const status = await probeMobileDevice(created);
    return { ...created, status };
  });

  /** Android 11+ 无线调试配对码配对（adb pair），配对后原地更新或自动接入团队 */
  app.post('/api/mobile/pair', async (req) => {
    const { teamId } = requireTeamAdmin(req);
    const body = z
      .object({
        code: z.string().trim().regex(/^\d{6}$/, '请输入 6 位数字配对码'),
        pairingEndpoint: z.string().trim().max(160).optional(),
        connectEndpoint: z.string().trim().max(160).optional(),
        deviceId: z.string().trim().max(80).optional(),
        name: z.string().trim().max(60).optional(),
      })
      .parse(req.body);

    const paired = await pairWirelessAdb({
      code: body.code,
      pairingEndpoint: body.pairingEndpoint || undefined,
      connectEndpoint: body.connectEndpoint || undefined,
    });

    let device: any = null;
    if (paired.connectedEndpoint) {
      // 先探测型号与永久硬件序列号，再按 deviceId 或 hardwareSerial 原地更新，避免重复建设备
      const probe = await createMobileDriver({
        driver: 'adb',
        os: 'android',
        serial: paired.connectedEndpoint,
        meta: {},
      }).status();
      const saved = await registerMobileDevice(teamId, {
        deviceId: body.deviceId || undefined,
        name: body.name || probe.model || paired.connectedEndpoint,
        serial: paired.connectedEndpoint,
        driver: 'adb',
        os: 'android',
        meta: {
          model: probe.model,
          hardwareSerial: probe.hardwareSerial,
          androidVersion: probe.androidVersion,
          width: probe.width,
          height: probe.height,
          portalInstalled: probe.portalInstalled,
          portalEnabled: probe.portalEnabled,
        },
      });
      device = { ...saved, status: probe };
    }

    return {
      ok: true,
      ...paired,
      device,
      message: paired.connectedEndpoint
        ? `配对成功并已连接 ${paired.connectedEndpoint}`
        : `配对成功（${paired.pairedEndpoint}），未自动发现连接端口，请在「Android 直连」补填端口完成连接`,
    };
  });

  /** 删除手机设备 */
  app.delete<{ Params: { id: string } }>('/api/mobile/devices/:id', async (req) => {
    const { teamId } = requireTeamAdmin(req);
    await deleteMobileDevice(teamId, req.params.id);
    return { ok: true };
  });

  /** 一键安装 DroidRun Portal APK 并打开手机无障碍设置 */
  app.post<{ Params: { id: string } }>('/api/mobile/devices/:id/portal', async (req, reply) => {
    const { teamId } = requireTeamAdmin(req);
    const dev = await getTeamMobileDevice(teamId, req.params.id);
    if (!dev) return reply.code(404).send({ error: '手机设备不存在' });
    const driver = createMobileDriver(dev);
    const res = await driver.installPortal();
    const status = await probeMobileDevice(dev);
    return { ...res, status };
  });

  /** 将 USB 真机切换为局域网无线调试（adb tcpip 5555） */
  app.post<{ Params: { id: string } }>('/api/mobile/devices/:id/tcpip', async (req, reply) => {
    const { teamId } = requireTeamAdmin(req);
    const dev = await getTeamMobileDevice(teamId, req.params.id);
    if (!dev) return reply.code(404).send({ error: '手机设备不存在' });
    const driver = createMobileDriver(dev);
    return driver.enableTcpip(5555);
  });

  /** 单张实时截图（PNG） */
  app.get<{ Params: { id: string } }>('/api/mobile/devices/:id/screenshot', async (req, reply) => {
    const { teamId } = tenant(req);
    const dev = await getTeamMobileDevice(teamId, req.params.id);
    if (!dev) return reply.code(404).send({ error: '手机设备不存在' });
    const driver = createMobileDriver(dev);
    const buf = await driver.screenshot();
    reply.header('content-type', 'image/png');
    reply.header('cache-control', 'no-store');
    return reply.send(buf);
  });

  /** 实时 MJPEG 画面流：iOS 优先直通 WDA 原生 9100 MJPEG 流（15-30 FPS），不可用或 Android 时自动走截帧流 */
  app.get<{ Params: { id: string } }>('/api/mobile/devices/:id/stream', async (req, reply) => {
    const { teamId } = tenant(req);
    const dev = await getTeamMobileDevice(teamId, req.params.id);
    if (!dev) return reply.code(404).send({ error: '手机设备不存在' });
    const driver = createMobileDriver(dev);

    // iOS WDA 原生 MJPEG 流透传（同主机 9100 端口）
    if (dev.os === 'ios' || dev.driver === 'wda') {
      try {
        const wdaBase = (dev.meta?.wdaUrl || (dev.serial.startsWith('http') ? dev.serial : 'http://127.0.0.1:8100')).trim();
        const parsed = new URL(wdaBase);
        const mjpegUrl = `${parsed.protocol}//${parsed.hostname}:9100/`;
        const abort = new AbortController();
        const connectTimer = setTimeout(() => abort.abort(), 1800);
        const upstream = await fetch(mjpegUrl, { signal: abort.signal });
        clearTimeout(connectTimer);
        const ct = upstream.headers.get('content-type') ?? '';
        if (upstream.ok && upstream.body && ct.includes('multipart/x-mixed-replace')) {
          reply.hijack();
          const res = reply.raw;
          res.writeHead(200, {
            'Content-Type': ct,
            'Cache-Control': 'no-cache, no-store, must-revalidate',
            Connection: 'keep-alive',
            Pragma: 'no-cache',
          });
          req.raw.on('close', () => abort.abort());
          const reader = upstream.body.getReader();
          try {
            while (true) {
              const { done, value } = await reader.read();
              if (done || res.writableEnded) break;
              res.write(value);
            }
          } catch {
          } finally {
            reader.releaseLock();
            if (!res.writableEnded) res.end();
          }
          return;
        }
        abort.abort();
      } catch {
        // 9100 端口未开放时自动回退到下方通用截帧流
      }
    }

    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      'Content-Type': 'multipart/x-mixed-replace; boundary=openbotframe',
      'Cache-Control': 'no-cache, no-store, must-revalidate',
      Connection: 'keep-alive',
      Pragma: 'no-cache',
    });

    let closed = false;
    req.raw.on('close', () => {
      closed = true;
    });

    let consecutiveErrors = 0;
    while (!closed) {
      const started = Date.now();
      try {
        const frame = await driver.screenshot();
        if (closed) break;
        if (frame.length > 0) {
          consecutiveErrors = 0;
          res.write(`--openbotframe\r\nContent-Type: image/png\r\nContent-Length: ${frame.length}\r\n\r\n`);
          res.write(frame);
          res.write('\r\n');
        }
      } catch {
        consecutiveErrors++;
        if (consecutiveErrors >= 5) break;
        await new Promise((r) => setTimeout(r, 800));
      }
      // 控制帧率，避免空转占满 USB/ADB 带宽
      const elapsed = Date.now() - started;
      const wait = Math.max(80, 260 - elapsed);
      await new Promise((r) => setTimeout(r, wait));
    }
    if (!res.writableEnded) res.end();
  });

  /** 网页端人工接管控制（点击、长按、滑动、文字输入、系统按键） */
  app.post<{ Params: { id: string } }>('/api/mobile/devices/:id/input', async (req, reply) => {
    const { teamId } = tenant(req);
    const dev = await getTeamMobileDevice(teamId, req.params.id);
    if (!dev) return reply.code(404).send({ error: '手机设备不存在' });
    const body = z
      .discriminatedUnion('action', [
        z.object({ action: z.literal('tap'), x: z.number(), y: z.number() }),
        z.object({ action: z.literal('longPress'), x: z.number(), y: z.number(), durationMs: z.number().optional() }),
        z.object({
          action: z.literal('swipe'),
          x1: z.number(),
          y1: z.number(),
          x2: z.number(),
          y2: z.number(),
          durationMs: z.number().optional(),
        }),
        z.object({ action: z.literal('type'), text: z.string(), submit: z.boolean().optional() }),
        z.object({
          action: z.literal('key'),
          key: z.enum(['home', 'back', 'enter', 'recents', 'delete', 'power', 'wake', 'lock', 'volume_up', 'volume_down', 'escape']),
        }),
      ])
      .parse(req.body);
    const driver = createMobileDriver(dev);
    if (body.action === 'tap') await driver.tap(body.x, body.y);
    else if (body.action === 'longPress') await driver.longPress(body.x, body.y, body.durationMs);
    else if (body.action === 'swipe') await driver.swipe(body.x1, body.y1, body.x2, body.y2, body.durationMs);
    else if (body.action === 'type') return { ok: true, ...(await driver.typeText(body.text, { submit: body.submit })) };
    else if (body.action === 'key') await driver.pressKey(body.key as MobileKey);
    return { ok: true };
  });
}
