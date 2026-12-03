/**
 * 哪些 Bot 配置改动会放宽安全边界：这些只有团队管理员能做（收紧不限）。
 *
 * 和「本地命令型 MCP 只有管理员能加」（routes/bots.ts 的 guardStdio）同一个理由：
 * 审批模式改成全自动、工作目录指到别处、Codex 沙箱放开、ACP 自定义命令，组合起来等于在这台机器上随意执行命令；
 * 允许规则、始终允许会永久跳过审批。普通成员能改的话，审批对他们来说就形同虚设。
 */

type Rule = { effect: 'allow' | 'ask'; tool: string; pattern?: string };
export interface GuardedBotFields {
  approvalMode?: 'ask' | 'smart' | 'auto';
  approvalRules?: Rule[] | null;
  allowInstructions?: string[] | null;
  blockInstructions?: string[] | null;
  alwaysAllow?: string[] | null;
  agentConfig?: {
    cwd?: string;
    sandbox?: 'read-only' | 'workspace-write' | 'danger-full-access';
    acpCommand?: string;
    acpArgs?: string[];
    acpEnv?: Record<string, string>;
    mcpToolPolicy?: Record<string, 'allow' | 'ask' | 'block'> | null;
  } | null;
}

/** 新建 Bot 时拿来比较的基线：产品默认值（智能审批、默认工作目录、没有任何放行规则） */
export const NEW_BOT_BASELINE: GuardedBotFields = { approvalMode: 'smart', approvalRules: [], allowInstructions: [], blockInstructions: [], alwaysAllow: [], agentConfig: {} };

const MODE_RANK = { ask: 0, smart: 1, auto: 2 } as const;
/** Codex 沙箱：没设置时是 workspace-write（见 agent/external.ts） */
const SANDBOX_RANK = { 'read-only': 0, 'workspace-write': 1, 'danger-full-access': 2 } as const;
/** MCP 工具策略：没设置时按工具读写推断，视同「询问」 */
const POLICY_RANK = { block: 0, ask: 1, allow: 2 } as const;

const ruleKey = (r: Rule) => JSON.stringify([r.effect, r.tool, r.pattern ?? '']);
const norm = (s: string) => s.trim();
/** after 里有 before 没有的项 */
const added = (before: string[], after: string[]) => {
  const have = new Set(before.map(norm));
  return after.map(norm).filter((x) => x && !have.has(x));
};
/** before 里有、after 里没有的项 */
const removed = (before: string[], after: string[]) => added(after, before);

/**
 * 返回这次改动里放宽安全边界的项（中文说明）；空数组表示普通成员也能改。
 * patch 里没出现的字段视为不变。
 */
export function looseningChanges(before: GuardedBotFields, patch: GuardedBotFields): string[] {
  const out: string[] = [];
  if (patch.approvalMode && MODE_RANK[patch.approvalMode] > MODE_RANK[before.approvalMode ?? 'smart']) {
    out.push(`把审批模式改成「${patch.approvalMode === 'auto' ? '全部自动' : '智能'}」`);
  }
  if (patch.approvalRules) {
    const prev = before.approvalRules ?? [];
    const prevAllow = prev.filter((r) => r.effect === 'allow').map(ruleKey);
    const prevAsk = prev.filter((r) => r.effect === 'ask').map(ruleKey);
    if (added(prevAllow, patch.approvalRules.filter((r) => r.effect === 'allow').map(ruleKey)).length) out.push('添加允许规则');
    if (removed(prevAsk, patch.approvalRules.filter((r) => r.effect === 'ask').map(ruleKey)).length) out.push('删除询问规则');
  }
  if (patch.allowInstructions && added(before.allowInstructions ?? [], patch.allowInstructions).length) out.push('添加或修改允许规则');
  if (patch.blockInstructions && removed(before.blockInstructions ?? [], patch.blockInstructions).length) out.push('删除或修改禁止规则');
  if (patch.alwaysAllow && added(before.alwaysAllow ?? [], patch.alwaysAllow).length) out.push('把工具设为始终允许');

  // agentConfig 在 PATCH 里是整体替换（routes/bots.ts）：没写的项就是回到默认值
  const b = before.agentConfig ?? {};
  const a = patch.agentConfig;
  if (a) {
    // 工作目录：换成别的路径算放宽；清空（回到默认暂存目录）不算
    if (norm(a.cwd ?? '') && norm(a.cwd ?? '') !== norm(b.cwd ?? '')) out.push('修改本机工作目录');
    const sandbox = a.sandbox ?? 'workspace-write';
    if (SANDBOX_RANK[sandbox] > SANDBOX_RANK[b.sandbox ?? 'workspace-write']) out.push(`把 Codex 沙箱改成「${sandbox}」`);
    // ACP 自定义命令会在这台机器上执行：任何改动（清空除外）都算
    const acp = (x: typeof b) => JSON.stringify([norm(x.acpCommand ?? ''), x.acpArgs ?? [], x.acpEnv ?? {}]);
    if (norm(a.acpCommand ?? '') && acp(a) !== acp(b)) out.push('修改 ACP 启动命令');
    const prev = b.mcpToolPolicy ?? {};
    const next = a.mcpToolPolicy ?? {};
    const loosened = Object.entries(next).some(([k, v]) => POLICY_RANK[v] > POLICY_RANK[prev[k] ?? 'ask']);
    // 删掉一条「禁止」也是放宽（回到按读写推断）
    const unblocked = Object.entries(prev).some(([k, v]) => v === 'block' && !(k in next));
    if (loosened || unblocked) out.push('放宽 MCP 工具权限');
  }
  return [...new Set(out)];
}

/** 普通成员做了放宽的改动：抛 403，说明是哪几项 */
export function assertMayLoosen(role: string, before: GuardedBotFields, patch: GuardedBotFields) {
  if (role === 'owner' || role === 'admin') return;
  const items = looseningChanges(before, patch);
  if (items.length) {
    throw Object.assign(new Error(`这些改动会放宽 Bot 的安全边界，只有团队管理员可以做：${items.join('、')}`), { statusCode: 403 });
  }
}

/**
 * 从外部模板导入时（任何人都可能分享模板）：普通成员导入的 Bot 先收回放宽的设置，不整个拒绝。
 * 返回收紧后的字段和给用户看的说明。
 */
export function clampForMember<T extends GuardedBotFields>(t: T): { value: T; notes: string[] } {
  const items = looseningChanges(NEW_BOT_BASELINE, t);
  if (!items.length) return { value: t, notes: [] };
  const value: T = {
    ...t,
    approvalMode: t.approvalMode === 'auto' ? 'smart' : t.approvalMode,
    approvalRules: (t.approvalRules ?? []).filter((r) => r.effect !== 'allow'),
    allowInstructions: [],
    alwaysAllow: [],
    agentConfig: t.agentConfig ? { ...t.agentConfig, ...(t.agentConfig.sandbox === 'danger-full-access' ? { sandbox: 'workspace-write' as const } : {}) } : t.agentConfig,
  };
  return { value, notes: [`模板里的这些设置会放宽安全边界，已先关掉，需要的话请团队管理员开启：${items.join('、')}`] };
}
