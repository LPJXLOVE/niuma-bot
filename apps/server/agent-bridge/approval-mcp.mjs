// OpenBot 给本机 Agent（Claude Code / Codex）的 MCP 工具。Agent 本身在 Mac 上运行，这些工具让它：
// - approve：Claude Code 的 --permission-prompt-tool，需要权限时转到 OpenBot 的审批卡片
// - remember：把用户的长期偏好存进 OpenBot 的记忆
// - 云电脑工具（cloud_bash、browser_* 等）：在 OpenBot 服务端执行，审批、审计规则和模型 Bot 一样
// - copy_to_cloud / copy_from_cloud：在本机工作目录和云电脑 /workspace 之间传文件
import { mkdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

const { OPENBOT_API, OPENBOT_RUN_ID, OPENBOT_TOKEN, OPENBOT_CWD, OPENBOT_CLOUD, OPENBOT_ENGINE } = process.env;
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

/** 本机路径只能在这个 Bot 的工作目录里（避免把 Mac 上的其他文件传出去） */
async function localPath(p, mustExist) {
  const root = await realpath(WORKDIR);
  const abs = path.resolve(root, p);
  const real = mustExist ? await realpath(abs) : path.join(await realpath(path.dirname(abs)).catch(() => path.dirname(abs)), path.basename(abs));
  if (real !== root && !real.startsWith(root + path.sep)) throw new Error(`只能访问本机工作目录 ${root} 里的文件`);
  return real;
}

const STATIC = [
  {
    name: 'approve',
    description: 'Ask the OpenBot user to approve a tool call',
    inputSchema: { type: 'object', properties: { tool_name: { type: 'string' }, input: { type: 'object' }, tool_use_id: { type: 'string' } }, required: ['tool_name'] },
    async call({ tool_name, input = {} }) {
      let decision = { behavior: 'deny', message: 'OpenBot 审批服务不可用' };
      try {
        const res = await post('/api/internal/approvals', { toolName: tool_name, input }, LONG);
        const { status } = await res.json();
        decision =
          status === 'approved'
            ? { behavior: 'allow', updatedInput: input }
            : { behavior: 'deny', message: status === 'expired' ? '审批超时，操作未执行' : '用户拒绝了这个操作。请换个方案或询问用户。' };
      } catch (e) {
        decision = { behavior: 'deny', message: `审批请求失败：${e?.message ?? e}` };
      }
      return text(JSON.stringify(decision));
    },
  },
  {
    name: 'remember',
    description: '把用户长期适用的偏好、约定或事实存进 OpenBot 的长期记忆（之后每次任务都会提供给你）。用户说“记住…”、“以后都…”时调用。不要存密码或一次性信息。',
    inputSchema: { type: 'object', properties: { content: { type: 'string', minLength: 1, maxLength: 2000 } }, required: ['content'] },
    async call({ content }) {
      const res = await post('/api/internal/memories', { content });
      const j = await res.json().catch(() => ({}));
      return res.ok ? text(`已记住：${content}`) : text(`保存失败：${j.error ?? res.status}`, true);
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
      const abs = await localPath(lp, true);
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
    description: '把云电脑上的文件（比如浏览器下载的文件、截图）复制到本机工作目录。最大 50 MB。',
    inputSchema: {
      type: 'object',
      properties: { cloudPath: { type: 'string', description: '云电脑上的文件，例如 /workspace/downloads/a.csv' }, localPath: { type: 'string', description: '本机目标路径，相对工作目录；默认用原文件名' } },
      required: ['cloudPath'],
    },
    async call({ cloudPath, localPath: lp }) {
      const dest = await localPath(lp || path.posix.basename(cloudPath), false);
      const res = await post('/api/internal/files/get', { path: cloudPath }, 5 * 60_000);
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error ?? `HTTP ${res.status}`);
      const buf = Buffer.from(await res.arrayBuffer());
      await mkdir(path.dirname(dest), { recursive: true });
      await writeFile(dest, buf);
      return text(`已复制到本机：${dest}（${buf.length} 字节）`);
    },
  },
];

// 云电脑工具的定义从 OpenBot 拿（和这个 Bot 的工具开关一致）
let cloud = [];
if (OPENBOT_CLOUD === '1') {
  try {
    const res = await post('/api/internal/tools', {});
    if (res.ok) cloud = (await res.json()).tools ?? [];
  } catch {
    // OpenBot 暂时连不上：只提供基础工具
  }
}
const cloudNames = new Set(cloud.map((t) => t.name));
// approve 只给 Claude Code 当权限确认工具用，Codex 看不到
const local = [...STATIC.filter((t) => t.name !== 'approve' || OPENBOT_ENGINE !== 'codex'), ...(cloud.length ? TRANSFER : [])];
const byName = new Map(local.map((t) => [t.name, t]));

const server = new Server({ name: 'openbot', version: '0.2.0' }, { capabilities: { tools: {} } });

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [...local.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })), ...cloud],
}));

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const { name, arguments: args = {} } = req.params;
  try {
    const t = byName.get(name);
    if (t) return await t.call(args);
    if (!cloudNames.has(name)) return text(`没有这个工具：${name}`, true);
    const res = await post('/api/internal/tools/call', { name, input: args }, LONG);
    const j = await res.json().catch(() => ({}));
    if (!res.ok) return text(j.error ?? `HTTP ${res.status}`, true);
    return j;
  } catch (e) {
    return text(`${e?.message ?? e}`, true);
  }
});

await server.connect(new StdioServerTransport());
