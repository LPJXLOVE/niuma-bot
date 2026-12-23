/**
 * 按任务加载工具：工具定义占每次请求约 87% 的输入 token（评测实测），
 * 所以只有常用工具默认加载，浏览器、保险箱、团队协作按需加载。
 *
 * - 根据这次的消息和对话里用过的工具预先加载，避免多走一步
 * - 模型需要别的工具时调用 enable_tools，从下一步开始可用
 * - 体积大的 MCP 连接器各自是一个分组（mcp:<名字>）：一个 Notion 连接器 77 个工具约 6.5 万 token，
 *   2026-12-04 实测占空白 Bot 每次请求的 91%，而 30 天 307 步一次都没用过。小连接器照旧始终加载（不值得多走一步）
 * - 其余不属于任何分组的工具（群聊工具等）始终加载
 */
import { tool, type ToolSet } from 'ai';
import { z } from 'zod';

export const TOOL_GROUPS = {
  browser: {
    label: '浏览器：打开网页、读取页面、点击、输入、选择、拖拽、上传下载、截图、云电脑录屏、读写剪贴板、提取表格、多标签页、请用户接管（登录/验证码）',
    tools: [
      'browser_navigate', 'browser_snapshot', 'browser_run', 'browser_click', 'browser_click_xy', 'browser_hover', 'browser_type', 'browser_select', 'browser_drag',
      'browser_upload', 'browser_download', 'browser_wait', 'browser_tabs', 'browser_extract', 'browser_network', 'browser_press', 'browser_scroll', 'browser_back',
      'browser_screenshot', 'cloud_screen_record', 'cloud_clipboard', 'request_human_takeover',
    ],
  },
  mobile: {
    label: '手机设备：操作已连接的 Android / iOS 真机、模拟器或云真机（查看界面树与截图、点击、滑动、中文输入、安全填凭据、按键、打开 App、云电脑与手机互传文件、请用户接管）',
    tools: [
      'mobile_task', 'mobile_list_devices', 'mobile_snapshot', 'mobile_screenshot', 'mobile_run', 'mobile_tap', 'mobile_swipe',
      'mobile_type', 'mobile_fill_secret', 'mobile_press_key', 'mobile_open_app', 'mobile_list_apps',
      'mobile_push_file', 'mobile_pull_file', 'request_human_takeover',
    ],
  },
  vault: { label: '保险箱：查看保存的账号和密钥，向用户私密请求缺少的凭据，把凭据填进网页（需要同时加载 browser）', tools: ['list_secrets', 'request_secret', 'browser_fill_secret'] },
  team: {
    label: '团队：查看团队成员、创建/修改 Bot、管理浏览器身份并分配给 Bot、创建群聊、委派任务',
    tools: ['list_bots', 'create_bot', 'update_bot', 'list_browser_profiles', 'create_browser_profile', 'assign_browser_profile', 'create_group', 'delegate_task', 'transfer_task', 'stop_delegation', 'ask_bot'],
  },
  email: { label: '邮件：用团队邮箱发信或回复收到的邮件（发出前用户会确认）', tools: ['send_email'] },
  image: { label: '图片生成：按文字描述生成图片（插画、海报、封面、示意图、头像），保存在工作区并显示在对话里', tools: ['generate_image'] },
  routines: { label: '定时任务和提醒：一次性提醒 / 稍后跟进、按时间重复、Webhook 触发；创建、修改、暂停、删除、测试', tools: ['list_routines', 'create_routine', 'update_routine', 'delete_routine', 'run_routine'] },
  factories: { label: '流水线：让几个 Bot 按固定顺序接力完成一件事，可手动或定时运行；创建、修改、运行、删除、查看', tools: ['list_factories', 'save_factory', 'run_factory', 'delete_factory'] },
  pages: { label: '网页与 Canvas：发布交互式 Canvas（React 图表/看板/对比页）或静态 HTML 网页报告，以及修改/读取已有 Canvas', tools: ['publish_page', 'canvas_write', 'canvas_edit', 'canvas_read'] },
  skills: { label: '技能管理：把可复用流程保存为新技能，或从外部源安装技能', tools: ['save_skill', 'install_skill'] },
} as const;
export type ToolGroup = keyof typeof TOOL_GROUPS;
const GROUP_NAMES = Object.keys(TOOL_GROUPS) as ToolGroup[];
const groupOf = new Map<string, ToolGroup>(GROUP_NAMES.flatMap((g) => TOOL_GROUPS[g].tools.map((t) => [t, g] as const)));

/** 这条消息像是要生成图片 */
export const wantsImage = (text: string) => HINTS.image.test(text);

const HINTS: Record<ToolGroup, RegExp> = {
  browser: /https?:\/\/|file:\/\/|www\.|\.(com|cn|org|net|io)\b|网页|网站|浏览器|页面|网址|链接|登录|搜索|截图|录屏|屏幕录制|录制视频|剪贴板|粘贴板|点击|表单|下载|上传|打开.{0,6}(站|页)|看一下.{0,4}(站|页)/i,
  mobile: /手机|真机|云手机|安卓|android|\bios\b|iphone|ipad|苹果手机|\bapp\b|微信|小红书|抖音|美团|淘宝|支付宝|高德|safari|点开.{0,6}(应用|软件|app)|打开.{0,6}(手机|微信|小红书|抖音|美团|淘宝|支付宝|app)/i,
  vault: /密码|账号|帐号|登录|凭据|密钥|口令|token|api[ _-]?key|secret/i,
  team: /create_bot|create_group|浏览器身份|账号身份|多账号|委派|分派|交给|转给|让\s*\S{1,10}\s*(去|来|帮)|团队里|其他\s*bot|别的\s*bot|拉个?群|建个?群|流水线|接力|pipeline|按(固定)?顺序.{0,10}(bot|做|完成|交给)|(?:创建|新建|建|加|开|组)(?:.{0,12})(?:bot|机器人|同事|助理|群聊|讨论群|协作群|小组|产线|群)|\b(?:create|add|start|open)\b.{0,24}\b(?:bot|agent|teammate|group)\b/i,
  email: /邮件|邮箱|发信|回信|回复.{0,4}(邮件|他|她|对方)|e-?mail|【收到邮件】/i,
  image: /生成.{0,8}图|画\s*(一|个|张|幅|下)|画图|绘图|作图|出图|海报|封面|插画|插图|配图|头像|\blogo\b|图标|壁纸|表情包|text.to.image|generate.{0,10}image|illustration|poster|(水彩|油画|漫画|卡通|像素|扁平|写实).{0,4}(风|画)|\bimage\b/i,
  factories: /流水线|工厂|接力|pipeline|factory|按(固定)?顺序.{0,10}(bot|做|完成|交给)|先.{0,12}再.{0,12}(交给|让|由)/i,
  routines: /定时|提醒|跟进|回头|明天|后天|下周|下个月|\d+\s*(分钟|小时|天)(后|以后|之后)|每天|每日|每周|每月|每小时|每分钟|每隔|每个工作日|工作日|早上\s*\d|晚上\s*\d|点钟|提醒我|自动(执行|运行|跑)|routine|cron|webhook|计划任务/i,
  pages: /canvas|画布|交互页|可视化|看板|仪表盘|仪表板|发布.{0,6}(网页|页面|报告)|做成.{0,6}(网页|页面)|静态网页/i,
  skills: /技能|skill|保存.{0,6}(流程|模板|做法)|安装.{0,6}技能|做成技能/i,
};

/** 这次需要预先加载哪些分组 */
export function initialGroups(opts: { text: string; usedTools: string[]; isPrimary: boolean; trigger: string }): Set<string> {
  const on = new Set<string>();
  for (const g of GROUP_NAMES) if (HINTS[g].test(opts.text)) on.add(g);
  for (const t of opts.usedTools) {
    const g = groupOf.get(t);
    if (g) on.add(g);
  }
  if (on.has('vault')) on.add('browser');
  // 委派结果回来时，可能还要继续委派
  if (opts.isPrimary || opts.trigger === 'callback' || opts.trigger === 'delegate') on.add('team');
  return on;
}

/** 对话历史里用过的工具 */
export function toolsUsedIn(messages: { role: string; content: any }[]): string[] {
  const out = new Set<string>();
  for (const m of messages) {
    const c = m.content?.content ?? m.content;
    if (m.role === 'assistant' && Array.isArray(c)) for (const p of c) if (p?.type === 'tool-call') out.add(p.toolName);
  }
  return [...out];
}

// ---------------- MCP 连接器分组 ----------------

/** 一个 MCP 连接器的工具说明（说明 + 参数）超过这么多字符，才按需加载：小的始终加载，免得为它多走一步 */
export const MCP_LAZY_MIN_CHARS = 12_000;

const mcpServerOf = (name: string) => (name.startsWith('mcp__') ? name.split('__')[1] || null : null);

function toolChars(t: any): number {
  const schema = t?.inputSchema?.jsonSchema ?? t?.parameters?.jsonSchema;
  let n = typeof t?.description === 'string' ? t.description.length : 0;
  try {
    n += schema && typeof schema === 'object' ? JSON.stringify(schema).length : 0;
  } catch {}
  return n;
}

/** 工具集里体积大、按需加载的 MCP 连接器：分组名 → 工具名 */
export function mcpLazyGroups(tools: ToolSet): Map<string, string[]> {
  const by = new Map<string, { names: string[]; chars: number }>();
  for (const [name, t] of Object.entries(tools)) {
    const server = mcpServerOf(name);
    if (!server) continue;
    const e = by.get(server) ?? { names: [], chars: 0 };
    e.names.push(name);
    e.chars += toolChars(t);
    by.set(server, e);
  }
  return new Map([...by].filter(([, e]) => e.chars >= MCP_LAZY_MIN_CHARS).map(([server, e]) => [`mcp:${server}`, e.names]));
}

/**
 * 这次要预先加载哪些 MCP 分组：用户的话（或 Bot 的名字、角色）提到了连接器名字，或对话里用过它的工具。
 * 名字按工具名里的写法比较，不区分大小写（@Notion、notion 都算）。
 */
export function mcpPreloadGroups(tools: ToolSet, opts: { text: string; usedTools: string[] }): string[] {
  const text = opts.text.toLowerCase();
  const out: string[] = [];
  for (const [group, names] of mcpLazyGroups(tools)) {
    const server = group.slice(4).toLowerCase();
    // 工具名里非字母数字都换成了 _（见 connectors.ts toolPrefix）：原名里的空格也可能是 _
    const spellings = [server, server.replace(/_/g, ' ')].filter((x) => x.trim().length >= 3);
    const mentioned = spellings.some((x) => text.includes(x));
    if (mentioned || opts.usedTools.some((t) => names.includes(t))) out.push(group);
  }
  return out;
}

/**
 * 分组说明列出全部工具名：模型只能凭这里判断「这件事该不该加载这个连接器」。
 * 只列前几个时，评测里「看看我的日历这周有什么安排」两次都没想到 Notion 有日历工具（2026-12-04）。
 * 名字很省（77 个约 600 token），远小于工具说明本身（约 6.5 万）；太多时截断。
 */
function mcpLabel(group: string, names: string[]): string {
  const short = names.map((n) => n.split('__').slice(2).join('__'));
  let list = '';
  for (const n of short) {
    if (list.length + n.length > 2500) {
      list += '…';
      break;
    }
    list += (list ? '、' : '') + n;
  }
  return `连接器「${group.slice(4)}」的 ${names.length} 个工具：${list}`;
}

/**
 * 给工具集加上 enable_tools，并返回每一步该启用哪些工具。
 * 已经全部加载（或没有可按需加载的分组）时不加 enable_tools。
 * enabled 里可以有内置分组名，也可以有 mcp:<名字>（见 mcpPreloadGroups）。
 */
export function withToolLoading(
  tools: ToolSet,
  enabled: Set<string>,
  hooks?: { onEnable?: (newlyEnabled: string[]) => Promise<string | null> | string | null },
) {
  const mcp = mcpLazyGroups(tools);
  const groupFor = new Map<string, string>(groupOf);
  for (const [g, names] of mcp) for (const n of names) groupFor.set(n, g);
  const labelOf = (g: string) => (g in TOOL_GROUPS ? TOOL_GROUPS[g as ToolGroup].label : mcpLabel(g, mcp.get(g) ?? []));
  const available = [...GROUP_NAMES.filter((g) => TOOL_GROUPS[g].tools.some((t) => t in tools)), ...mcp.keys()];
  const lazy = () => available.filter((g) => !enabled.has(g));
  if (!lazy().length) return { tools, activeTools: () => Object.keys(tools) };
  // 只列出真正没加载的分组：列出已加载的会让模型重复加载，白白多一轮
  const notLoaded = lazy();
  const loaded = available.filter((g) => enabled.has(g));
  const all: ToolSet = {
    ...tools,
    enable_tools: tool({
      description: `加载更多工具（从下一步开始可用）。还没有加载的工具组：\n${notLoaded.map((g) => `- ${g}：${labelOf(g)}`).join('\n')}${loaded.length ? `\n已经加载、可以直接用的：${loaded.join('、')}（不用再加载）` : ''}\n需要用到时先调用这个工具，不要说自己做不到。`,
      inputSchema: z.object({ groups: z.array(z.enum(notLoaded as [string, ...string[]])).min(1) }),
      execute: async ({ groups }) => {
        const before = new Set(enabled);
        for (const g of groups) enabled.add(g);
        if (enabled.has('vault')) enabled.add('browser');
        const newlyEnabled = [...enabled].filter((g) => !before.has(g));
        const extra = newlyEnabled.length ? await hooks?.onEnable?.(newlyEnabled) : null;
        return {
          ok: true,
          enabled: [...enabled],
          note: extra ? `这些工具现在可以用了，继续完成任务。\n${extra}` : '这些工具现在可以用了，继续完成任务。',
        };
      },
    }),
  };
  const activeTools = () =>
    Object.keys(all).filter((name) => {
      if (name === 'enable_tools') return lazy().length > 0;
      const g = groupFor.get(name);
      return !g || enabled.has(g);
    });
  return { tools: all, activeTools };
}
