// Niuma Bot 给本机 Claude Code 的 PreToolUse 钩子，只管「改文件」的工具（Edit / Write / MultiEdit / NotebookEdit）。
//
// 为什么需要：Claude Code 以 acceptEdits 运行时，工作目录里的改文件它自己就放行了，
// 不会走 --permission-prompt-tool（审批桥），所以 Niuma Bot 的审批策略和「读过外部内容之后的自动审核」都管不到这些操作。
// 这里把它们也交给 /api/internal/approvals：服务端决定放行、弹审批卡片，还是拒绝。
//
// 只对服务端的结论表态：批准 → allow（Claude Code 不再自己问，避免和审批桥重复弹卡片）；
// 其余（拒绝、超时、服务端不可达）一律 deny——安全检查本身出错时不放行。
//
// 配置通过临时 JSON 文件路径（argv[2]）传入，避免把令牌放进 Claude Code 子进程的环境变量。
import { readFileSync } from 'node:fs';

const LONG = 31 * 60 * 1000; // 等用户点审批卡片

function reply(decision, reason) {
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: decision, ...(reason ? { permissionDecisionReason: reason } : {}) } }));
}

async function main() {
  let cfg;
  try {
    cfg = JSON.parse(readFileSync(process.argv[2] ?? '', 'utf8'));
  } catch {
    cfg = null;
  }
  // 没有配置说明不是 Niuma Bot 启动的运行：不表态，交给 Claude Code 自己的权限流程
  if (!cfg?.api || !cfg?.runId || !cfg?.token) return;

  let raw = '';
  for await (const chunk of process.stdin) raw += chunk;
  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    return reply('deny', '审批钩子收到的内容无法解析，操作未执行');
  }
  const toolName = String(payload?.tool_name ?? '');
  if (!toolName) return reply('deny', '审批钩子没有收到工具名，操作未执行');

  try {
    const res = await fetch(`${cfg.api}/api/internal/approvals`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ runId: cfg.runId, token: cfg.token, toolName, input: payload?.tool_input ?? {} }),
      signal: AbortSignal.timeout(LONG),
    });
    const { status, message } = await res.json();
    if (status === 'approved') return reply('allow');
    return reply('deny', message ?? (status === 'expired' ? '审批超时，操作未执行' : '用户拒绝了这个操作。请换个方案或询问用户。'));
  } catch (e) {
    return reply('deny', `审批请求失败：${e?.message ?? e}`);
  }
}

main().catch((e) => reply('deny', `审批钩子出错：${e?.message ?? e}`));
