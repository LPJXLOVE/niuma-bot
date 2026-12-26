import net from 'node:net';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { config } from '../config.js';
import { getVncTarget, sandboxCall, sandboxStatus } from '../sandbox/index.js';
import { adminTokenMatches, tokenFromCookieHeader, userFromSession } from '../lib/auth.js';
import { requireTeamAdmin, tenant } from '../lib/tenant.js';
import { draftFromRecording } from '../lib/recording.js';
import { createBrowserProfile, deleteBrowserProfile, getBrowserProfileProxy, listBrowserProfiles, normalizeKeepaliveInput, normalizeProxyInput, resolveBrowserProfileId, resolveStoredProxy, updateBrowserProfile } from '../lib/browser-profiles.js';
import { runBrowserKeepalive } from '../lib/browser-keepalive.js';
import { and, eq } from 'drizzle-orm';
import { db, schema } from '../db/index.js';

const WS_PATH = '/api/sandbox/vnc/ws';

/** 云电脑的远程画面：返回连接信息，并把浏览器的 WebSocket 转发到容器里的 websockify */
export async function sandboxRoutes(app: FastifyInstance) {
  /** 云电脑是否可用（Docker 是否连得上、镜像是否已构建），网页据此提示用户 */
  app.get('/api/sandbox/status', async () => sandboxStatus());

  /**
   * 这个团队的模型 Bot 把文件放在哪、命令在哪跑：cloud = 云电脑；local = 这台电脑上各自的工作目录。
   * 团队用过云电脑就固定是 cloud（云电脑离线时报离线，不悄悄换到本机），见 lib/workspace.ts。
   */
  app.get('/api/workspace/mode', async (req) => {
    const { teamId } = tenant(req);
    const ws = await import('../lib/workspace.js');
    const { localExecSupported } = await import('../lib/local-exec.js');
    const [pinned, local] = await Promise.all([ws.teamUsesCloud(teamId), ws.teamIsLocal(teamId)]);
    return { mode: local ? 'local' : 'cloud', pinnedToCloud: pinned, cloudReady: await ws.cloudReady(), localCommands: localExecSupported() };
  });

  /** 管理员明确改回本机（比如不再用云电脑了）：之后云电脑不可用时，模型 Bot 改用本机工作目录。云电脑上的文件不会搬过来 */
  app.delete('/api/workspace/cloud-pin', async (req) => {
    const { teamId } = requireTeamAdmin(req);
    const ws = await import('../lib/workspace.js');
    await ws.unmarkTeamCloud(teamId);
    const { auditReq } = await import('../lib/audit.js');
    await auditReq(req, { action: 'workspace.unpin-cloud', target: { type: 'team', id: teamId }, summary: '把模型 Bot 的工作区改回「云电脑不可用时用本机」' });
    return { ok: true };
  });

  app.get('/api/sandbox/vnc', async (req, reply) => {
    const t = await getVncTarget(tenant(req).teamId);
    if (!t) return reply.code(404).send({ error: '远程画面只在 Docker 云电脑模式下可用' });
    // 屏幕尺寸和镜像里的 SCREEN_SIZE 一致，前端按这个比例显示，避免黑边
    return { wsPath: WS_PATH, password: t.password, width: 1280, height: 800 };
  });

  /** 唤醒云电脑里的浏览器（被关掉、或还没启动时画面是空的）；支持按 botId、owner（指定 Space 窗口）或 profile 切换 */
  app.post<{ Body: { botId?: string; owner?: string; profile?: string } }>('/api/sandbox/wake', async (req) => {
    const { teamId } = tenant(req);
    let owner: string | undefined = req.body?.owner ? String(req.body.owner).slice(0, 160) : undefined;
    let profile: string | undefined;
    if (req.body?.profile) {
      profile = await resolveBrowserProfileId(teamId, req.body.profile);
    }
    if (req.body?.botId) {
      const [b] = await db
        .select({ id: schema.bots.id, agentConfig: schema.bots.agentConfig })
        .from(schema.bots)
        .where(and(eq(schema.bots.id, req.body.botId), eq(schema.bots.teamId, teamId)));
      if (!owner) owner = b?.id;
      if (!profile) profile = await resolveBrowserProfileId(teamId, b?.agentConfig?.browserProfileId);
    }
    const proxy = await getBrowserProfileProxy(teamId, profile).catch(() => null);
    return sandboxCall(teamId, '/browser', { action: 'wake', owner, profile, proxy }, 60_000);
  });

  /** 云电脑画面点选元素：把屏幕坐标转成当前页面的 DOM 元素信息（selector / ref / 文本），供用户直接注入聊天输入框 */
  app.post<{ Body: { x: number; y: number; botId?: string; owner?: string; profile?: string } }>('/api/sandbox/pick-element', async (req) => {
    const { teamId } = tenant(req);
    const body = z.object({
      x: z.number().finite(),
      y: z.number().finite(),
      botId: z.string().max(120).optional(),
      owner: z.string().max(160).optional(),
      profile: z.string().max(120).optional(),
    }).parse(req.body);
    let owner = body.owner;
    let profile = body.profile ? await resolveBrowserProfileId(teamId, body.profile) : undefined;
    if (body.botId) {
      const [b] = await db
        .select({ id: schema.bots.id, agentConfig: schema.bots.agentConfig })
        .from(schema.bots)
        .where(and(eq(schema.bots.id, body.botId), eq(schema.bots.teamId, teamId)));
      if (!owner) owner = b?.id;
      if (!profile) profile = await resolveBrowserProfileId(teamId, b?.agentConfig?.browserProfileId);
    }
    return sandboxCall(teamId, '/browser', { action: 'pick_element', x: body.x, y: body.y, owner, profile }, 10_000);
  });

  /** 列出当前云电脑浏览器中所有活跃的独立 Space 窗口（供实时画面顶栏可视化与一键切换），同时增量返回最近操作落点供观看模式叠加涟漪 */
  app.get<{ Querystring: { profile?: string; since?: string } }>('/api/sandbox/spaces', async (req) => {
    const { teamId } = tenant(req);
    const profile = req.query?.profile ? await resolveBrowserProfileId(teamId, req.query.profile) : 'default';
    const since = Number(req.query?.since) || 0;
    const raw = await sandboxCall<{
      profile: string;
      spaces: {
        owner: string;
        profile: string;
        url: string;
        title: string;
        spaceWindow: boolean;
        isSubtask: boolean;
        tabs: number;
        lastUsedAt: number;
        active: boolean;
        focused: boolean;
      }[];
      actions?: {
        seq: number;
        at: number;
        owner: string;
        profile: string;
        action: string;
        label: string;
        x: number;
        y: number;
      }[];
    }>(teamId, '/browser', { action: 'list_spaces', profile, since }, 10_000).catch(() => ({ profile, spaces: [], actions: [] }));

    const bots = await db
      .select({ id: schema.bots.id, name: schema.bots.name })
      .from(schema.bots)
      .where(eq(schema.bots.teamId, teamId));
    const botNames = new Map(bots.map((b) => [b.id, b.name]));

    return {
      profile: raw.profile,
      spaces: (raw.spaces ?? []).map((s) => {
        const baseId = s.owner.split(':sub:')[0];
        return {
          ...s,
          botName: botNames.get(baseId) ?? baseId,
        };
      }),
      actions: raw.actions ?? [],
    };
  });

  const proxySchema = z
    .object({
      server: z.string().max(300),
      username: z.string().max(128).optional(),
      password: z.string().max(256).optional(),
      clearPassword: z.boolean().optional(),
      bypass: z.string().max(300).optional(),
    })
    .nullish();

  const keepaliveSchema = z
    .object({
      enabled: z.boolean(),
      cron: z.string().max(80).optional(),
      timezone: z.string().max(64).optional(),
      urls: z.array(z.string().max(500)).max(3),
      expectedUrlPrefix: z.string().max(300).nullish(),
    })
    .nullish();

  /** 团队浏览器身份（多账号自由分配，支持按身份配置独立代理与定时保活）：成员可读，管理员可增删改 */
  app.get('/api/sandbox/browser-profiles', async (req) => listBrowserProfiles(tenant(req).teamId));
  app.post('/api/sandbox/browser-profiles', async (req) => {
    const { teamId } = requireTeamAdmin(req);
    const b = z
      .object({
        name: z.string().min(1).max(40),
        description: z.string().max(120).optional(),
        proxy: proxySchema,
        keepalive: keepaliveSchema,
      })
      .parse(req.body);
    return createBrowserProfile(teamId, b);
  });
  app.patch<{ Params: { id: string } }>('/api/sandbox/browser-profiles/:id', async (req) => {
    const { teamId } = requireTeamAdmin(req);
    const b = z
      .object({
        name: z.string().min(1).max(40).optional(),
        description: z.string().max(120).optional(),
        proxy: proxySchema,
        keepalive: keepaliveSchema,
      })
      .parse(req.body);
    return updateBrowserProfile(teamId, req.params.id, b);
  });
  app.post<{ Params: { id: string } }>('/api/sandbox/browser-profiles/:id/keepalive-now', async (req) => {
    const { teamId } = requireTeamAdmin(req);
    const b = z.object({ keepalive: keepaliveSchema }).optional().parse(req.body ?? undefined);
    const overrideConfig = b?.keepalive !== undefined ? normalizeKeepaliveInput(b.keepalive, null) ?? undefined : undefined;
    return runBrowserKeepalive(teamId, req.params.id, { manual: true, overrideConfig });
  });
  app.post<{ Params: { id: string } }>('/api/sandbox/browser-profiles/:id/test-proxy', async (req) => {
    const { teamId } = requireTeamAdmin(req);
    const b = z.object({ proxy: proxySchema }).optional().parse(req.body ?? undefined);
    let proxy = await getBrowserProfileProxy(teamId, req.params.id);
    if (b?.proxy !== undefined) {
      // 允许在保存前直接测试表单里刚填好的代理
      const stored = normalizeProxyInput(b.proxy, proxy ? { server: proxy.server, username: proxy.username } : null);
      proxy = resolveStoredProxy(stored);
      // 若表单未重填密码但已保存过密码，复用旧密码测试
      if (proxy && !proxy.password && !b.proxy?.clearPassword) {
        const saved = await getBrowserProfileProxy(teamId, req.params.id);
        if (saved?.password && saved.server === proxy.server) proxy.password = saved.password;
      }
    }
    return sandboxCall<{ ok: boolean; ip: string; location?: string; isp?: string; latencyMs: number; viaProxy: boolean }>(
      teamId,
      '/browser',
      { action: 'test_proxy', proxy },
      30_000,
    );
  });
  app.delete<{ Params: { id: string } }>('/api/sandbox/browser-profiles/:id', async (req) => {
    const { teamId } = requireTeamAdmin(req);
    return deleteBrowserProfile(teamId, req.params.id);
  });

  /** 读写云电脑 X11 剪贴板（完整支持 UTF-8 / 中文，不依赖 x11vnc 的 ISO-8859-1 通道） */
  app.get('/api/sandbox/clipboard', async (req) => sandboxCall<{ text: string; unavailable?: boolean }>(tenant(req).teamId, '/clipboard', { action: 'get' }, 10_000));
  app.post<{ Body: { text?: string } | null }>('/api/sandbox/clipboard', async (req) => {
    const text = typeof req.body?.text === 'string' ? req.body.text : '';
    return sandboxCall<{ ok: boolean; unavailable?: boolean }>(tenant(req).teamId, '/clipboard', { action: 'set', text }, 10_000);
  });

  /** 录制：用户在云电脑里操作一遍，生成技能草稿 */
  app.get('/api/sandbox/recording', async (req) => sandboxCall(tenant(req).teamId, '/browser', { action: 'record_status' }, 30_000));
  app.post<{ Body: { profile?: string } | null }>('/api/sandbox/recording/start', async (req) => {
    const { teamId } = tenant(req);
    const profile = await resolveBrowserProfileId(teamId, req.body?.profile);
    const proxy = await getBrowserProfileProxy(teamId, profile).catch(() => null);
    return sandboxCall(teamId, '/browser', { action: 'record_start', profile, proxy }, 60_000);
  });
  app.post<{ Body: { title?: string } | null }>('/api/sandbox/recording/stop', async (req) => {
    const r = await sandboxCall<{ events: any[]; durationMs: number; wasRecording: boolean }>(tenant(req).teamId, '/browser', { action: 'record_stop' }, 30_000);
    return { ...draftFromRecording(r.events ?? [], req.body?.title), events: r.events ?? [], durationMs: r.durationMs, wasRecording: r.wasRecording };
  });

  // WebSocket 升级请求不走 Fastify 路由，在 HTTP server 上直接处理（TCP 透传）
  app.server.on('upgrade', async (req, socket, head) => {
    const url = new URL(req.url ?? '/', 'http://x');
    if (url.pathname !== WS_PATH) return;
    const fail = (code: number, msg: string) => {
      socket.write(`HTTP/1.1 ${code} ${msg}\r\nConnection: close\r\n\r\n`);
      socket.destroy();
    };
    const user = await userFromSession(tokenFromCookieHeader(req.headers.cookie)).catch(() => null);
    const tokenOk = adminTokenMatches(req.headers.authorization, config.adminToken);
    if (!user && !tokenOk) return fail(401, 'Unauthorized');
    // 防跨站：来源必须是配置的网页地址，或与请求同源（经过反向代理时）
    const origin = req.headers.origin;
    const fwdHost = (req.headers['x-forwarded-host'] as string | undefined) ?? req.headers.host;
    let sameHost = false;
    try {
      sameHost = !!origin && new URL(origin).host === fwdHost;
    } catch {}
    if (origin && origin !== config.webOrigin && !sameHost) return fail(403, 'Forbidden');
    // 连接的是“当前团队”的云电脑
    const teamId = user?.teamId ?? ((req.headers['x-openbot-team'] as string) || 'default');
    const t = await getVncTarget(teamId).catch(() => null);
    if (!t) return fail(503, 'Sandbox Unavailable');

    const upstream = net.connect(t.port, t.host, () => {
      // 原样转发升级请求（路径改成 websockify 的根路径）
      const headers = Object.entries(req.headers)
        .filter(([k]) => k !== 'host')
        .flatMap(([k, v]) => (Array.isArray(v) ? v.map((x) => `${k}: ${x}`) : [`${k}: ${v}`]));
      upstream.write([`GET / HTTP/1.1`, `host: ${t.host}:${t.port}`, ...headers, '', ''].join('\r\n'));
      if (head?.length) upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    const close = () => {
      upstream.destroy();
      socket.destroy();
    };
    upstream.on('error', close);
    socket.on('error', close);
    socket.on('close', close);
  });
}
