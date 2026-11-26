// Niuma Bot 给本机 Antigravity CLI（agy）的 PreToolUse 钩子：
// 把 agy 的工具调用映射成 Niuma Bot 的工具名，交由 /api/internal/approvals 按 Bot 的审批策略决定放行、弹审批卡片或拒绝。
//
// 配置通过临时 JSON 文件路径（argv[2]）传入，避免把 OPENBOT_TOKEN 暴露给 agy 子进程的环境变量。
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const LONG = 31 * 60 * 1000; // 等用户点审批卡片
const AGY_MCP_SCHEMA_DIR = path.join(os.homedir(), '.gemini', 'antigravity-cli', 'mcp') + path.sep;

function reply(obj) {
  process.stdout.write(JSON.stringify(obj));
}

/** 把 agy 的工具名和参数映射成 Niuma Bot policy.ts 识别的名称和主参数 */
function mapTool(name, args) {
  const a = args && typeof args === 'object' ? args : {};
  switch (name) {
    case 'run_command':
      return { toolName: 'Bash', input: { command: String(a.CommandLine ?? '') } };
    case 'read_file':
    case 'view_file':
      return { toolName: 'Read', input: { file_path: String(a.Path ?? a.AbsolutePath ?? '') } };
    case 'write_file':
    case 'write_to_file':
      return { toolName: 'Write', input: { file_path: String(a.Path ?? a.TargetFile ?? '') } };
    case 'edit_file':
    case 'replace_file_content':
    case 'multi_replace_file_content':
      return { toolName: 'Edit', input: { file_path: String(a.Path ?? a.TargetFile ?? '') } };
    case 'list_dir':
      return { toolName: 'LS', input: { path: String(a.DirectoryPath ?? '') } };
    case 'find_by_name':
      return { toolName: 'Glob', input: { pattern: String(a.Pattern ?? ''), path: String(a.SearchDirectory ?? '') } };
    case 'grep_search':
      return { toolName: 'Grep', input: { pattern: String(a.Query ?? ''), path: String(a.SearchPath ?? '') } };
    case 'search_web':
      return { toolName: 'web_search', input: { query: String(a.query ?? '') } };
    case 'read_url_content':
      return { toolName: 'web_fetch', input: { url: String(a.Url ?? '') } };
    case 'call_mcp_tool':
      return { toolName: `mcp__${a.ServerName ?? ''}__${a.ToolName ?? ''}`, input: a.Arguments ?? {} };
    default:
      return { toolName: name, input: a };
  }
}

async function main() {
  const cfgPath = process.argv[2];
  let cfg;
  try {
    cfg = cfgPath ? JSON.parse(readFileSync(cfgPath, 'utf8')) : null;
  } catch {
    cfg = null;
  }
  if (!cfg?.api || !cfg?.runId || !cfg?.token) {
    reply({ decision: 'allow' });
    return;
  }

  let raw = '';
  for await (const chunk of process.stdin) raw += chunk;
  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    reply({ decision: 'allow' });
    return;
  }

  const name = String(payload?.toolCall?.name ?? '');
  const args = payload?.toolCall?.args ?? {};
  if (!name) {
    reply({ decision: 'allow' });
    return;
  }

  // Niuma Bot 自己的 MCP 工具（云电脑、记忆等）在服务端已按规则审批，不需要再问一遍
  if ((name === 'call_mcp_tool' && (args?.ServerName === 'niuma_bot' || args?.ServerName === 'openbot')) || name.startsWith('mcp_niuma_bot_') || name.startsWith('mcp_openbot_')) {
    reply({ decision: 'auto_approve' });
    return;
  }

  // agy 调用延迟加载的 MCP 工具前会自动读取 ~/.gemini/antigravity-cli/mcp/ 下的工具 schema，直接放行避免误报越权
  if ((name === 'read_file' || name === 'view_file') && typeof (args?.Path ?? args?.AbsolutePath) === 'string') {
    const p = path.resolve(String(args.Path ?? args.AbsolutePath));
    if (p.startsWith(AGY_MCP_SCHEMA_DIR)) {
      reply({ decision: 'auto_approve' });
      return;
    }
  }

  const mapped = mapTool(name, args);
  try {
    const res = await fetch(`${cfg.api}/api/internal/approvals`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ runId: cfg.runId, token: cfg.token, toolName: mapped.toolName, input: mapped.input }),
      signal: AbortSignal.timeout(LONG),
    });
    const { status, message, answers, text } = await res.json();
    if (status === 'approved' && answers) {
      // ask_question：用户已经在 Niuma Bot 的表单里回答了。agy 没有办法把答案放进工具结果，
      // 所以拒绝这次调用，把答案写在拒绝理由里（实测：模型会把它当作答案，直接据此继续）
      reply({ decision: 'deny', reason: `${text ?? ''}请直接按这些答案继续，不要再调用 ask_question 重复提问。` });
    } else if (status === 'approved') {
      reply({ decision: 'auto_approve' });
    } else {
      reply({
        decision: 'deny',
        reason: message ?? (status === 'expired' ? '审批超时，操作未执行' : '用户拒绝了这个操作。请换个方案或询问用户。'),
      });
    }
  } catch (e) {
    reply({ decision: 'deny', reason: `审批请求失败：${e?.message ?? e}` });
  }
}

main().catch((e) => {
  reply({ decision: 'deny', reason: `审批钩子出错：${e?.message ?? e}` });
});
