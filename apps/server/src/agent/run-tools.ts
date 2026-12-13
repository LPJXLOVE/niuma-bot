import type { LanguageModel, ToolSet } from 'ai';
import type { schema } from '../db/index.js';
import { PATROL_TOOL, patrolTools } from '../lib/patrol.js';
import { secretRequestTools } from '../lib/secret-requests.js';
import { userFormTools } from '../lib/user-forms.js';
import { startRun } from '../queue/index.js';
import type { RunContext } from './approval.js';
import { modelCloudTools, modelMobileTools } from './cloud-tools.js';
import { groupTools } from './group-tools.js';
import { subtaskTools } from './subtask.js';
import { deliveryTools, emailTools, factoryTools, imageTools, memoryTools, pageTools, reviewTools, routineTools, sandboxTools, skillInstallTools, skillSaveTools, skillTools, teamTools, vaultTools } from './tools/builtin.js';
import { localNodeTools } from './tools/local-node.js';
import { webSearchTools } from './tools/web-search.js';
import { initialGroups, mcpPreloadGroups, toolsUsedIn, withToolLoading } from './toolsets.js';

export interface AssembleRunToolsParams {
  ctx: RunContext;
  bot: typeof schema.bots.$inferSelect;
  activeBot: typeof schema.bots.$inferSelect;
  run: typeof schema.runs.$inferSelect;
  conv: typeof schema.conversations.$inferSelect | undefined;
  group: boolean;
  patrol: boolean;
  userId: string;
  workspaceKind: 'cloud' | 'local';
  model: LanguageModel;
  members: (typeof schema.bots.$inferSelect)[];
  roster: { name: string }[];
  skills: (typeof schema.skills.$inferSelect)[];
  history: (typeof schema.messages.$inferSelect)[];
  lastText: string;
  mcpTools: ToolSet;
}

/** 装配模型引擎本轮可用工具集、按需加载分组与浏览器身份提示 */
export async function assembleRunTools(p: AssembleRunToolsParams) {
  const { ctx, bot, activeBot, run, conv, group, patrol, userId, workspaceKind, model, members, roster, skills, history, lastText, mcpTools } = p;
  // 配置了图片生成模型才给 Bot 这个工具（没配置时让模型看到只会白白浪费一轮）
  const imageOn = !!(await (await import('../lib/image-gen.js')).resolveImageTarget(bot).catch(() => null));
  const activeBrowserBackend = await (await import('./tools/browser-backend.js')).browserBackend(userId);
  const cloud = await modelCloudTools(ctx);
  const mobile = await modelMobileTools(ctx);
  let tools: ToolSet = {
    ...cloud.tools,
    ...await localNodeTools(ctx),
    ...mobile.tools,
    ...await webSearchTools(ctx),
    ...userFormTools(ctx, { notify: true }),
    ...secretRequestTools(ctx),
    ...pageTools(ctx),
    ...deliveryTools(ctx),
    ...(imageOn ? imageTools(ctx) : {}),
    ...reviewTools(ctx),
    ...memoryTools(ctx),
    ...skillTools(ctx, skills.map((s) => s.name)),
    ...skillSaveTools(ctx),
    ...skillInstallTools(ctx),
    // 定时任务自己触发的运行里不给：避免定时任务再去创建定时任务
    ...(run.trigger === 'routine' ? {} : routineTools(ctx)),
    ...(patrol ? patrolTools(ctx) : {}),
    ...emailTools(ctx),
    // 流水线自己触发的运行里不给：避免流水线再去创建 / 运行流水线
    ...(run.trigger === 'factory' ? {} : factoryTools(ctx)),
    ...teamTools(ctx),
    ...mcpTools,
    ...(group ? groupTools(ctx, conv!, members, run, startRun) : {}),
  };
  if (bot.enabledTools) {
    const allow = new Set(bot.enabledTools);
    // 能用 bash 就能申请网络授权：命令的网络出口默认是关着的，没有这个工具就只能被拦
    if (allow.has('bash')) allow.add('request_network_access');
    // 申请任务级授权本身什么也不做，只是请用户批准范围：总是可用
    allow.add('request_task_permissions');
    // 改动单本身就是请用户审批（提单时会弹审批卡片）；回报结果只是记账：总是可用
    allow.add('propose_changes');
    allow.add('report_changes');
    allow.add(PATROL_TOOL);
    tools = Object.fromEntries(Object.entries(tools).filter(([n]) => allow.has(n) || n.startsWith('mcp__') || (n === 'cloud_task' && cloud.delegated) || (n === 'mobile_task' && mobile.delegated)));
  }
  // 在「连接与工具」里被禁用的 MCP 工具：直接拿掉，模型看不到
  for (const [k, v] of Object.entries(bot.agentConfig?.mcpToolPolicy ?? {})) if (v === 'block') delete tools[k];
  // 临时子 Agent（run_subtask）：每个子任务使用独立 browserOwner 构造隔离的沙箱/浏览器工具（兼容 cloudDelegate 且并发不抢标签页）
  const buildSubtaskSandboxTools = async (subCtx: RunContext): Promise<ToolSet> => {
    let direct: ToolSet = { ...sandboxTools(subCtx), ...vaultTools(subCtx), ...deliveryTools(subCtx) };
    if (workspaceKind === 'local') {
      const { withoutCloudOnly } = await import('../lib/workspace.js');
      direct = withoutCloudOnly(direct, cloud.local ?? { browser: false, commands: false });
    }
    if (bot.enabledTools) {
      const allow = new Set(bot.enabledTools);
      if (allow.has('bash')) allow.add('request_network_access');
      allow.add('request_task_permissions');
      direct = Object.fromEntries(Object.entries(direct).filter(([n]) => allow.has(n)));
    }
    return direct;
  };
  const subtaskPool: ToolSet = { ...tools, ...(cloud.delegated ? await buildSubtaskSandboxTools(ctx) : {}) };
  tools = {
    ...tools,
    ...subtaskTools(ctx, {
      model,
      providerId: activeBot.providerId ?? run.providerId ?? null,
      modelId: activeBot.modelId ?? run.modelId ?? null,
      poolTools: subtaskPool,
      buildTools: buildSubtaskSandboxTools,
    }),
  };
  // 按任务加载工具：浏览器、保险箱、团队协作按需加载（工具定义是每次请求最大的固定开销）
  const groups = initialGroups({ text: lastText, usedTools: toolsUsedIn(history), isPrimary: bot.isPrimary, trigger: run.trigger });
  if (roster.some((member) => lastText.toLowerCase().includes(`@${member.name.toLowerCase()}`))) groups.add('team');
  // 体积大的 MCP 连接器按需加载：这次提到了它（或 Bot 本身就是为它设的）、或对话里用过，就预先加载
  for (const g of mcpPreloadGroups(tools, { text: `${lastText}\n${bot.name}\n${bot.role ?? ''}`, usedTools: toolsUsedIn(history) })) groups.add(g);
  // 动态只读注入当前浏览器身份：仅当绑定了非默认身份且真正启用 browser 分组时注入（平时 0 token）
  const { getBrowserProfileHint } = await import('../lib/browser-profiles.js');
  const customProfileId = bot.agentConfig?.browserProfileId;
  const browserProfileHint = groups.has('browser') ? await getBrowserProfileHint(bot.teamId, customProfileId) : null;
  const loading = withToolLoading(tools, groups, {
    onEnable: async (newly) => (newly.includes('browser') ? getBrowserProfileHint(bot.teamId, customProfileId) : null),
  });
  return {
    tools: loading.tools,
    loading,
    imageOn,
    activeBrowserBackend,
    cloud,
    browserProfileHint,
  };
}
