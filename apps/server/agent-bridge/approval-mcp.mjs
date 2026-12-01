// Niuma Bot 给本机 Agent（Claude Code / Codex）的 MCP 工具。Agent 本身在 Mac 上运行，这些工具让它：
// - approve：Claude Code 的 --permission-prompt-tool，需要权限时转到 Niuma Bot 的审批卡片
// - remember：把用户的长期偏好存进 Niuma Bot 的记忆
// - 云电脑工具（cloud_bash、browser_* 等）：在 Niuma Bot 服务端执行，审批、审计规则和模型 Bot 一样
// - copy_to_cloud / copy_from_cloud：在本机工作目录和云电脑 /workspace 之间传文件
//
// 注意：这个进程不在 Codex 的沙箱里，所以往本机写文件要自己把好关（见 inboxFile）
import { constants } from 'node:fs';
import { lstat, mkdir, open, readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

const { OPENBOT_API, OPENBOT_RUN_ID, OPENBOT_TOKEN, OPENBOT_CWD, OPENBOT_CLOUD, OPENBOT_ENGINE, OPENBOT_READONLY, OPENBOT_TEAM_MEMORY } = process.env;
const WORKDIR = OPENBOT_CWD || process.cwd();
const MAX_TRANSFER = 50 * 1024 * 1024;
const LONG = 31 * 60 * 1000; // 等审批 / 长命令

async function post(route, body, timeout = 15_000) {
  const res = await fetch(`${OPENBOT_API}${route}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ runId: OPENBOT_RUN_ID, token: OPENBOT_TOKEN, ...body }),
    signal: AbortSignal.timeout(timeout),
  });
  return res;
}
const text = (t, isError = false) => ({ content: [{ type: 'text', text: t }], isError });

/** 本机路径只能在这个 Bot 的工作目录里（避免把 Mac 上的其他文件传出去）；软链接按指向的真实位置判断 */
async function localPath(p) {
  const root = await realpath(WORKDIR);
  const real = await realpath(path.resolve(root, p));
  if (real !== root && !real.startsWith(root + path.sep)) throw new Error(`只能访问本机工作目录 ${root} 里的文件`);
  return real;
}

/** 从云电脑取回的文件只放进工作目录下的这个子目录 */
const INBOX = 'from-cloud';

/**
 * 打开 from-cloud/ 里的目标文件准备写入。
 * - 不能写到 from-cloud/ 以外（.git/hooks、package.json、.envrc 这类会被自动执行的文件都在外面）
 * - 路径里不能有隐藏文件或目录（以 . 开头）
 * - 路径上任何一级是软链接、目标是软链接或硬链接，都拒绝：否则能借它改写工作目录外的文件
 */
async function inboxFile(p) {
  const rel = path.posix.normalize(String(p).replace(/\\/g, '/'));
  const parts = rel.split('/').filter(Boolean);
  if (!parts.length || rel.startsWith('/') || parts.some((x) => x.startsWith('.'))) {
    throw new Error(`本机路径要写成 ${INBOX}/ 里的相对路径，不能以 / 开头，也不能有以 . 开头的部分（例如 report.pdf 或 data/a.csv）`);
  }
  let dir = await realpath(WORKDIR);
  for (const seg of [INBOX, ...parts.slice(0, -1)]) {
    dir = path.join(dir, seg);
    await mkdir(dir).catch((e) => { if (e.code !== 'EEXIST') throw e; });
    const st = await lstat(dir);
    if (st.isSymbolicLink() || !st.isDirectory()) throw new Error(`${path.relative(WORKDIR, dir)} 不是普通目录（可能是软链接），拒绝写入`);
  }
  const dest = path.join(dir, parts[parts.length - 1]);
  // O_NOFOLLOW：目标是软链接时直接失败；先不截断，确认是普通文件、没有硬链接后再清空
  const fh = await open(dest, constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW, 0o644).catch((e) => {
    throw new Error(e.code === 'ELOOP' ? `${INBOX}/${parts.join('/')} 是软链接，拒绝写入` : e.message);
  });
  const st = await fh.stat();
  if (!st.isFile() || st.nlink > 1) {
    await fh.close();
    throw new Error(`${INBOX}/${parts.join('/')} 不是普通文件（可能是硬链接），拒绝写入`);
  }
  await fh.truncate(0);
  return { fh, dest };
}

const STATIC = [
  {
    name: 'approve',
    description: 'Ask the Niuma Bot user to approve a tool call',
    inputSchema: { type: 'object', properties: { tool_name: { type: 'string' }, input: { type: 'object' }, tool_use_id: { type: 'string' } }, required: ['tool_name'] },
    async call({ tool_name, input = {}, tool_use_id }) {
      let decision = { behavior: 'deny', message: 'Niuma Bot 审批服务不可用' };
      try {
        const res = await post('/api/internal/approvals', { toolName: tool_name, input, ...(tool_use_id ? { toolUseId: tool_use_id } : {}) }, LONG);
        const { status, message, answers } = await res.json();
        decision =
          status === 'approved'
            // AskUserQuestion：答案要放进 updatedInput.answers，模型才拿得到（否则它会收到「The user did not answer the questions」）
            ? { behavior: 'allow', updatedInput: answers ? { ...input, answers } : input }
            : { behavior: 'deny', message: message ?? (status === 'expired' ? '审批超时，操作未执行' : '用户拒绝了这个操作。请换个方案或询问用户。') };
      } catch (e) {
        decision = { behavior: 'deny', message: `审批请求失败：${e?.message ?? e}` };
      }
      return text(JSON.stringify(decision));
    },
  },
  {
    name: 'remember',
    description: '把用户长期适用的偏好、约定或事实存进 Niuma Bot 长期记忆。scope="user" 存跨 Bot 共享的用户画像；scope="bot"（默认）存当前 Bot 经验。project 默认 30 天有效期（可用 ttlDays 指定）。不要存密码或一次性细节。',
    inputSchema: {
      type: 'object',
      properties: {
        content: { type: 'string', minLength: 1, maxLength: 2000 },
        type: { type: 'string', enum: ['user', 'feedback', 'project', 'reference'] },
        title: { type: 'string', maxLength: 100 },
        scope: { type: 'string', enum: ['bot', 'user'] },
        ttlDays: { type: 'integer', minimum: 1, maximum: 365 },
      },
      required: ['content'],
    },
    async call({ content, type, title, scope, ttlDays }) {
      const res = await post('/api/internal/memories', {
        content,
        ...(type ? { type } : {}),
        ...(title ? { title } : {}),
        ...(scope ? { scope } : {}),
        ...(ttlDays !== undefined ? { ttlDays } : {}),
      });
      const j = await res.json().catch(() => ({}));
      return res.ok && j.ok !== false ? text(`已记住（${j.id ?? ''}）：${content}`) : text(`保存失败：${j.error ?? res.status}`, true);
    },
  },
  {
    name: 'update_memory',
    description: '原地更新一条已有的 Niuma Bot 长期记忆（用户手动添加的记忆只读）。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', minLength: 1 },
        content: { type: 'string', minLength: 1, maxLength: 2000 },
        type: { type: 'string', enum: ['user', 'feedback', 'project', 'reference'] },
        title: { type: 'string', maxLength: 100 },
        ttlDays: { type: 'integer', minimum: 0, maximum: 365 },
      },
      required: ['id', 'content'],
    },
    async call({ id, content, type, title, ttlDays }) {
      const res = await post('/api/internal/memories/update', {
        id,
        content,
        ...(type ? { type } : {}),
        ...(title ? { title } : {}),
        ...(ttlDays !== undefined ? { ttlDays } : {}),
      });
      const j = await res.json().catch(() => ({}));
      return res.ok && j.ok !== false ? text(`已更新记忆（${id}）：${content}`) : text(`更新失败：${j.error ?? res.status}`, true);
    },
  },
  {
    name: 'recall',
    description: '读取或搜索 Niuma Bot 长期记忆（同时检索用户画像、团队共享共识与个人长期记忆）。',
    inputSchema: {
      type: 'object',
      properties: {
        ids: { type: 'array', items: { type: 'string' }, maxItems: 20 },
        query: { type: 'string', maxLength: 200 },
      },
    },
    async call({ ids, query }) {
      const res = await post('/api/internal/memories/recall', { ...(ids ? { ids } : {}), ...(query ? { query } : {}) });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) return text(`查询失败：${j.error ?? res.status}`, true);
      const list = Array.isArray(j.memories) ? j.memories : [];
      return text(list.length ? JSON.stringify(list, null, 2) : '没有找到匹配的记忆');
    },
  },
  {
    name: 'recall_history',
    description: '检索历史对话的情景记忆（摘要与交付物路径）。当用户提到「上次/上周/之前做的方案或文件」时调用。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', maxLength: 200 },
        days: { type: 'integer', minimum: 1, maximum: 365 },
        limit: { type: 'integer', minimum: 1, maximum: 10 },
        allBots: { type: 'boolean' },
      },
    },
    async call({ query, days, limit, allBots }) {
      const res = await post('/api/internal/memories/history', {
        ...(query ? { query } : {}),
        ...(days !== undefined ? { days } : {}),
        ...(limit !== undefined ? { limit } : {}),
        ...(allBots !== undefined ? { allBots } : {}),
      });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) return text(`查询历史失败：${j.error ?? res.status}`, true);
      const list = Array.isArray(j.episodes) ? j.episodes : [];
      return text(list.length ? JSON.stringify(list, null, 2) : '没有找到匹配的历史对话记录');
    },
  },
  {
    name: 'forget',
    description: '删除一条已经过时或错误的 Niuma Bot 长期记忆（用户手动添加的记忆只读，不能自动删除）。',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', minLength: 1 } },
      required: ['id'],
    },
    async call({ id }) {
      const res = await post('/api/internal/memories/forget', { id });
      const j = await res.json().catch(() => ({}));
      return res.ok && j.ok !== false ? text(`已删除记忆：${id}`) : text(`删除失败：${j.error ?? res.status}`, true);
    },
  },
  ...(OPENBOT_TEAM_MEMORY === '1'
    ? [
        {
          name: 'save_team_memory',
          description:
            '【主 Bot 专属】新增或更新全团队共享记忆（团队内所有 Bot 每次运行都会看到）。仅当用户在单聊里明确要求全团队共同遵守某项长期共识、品牌口径或红线时调用；个人偏好用 remember，群产线 SOP/目录用 board_update(project)。传 id 可更新已有条目，同标题会自动更新。',
          inputSchema: {
            type: 'object',
            properties: {
              id: { type: 'string', description: '可选：既有团队记忆 ID（先用 recall 查询 scope="team"）' },
              content: { type: 'string', minLength: 1, maxLength: 2000 },
              title: { type: 'string', maxLength: 100 },
              type: { type: 'string', enum: ['user', 'feedback', 'project', 'reference'] },
            },
            required: ['content'],
          },
          async call({ id, content, title, type }) {
            const res = await post('/api/internal/team-memories/save', { ...(id ? { id } : {}), content, ...(title ? { title } : {}), ...(type ? { type } : {}) });
            const j = await res.json().catch(() => ({}));
            return res.ok && j.ok !== false
              ? text(`已${j.updated ? '更新' : '保存'}全团队记忆（${j.id}）：${content}`)
              : text(`保存失败：${j.error ?? res.status}`, true);
          },
        },
        {
          name: 'delete_team_memory',
          description: '【主 Bot 专属】删除一条已过时或错误的全团队共享记忆（先用 recall 找到 scope="team" 的 id；仅在用户明确要求删除时调用）。',
          inputSchema: {
            type: 'object',
            properties: { id: { type: 'string', minLength: 1 } },
            required: ['id'],
          },
          async call({ id }) {
            const res = await post('/api/internal/team-memories/delete', { id });
            const j = await res.json().catch(() => ({}));
            return res.ok && j.ok !== false ? text(`已删除全团队记忆：${id}`) : text(`删除失败：${j.error ?? res.status}`, true);
          },
        },
      ]
    : []),
  {
    name: 'save_skill',
    description: '把一套可复用的做事流程保存或更新到 Niuma Bot 技能库（设置页可见、可共享给团队，之后可用 /技能名 调用）。用户让你“存成技能 / 记住这个流程”时调用。',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', minLength: 1, maxLength: 40, description: '简短的名字，例如「抖音口播」或「weekly-report」' },
        description: { type: 'string', minLength: 1, maxLength: 200, description: '一句话说明什么时候用' },
        content: { type: 'string', minLength: 20, maxLength: 50000, description: 'Markdown 格式的完整操作说明与检查步骤' },
      },
      required: ['name', 'description', 'content'],
    },
    async call({ name, description, content }) {
      const res = await post('/api/internal/skills/save', { name, description, content });
      const j = await res.json().catch(() => ({}));
      return res.ok && j.ok !== false
        ? text(`技能「${j.name ?? name}」已${j.updated ? '更新' : '保存'}，以后可以用 /${j.name ?? name} 调用`)
        : text(`保存失败：${j.error ?? res.status}`, true);
    },
  },
];

const TRANSFER = [
  {
    name: 'copy_to_cloud',
    description: '把本机工作目录里的文件复制到云电脑（比如让云电脑的浏览器上传它）。最大 50 MB。',
    inputSchema: {
      type: 'object',
      properties: { localPath: { type: 'string', description: '本机文件，相对工作目录或绝对路径（必须在工作目录内）' }, cloudPath: { type: 'string', description: '云电脑上的目标路径，例如 /workspace/report.pdf' } },
      required: ['localPath', 'cloudPath'],
    },
    async call({ localPath: lp, cloudPath }) {
      const abs = await localPath(lp);
      const st = await stat(abs);
      if (!st.isFile()) throw new Error('不是文件');
      if (st.size > MAX_TRANSFER) throw new Error(`文件太大（${Math.round(st.size / 1048576)} MB），上限 50 MB`);
      const res = await post('/api/internal/files/put', { path: cloudPath, base64: (await readFile(abs)).toString('base64'), localPath: abs }, 5 * 60_000);
      const j = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(j.error ?? `HTTP ${res.status}`);
      return text(`已复制到云电脑：${j.path}（${j.bytes} 字节）`);
    },
  },
  {
    name: 'copy_from_cloud',
    description: `把云电脑上的文件（比如浏览器下载的文件、截图）复制到本机工作目录下的 ${INBOX}/ 文件夹。最大 50 MB。只能放进 ${INBOX}/，不能覆盖工作目录里的其他文件；要用到别处时，检查内容后再自己移动。`,
    inputSchema: {
      type: 'object',
      properties: {
        cloudPath: { type: 'string', description: '云电脑上的文件，例如 /workspace/downloads/a.csv' },
        localPath: { type: 'string', description: `${INBOX}/ 里的相对路径，例如 a.csv 或 data/a.csv；默认用原文件名` },
      },
      required: ['cloudPath'],
    },
    async call({ cloudPath, localPath: lp }) {
      const res = await post('/api/internal/files/get', { path: cloudPath }, 5 * 60_000);
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error ?? `HTTP ${res.status}`);
      const buf = Buffer.from(await res.arrayBuffer());
      const { fh, dest } = await inboxFile(lp || path.posix.basename(cloudPath));
      try {
        await fh.writeFile(buf);
      } finally {
        await fh.close();
      }
      return text(`已复制到本机：${dest}（${buf.length} 字节）`);
    },
  },
];

// 团队和云电脑工具的定义从 Niuma Bot 拿（遵循 Bot 的工具开关）
let remoteTools = [];
try {
  const res = await post('/api/internal/tools', {});
  if (res.ok) remoteTools = (await res.json()).tools ?? [];
} catch {
  // Niuma Bot 暂时连不上：只提供基础工具
}
const remoteNames = new Set(remoteTools.map((t) => t.name));
// approve 只给 Claude Code 当权限确认工具用，Codex / Antigravity 看不到
// 只读模式时不提供 copy_from_cloud：这个进程不受沙箱限制，不能让它替只读的 Agent 写文件
const transfer = TRANSFER.filter((t) => t.name !== 'copy_from_cloud' || OPENBOT_READONLY !== '1');
const local = [...STATIC.filter((t) => t.name !== 'approve' || OPENBOT_ENGINE === 'claude-code'), ...(OPENBOT_CLOUD === '1' && remoteTools.some((t) => t.name.startsWith('cloud_') || t.description.startsWith('【云电脑】')) ? transfer : [])];
const byName = new Map(local.map((t) => [t.name, t]));

const server = new Server({ name: 'niuma_bot', version: '0.2.0' }, { capabilities: { tools: {} } });

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [...local.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })), ...remoteTools],
}));

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const { name, arguments: args = {} } = req.params;
  try {
    const t = byName.get(name);
    if (t) return await t.call(args);
    if (!remoteNames.has(name)) return text(`没有这个工具：${name}`, true);
    const res = await post('/api/internal/tools/call', { name, input: args }, LONG);
    const j = await res.json().catch(() => ({}));
    if (!res.ok) return text(j.error ?? `HTTP ${res.status}`, true);
    return j;
  } catch (e) {
    return text(`${e?.message ?? e}`, true);
  }
});

await server.connect(new StdioServerTransport());
