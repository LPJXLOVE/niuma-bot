export const API_URL = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000';

export function getToken(): string {
  try {
    return localStorage.getItem('openbot_token') ?? '';
  } catch {
    return '';
  }
}

export async function api<T = any>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const token = getToken();
  const res = await fetch(API_URL + path, {
    method: init.method ?? 'GET',
    headers: {
      ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json?.error ?? `HTTP ${res.status}`);
  return json as T;
}

export function eventsUrl(conversationId: string) {
  const token = getToken();
  return `${API_URL}/api/conversations/${conversationId}/events${token ? `?token=${encodeURIComponent(token)}` : ''}`;
}

// ---------- 类型 ----------
export type ProviderKind = 'openai-compatible' | 'anthropic' | 'openai';
export interface Provider { id: string; name: string; kind: ProviderKind; baseUrl: string | null; apiKeyMasked: string | null; models: string[] }
export interface McpServer { name: string; type: 'stdio' | 'http'; command?: string; args?: string[]; env?: Record<string, string>; url?: string; headers?: Record<string, string> }
export interface Bot {
  id: string; name: string; avatar: string; role: string; providerId: string | null; modelId: string | null;
  temperature: number | null; maxSteps: number; isPrimary: boolean; approvalMode: 'ask' | 'auto';
  alwaysAllow: string[]; mcpServers: McpServer[]; enabledTools: string[] | null;
}
export interface Conversation { id: string; botId: string; title: string; updatedAt: string }
export interface StoredMessage { id: string; runId: string | null; role: 'user' | 'assistant' | 'tool'; content: any; seq: number; createdAt: string }
export interface Approval { id: string; runId: string; toolName: string; input: unknown; status: string }
export interface ConversationDetail extends Conversation {
  messages: StoredMessage[];
  activeRun: { id: string; status: string } | null;
  pendingApprovals: Approval[];
}
export interface Memory { id: string; content: string; createdAt: string }
export interface Skill { id: string; name: string; description: string; content: string }
export interface Routine { id: string; name: string; cron: string; timezone: string; prompt: string; enabled: boolean; lastRunAt: string | null; conversationId: string | null }

export const TOOL_LABELS: Record<string, string> = {
  bash: '执行命令', read_file: '读取文件', write_file: '写入文件', list_files: '列出文件',
  browser_navigate: '打开网页', browser_snapshot: '读取页面', browser_click: '点击', browser_type: '输入',
  browser_press: '按键', browser_scroll: '滚动', browser_back: '后退', browser_screenshot: '截图',
  remember: '记住', forget: '忘记', use_skill: '使用技能', list_bots: '查看团队', delegate_task: '委派任务', get_current_time: '查看时间',
};
export const toolLabel = (n: string) => TOOL_LABELS[n] ?? (n.startsWith('mcp__') ? n.split('__').slice(1).join(' · ') : n);

export interface BotOverview {
  id: string; name: string; avatar: string; isPrimary: boolean; modelId: string | null; busy: boolean;
  lastConversationId: string | null; lastActivityAt: string; preview: string;
}

/** 通知侧栏刷新（发送消息、任务结束、修改 Bot 后调用） */
export const refreshSidebar = () => window.dispatchEvent(new Event('openbot:refresh'));

export function relTime(iso: string): string {
  const d = new Date(iso);
  const now = new Date();
  const days = Math.floor((new Date(now.toDateString()).getTime() - new Date(d.toDateString()).getTime()) / 86400000);
  if (days === 0) return d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
  if (days === 1) return '昨天';
  if (days < 7) return ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][d.getDay()];
  return `${d.getMonth() + 1}/${d.getDate()}`;
}
