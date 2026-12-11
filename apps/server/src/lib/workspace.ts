/**
 * Bot 工作区：模型 Bot 放附件、读写文件、存生成图片和交付物的地方。
 *
 * - cloud：团队的云电脑（/workspace，团队 Bot 共享）
 * - local：没有云电脑时，落在这台机器上这个 Bot 的工作目录（agentRoot，默认 data/agents/<botId>）
 *
 * 只有模型 Bot 会落到本机；本机 Agent（Codex / Claude Code）本来就在本机目录里干活，
 * 它们的 cloud_* 工具始终指云电脑，没有云电脑时照常报「云电脑不可用」。
 *
 * 本机工作区只由服务端读写（模型 Bot 在本机没有命令行），路径一律限制在工作目录内：
 * 「/workspace/…」映射到工作目录下同名位置，相对路径相对工作目录，其他绝对路径必须已经在工作目录里。
 */
import { lstat, mkdir, readdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { schema } from '../db/index.js';
import { agentRoot } from './bot-files.js';

type Bot = typeof schema.bots.$inferSelect;
export type WorkspaceKind = 'cloud' | 'local';

const TTL_MS = 15_000;
let kindCache: { at: number; ready: boolean } | null = null;

/** 云电脑现在能不能用（缓存 15 秒：每一步工具调用都会问，Docker ping 不能每次都打） */
export async function cloudReady(): Promise<boolean> {
  if (kindCache && Date.now() - kindCache.at < TTL_MS) return kindCache.ready;
  const { sandboxStatus } = await import('../sandbox/index.js');
  const ready = (await sandboxStatus().catch(() => ({ ready: false }))).ready;
  kindCache = { at: Date.now(), ready };
  return ready;
}

/** 测试用：清掉缓存；传 ready 时固定成这个结果（不再探测 Docker，也不查团队用过云电脑没有） */
let forced: boolean | undefined;
export const resetWorkspaceCache = (ready?: boolean) => {
  forced = ready;
  kindCache = ready === undefined ? null : { at: Number.POSITIVE_INFINITY, ready };
  teamCloud.clear();
};

/**
 * 团队用过云电脑没有（云电脑成功启动过一次就记下来，见 sandbox/index.ts）。
 * 用过的团队一直用云电脑：云电脑暂时连不上（Docker 还没启动、离线）就报「云电脑离线」，
 * 不悄悄换到本机——否则同一个 /workspace 路径一会儿在云电脑、一会儿在本机，文件散在两处。
 */
const teamCloud = new Map<string, { at: number; used: boolean }>();
const TEAM_KEY = (teamId: string) => `team-cloud:${teamId}`;

export async function teamUsesCloud(teamId: string): Promise<boolean> {
  if (forced !== undefined) return forced;
  const hit = teamCloud.get(teamId);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.used;
  const { getSetting } = await import('./settings.js');
  const used = !!(await getSetting<{ since: string }>(TEAM_KEY(teamId)).catch(() => null));
  teamCloud.set(teamId, { at: Date.now(), used });
  return used;
}

/** 云电脑成功启动后调用：从此这个团队固定用云电脑 */
export async function markTeamCloud(teamId: string) {
  if (forced !== undefined || teamCloud.get(teamId)?.used) return;
  const { getSetting, setSetting } = await import('./settings.js');
  if (!(await getSetting(TEAM_KEY(teamId)))) await setSetting(TEAM_KEY(teamId), { since: new Date().toISOString() });
  teamCloud.set(teamId, { at: Date.now(), used: true });
}

/** 管理员明确改回本机（比如卸载了 Docker、不再用云电脑） */
export async function unmarkTeamCloud(teamId: string) {
  const { deleteSetting } = await import('./settings.js');
  await deleteSetting(TEAM_KEY(teamId));
  teamCloud.delete(teamId);
}

/** 这个团队的模型 Bot 现在用本机工作区吗：没用过云电脑、并且云电脑现在不能用 */
export async function teamIsLocal(teamId: string): Promise<boolean> {
  if (forced !== undefined) return !forced;
  if (await teamUsesCloud(teamId)) return false;
  return !(await cloudReady());
}

/**
 * 这个 Bot 这次用哪种工作区：
 * - 本机 Agent：始终是云电脑（它们的 cloud_* 工具指云电脑，本机文件它们自己管）
 * - 团队用过云电脑：云电脑（连不上就报离线）
 * - 没用过：云电脑能用就用云电脑（启动成功后记下来，之后固定），不能用就用本机
 */
export async function workspaceKind(bot: Bot): Promise<WorkspaceKind> {
  if (bot.engine !== 'model') return 'cloud';
  return (await teamIsLocal(bot.teamId)) ? 'local' : 'cloud';
}

// ---------------- 本机工作区（纯文件操作，可单测） ----------------

const MAX_OUTPUT = 60_000;
const clip = (s: string) => (s.length > MAX_OUTPUT ? s.slice(0, MAX_OUTPUT / 2) + `\n…[已截断 ${s.length - MAX_OUTPUT} 字符]…\n` + s.slice(-MAX_OUTPUT / 2) : s);
const inside = (p: string, root: string) => p === root || p.startsWith(root + path.sep);

function outsideError(p: string) {
  return Object.assign(new Error(`路径「${p}」不在这个 Bot 的工作目录里`), { statusCode: 403 });
}

/** 把模型给的路径换成工作目录里的绝对路径（只做字面检查；读写前还会按真实路径再查一次） */
export function mapLocalPath(root: string, p = '.'): string {
  const base = path.resolve(root);
  const raw = String(p).replace(/^file:\/\/(?:localhost)?/i, '');
  let abs: string;
  if (raw === '/workspace' || raw.startsWith('/workspace/')) abs = path.resolve(base, '.' + raw.slice('/workspace'.length));
  else abs = path.resolve(base, raw);
  if (!inside(abs, base)) throw outsideError(p);
  return abs;
}

/** 最近一个已经存在的上级目录的真实路径也必须在工作目录里（防止通过软链接写到外面） */
async function assertRealInside(root: string, abs: string, p: string) {
  const realRoot = await realpath(root);
  let probe = abs;
  for (;;) {
    const real = await realpath(probe).catch(() => null);
    if (real) {
      if (!inside(real, realRoot)) throw outsideError(p);
      return;
    }
    const parent = path.dirname(probe);
    if (parent === probe) throw outsideError(p);
    probe = parent;
  }
}

export async function localRead(root: string, { path: p, offset = 0, limit = 2000 }: { path: string; offset?: number; limit?: number }) {
  await mkdir(root, { recursive: true });
  const abs = mapLocalPath(root, p);
  await assertRealInside(root, abs, p);
  const text = await readFile(abs, 'utf8');
  const lines = text.split('\n');
  return { path: abs, totalLines: lines.length, content: clip(lines.slice(offset, offset + limit).join('\n')) };
}

export async function localReadBytes(root: string, p: string): Promise<Buffer | null> {
  try {
    const abs = mapLocalPath(root, p);
    await assertRealInside(root, abs, p);
    return await readFile(abs);
  } catch {
    return null;
  }
}

export async function localWrite(root: string, { path: p, content, encoding }: { path: string; content?: string; encoding?: string }) {
  await mkdir(root, { recursive: true });
  const abs = mapLocalPath(root, p);
  if (abs === path.resolve(root)) throw Object.assign(new Error('要写的是文件，不是工作目录本身'), { statusCode: 400 });
  await assertRealInside(root, abs, p);
  // 目标本身是软链接时不跟过去写
  const existing = await lstat(abs).catch(() => null);
  if (existing?.isSymbolicLink()) throw outsideError(p);
  await mkdir(path.dirname(abs), { recursive: true });
  await assertRealInside(root, path.dirname(abs), p);
  const data = encoding === 'base64' ? Buffer.from(content ?? '', 'base64') : (content ?? '');
  await writeFile(abs, data);
  return { path: abs, bytes: Buffer.byteLength(data) };
}

export async function localList(root: string, { path: p = '.' }: { path?: string } = {}) {
  await mkdir(root, { recursive: true });
  const abs = mapLocalPath(root, p);
  await assertRealInside(root, abs, p);
  const entries = await readdir(abs, { withFileTypes: true });
  const items = await Promise.all(
    entries.filter((e) => !e.name.startsWith('.')).slice(0, 500).map(async (e) => {
      const s = await stat(path.join(abs, e.name)).catch(() => null);
      return { name: e.name, type: (e.isDirectory() ? 'dir' : 'file') as 'dir' | 'file', size: s?.size ?? 0, modified: s?.mtime.toISOString() };
    }),
  );
  return { path: abs, items };
}

/** 只有云电脑上才能做的：执行命令（以及它的网络授权） */
const COMMAND_TOOLS = ['bash', 'request_network_access'];
/** 要有浏览器才能用的：没有云电脑时靠用户 Chrome 里的扩展 */
const isBrowserTool = (name: string) => name.startsWith('browser_') || name === 'request_human_takeover';

/**
 * 没有云电脑时模型 Bot 的工具：文件工具留着（落在本机工作区）；命令只在本机能套系统沙箱时留（macOS，见 local-exec.ts）；
 * 浏览器有扩展在线才留。做不了的工具不给模型看，免得它调用、失败、再跟用户解释一轮。
 */
const CLOUD_ONLY_TOOLS = new Set(['cloud_screen_record', 'cloud_clipboard']);
export function withoutCloudOnly<T extends Record<string, unknown>>(tools: T, opts: { browser: boolean; commands: boolean }): T {
  return Object.fromEntries(Object.entries(tools).filter(([name]) => !CLOUD_ONLY_TOOLS.has(name) && (opts.commands || !COMMAND_TOOLS.includes(name)) && (opts.browser || !isBrowserTool(name)))) as T;
}

// ---------------- 统一入口 ----------------

export interface BotWorkspace {
  kind: WorkspaceKind;
  /** 本机工作区的根目录（云电脑时是 /workspace） */
  root: string;
  read(input: { path: string; offset?: number; limit?: number }): Promise<{ path: string; totalLines: number; content: string }>;
  write(input: { path: string; content?: string; encoding?: 'base64' }): Promise<{ path: string; bytes: number }>;
  list(input?: { path?: string }): Promise<{ path: string; items: { name: string; type: 'dir' | 'file'; size: number; modified?: string }[] }>;
  /** 读原始字节（生成图片的参考图、交付物检查）；读不到返回 null */
  readBytes(p: string): Promise<Buffer | null>;
  /** 某个子目录在这个工作区里的路径，用来告诉模型东西放在哪（如 'images'） */
  at(sub: string): string;
}

/** teamId：云电脑按团队区分（RunContext 里叫 userId） */
export async function botWorkspace(bot: Bot, teamId: string = bot.teamId): Promise<BotWorkspace> {
  if ((await workspaceKind(bot)) === 'local') {
    const root = path.resolve(agentRoot(bot));
    return {
      kind: 'local',
      root,
      read: (input) => localRead(root, input),
      write: (input) => localWrite(root, input),
      list: (input) => localList(root, input),
      readBytes: (p) => localReadBytes(root, p),
      at: (sub) => path.join(root, sub),
    };
  }
  const { getSandbox, sandboxCall } = await import('../sandbox/index.js');
  return {
    kind: 'cloud',
    root: '/workspace',
    read: (input) => sandboxCall(teamId, '/fs/read', { ...input, as: bot.id }),
    write: (input) => sandboxCall(teamId, '/fs/write', { ...input, as: bot.id }, 120_000),
    list: (input = {}) => sandboxCall(teamId, '/fs/list', { ...input, as: bot.id }),
    readBytes: async (p) => {
      const res = await (await getSandbox(teamId)).raw(p, undefined, bot.id).catch(() => null);
      if (!res?.ok) {
        await res?.body?.cancel().catch(() => {});
        return null;
      }
      return Buffer.from(await res.arrayBuffer());
    },
    at: (sub) => path.posix.join('/workspace', sub),
  };
}

/** 没有云电脑时，模型 Bot 做不了的事（执行命令）给模型的说明：不提 Docker 这类词，告诉它怎么跟用户说 */
export const NO_CLOUD_FOR_COMMANDS =
  '现在没有云电脑，不能执行命令（安装软件、跑脚本、处理音视频这类事都做不了）。读写文件、生成图片、发布网页、交付文件照常可用，文件保存在这台电脑上你的工作目录里。' +
  '如果任务一定要执行命令：先把不需要命令的部分做完，再用一句话告诉用户「这一步需要云电脑，开通后我可以接着做」，不要提 Docker、容器、镜像这些词，也不要反复重试。';

/** 团队固定用云电脑、但云电脑现在连不上时给模型的说明 */
export const CLOUD_OFFLINE =
  '云电脑现在连不上（可能还在启动，或者这台电脑上的云电脑服务没有运行）。不要反复重试：先把不需要云电脑的部分做完，再用一句话告诉用户「云电脑暂时离线，恢复后我可以接着做」，不要提 Docker、容器、镜像这些词。';

/** 本机工作区时，追加给模型的说明（放进任务背景那条系统消息，不改稳定提示词，保持缓存） */
export function localWorkspaceNote(root: string, opts: { browser: boolean; commands: boolean }) {
  return [
    '## 工作环境（本次以这里为准，和上面「工作环境」冲突时听这里的）',
    `- 现在没有云电脑，你在用户自己的电脑上干活。你的文件保存在工作目录 ${root}（只有你自己用，团队其他 Bot 看不到）：read_file / write_file / list_files 读写这里，写「/workspace/…」也会自动放进这个目录；用户发来的附件在它的 uploads/ 下。`,
    opts.commands
      ? `- 可以用 bash 执行命令，工作目录就是上面这个（$OPENBOT_WORKDIR；HOME 和临时目录也在里面）。命令跑在系统沙箱里：只能写工作目录，读不到用户家目录里的其他文件，联网只能访问授权过的网站（要别的网站先调用 request_network_access），不能打开或操作别的应用；在本机起的服务（比如 http.server）命令自己连不上。这是 macOS，不是 Linux：没有 apt，命令用 macOS 自带的或用户装好的（python3、git、curl 一般都有）。缺工具时告诉用户要装什么，不要想办法绕过沙箱。`
      : '- 不能执行命令：没有 bash，装软件、跑脚本、处理音视频这类要靠命令的事做不了。先把不需要命令的部分做完，再用一句话告诉用户「这一步需要云电脑，开通后我可以接着做」，不要提 Docker、容器、镜像这些词。',
    opts.browser
      ? '- 浏览器用的是**用户本机的 Chrome 浏览器**（通过 Niuma Bot 扩展），不是云电脑浏览器；回复用户时请如实说在本机 Chrome 中操作，不要说成「云电脑」。登录状态是用户本人的账号：只在扩展允许的网站里操作，输入并提交前会先问用户。'
      : '- 现在没有能用的浏览器。查资料用网页搜索；一定要打开网页操作时，告诉用户在「云电脑与设备 → Chrome 扩展」装上 Niuma Bot 扩展，或者开通云电脑。',
  ].join('\n');
}

// ---------------- 「工作区文件」页：没有云电脑时按 Bot 列本机工作目录 ----------------

type ListItem = { name: string; type: 'dir' | 'file'; size: number; modified?: string; label?: string };

/**
 * 页面上的路径是虚拟的：「/」列出团队里的模型 Bot，「/<botId>/子目录」是那个 Bot 的本机工作目录。
 * 返回 null 表示路径不属于任何 Bot（交给调用方按根目录处理）。
 */
async function resolveTeamLocal(teamId: string, p: string) {
  const [botId, ...rest] = String(p || '/').split('/').filter(Boolean);
  if (!botId) return null;
  const { db, schema } = await import('../db/index.js');
  const { and, eq } = await import('drizzle-orm');
  const [bot] = await db.select().from(schema.bots).where(and(eq(schema.bots.id, botId), eq(schema.bots.teamId, teamId), eq(schema.bots.engine, 'model')));
  if (!bot) return null;
  return { bot, root: path.resolve(agentRoot(bot)), rel: rest.join('/') };
}

/** 没有云电脑时的目录列表；有云电脑返回 null（照旧列云电脑）。realBase 是真实目录，用来和「成果」里登记的路径对上 */
export async function teamLocalListing(teamId: string, dir: string): Promise<{ path: string; realBase?: string; items: ListItem[]; local: true } | null> {
  if (!(await teamIsLocal(teamId))) return null;
  const hit = await resolveTeamLocal(teamId, dir);
  if (!hit) {
    const { db, schema } = await import('../db/index.js');
    const { and, eq } = await import('drizzle-orm');
    const bots = await db.select({ id: schema.bots.id, name: schema.bots.name }).from(schema.bots).where(and(eq(schema.bots.teamId, teamId), eq(schema.bots.engine, 'model')));
    return { path: '/', items: bots.map((b) => ({ name: b.id, label: b.name, type: 'dir' as const, size: 0 })), local: true };
  }
  const res = await localList(hit.root, { path: hit.rel || '.' }).catch((e) => {
    if (e?.code === 'ENOENT') return { path: mapLocalPath(hit.root, hit.rel || '.'), items: [] };
    throw e;
  });
  return { path: `/${hit.bot.id}${hit.rel ? `/${hit.rel}` : ''}`, realBase: res.path, items: res.items, local: true };
}

/** 没有云电脑时读「工作区文件」页里的文件；有云电脑返回 null */
export async function teamLocalRead(teamId: string, p: string) {
  if (!(await teamIsLocal(teamId))) return null;
  const hit = await resolveTeamLocal(teamId, p);
  if (!hit || !hit.rel) throw Object.assign(new Error('文件不存在'), { statusCode: 404 });
  return localRead(hit.root, { path: hit.rel, limit: 5000 });
}
