/**
 * 本机 Agent CLI（Codex / Claude Code / Antigravity）的登录态检测与官方 OAuth 登录拉起。
 *
 * 安全边界：
 * - Niuma Bot 不读取、不解析、不存储任何 OAuth Token 明文，凭据 100% 由官方 CLI 自行管理。
 * - 登录/退出接口仅限团队管理员调用，且单次登录会话最多保留 5 分钟自动清理。
 */
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { promisify } from 'node:util';
import { resolveCommand } from './command.js';

const execFileAsync = promisify(execFile);

export type LocalAgentId = 'codex' | 'claude-code' | 'antigravity';

export interface AgentAuthStatus {
  /** true = 已登录，false = 未登录，null = 由宿主环境托管（不单独检测） */
  loggedIn: boolean | null;
  /** 账号或登录方式摘要，如 "ChatGPT"、"user@example.com · Pro" */
  account: string | null;
  /** 是否支持在 Web 端拉起官方 CLI 登录/退出 */
  supportsLogin: boolean;
}

export interface LoginSessionSnapshot {
  sessionId: string;
  agentId: 'codex' | 'claude-code';
  status: 'pending' | 'succeeded' | 'failed' | 'cancelled';
  authUrl: string | null;
  error: string | null;
  auth?: AgentAuthStatus;
}

interface LoginSession extends LoginSessionSnapshot {
  proc: ChildProcess | null;
  timer: NodeJS.Timeout | null;
  createdAt: number;
}

const sessions = new Map<string, LoginSession>();
const LOGIN_TIMEOUT_MS = 5 * 60_000;

/** 去除终端 ANSI 转义序列 */
function stripAnsi(s: string): string {
  // eslint-disable-next-line no-control-regex
  return s.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '').replace(/\r/g, '');
}

/** 从 CLI 输出中提取官方授权链接 */
function extractAuthUrl(text: string): string | null {
  const clean = stripAnsi(text);
  const m = clean.match(/https:\/\/[^\s"'<>()]+/i);
  if (!m) return null;
  return m[0].replace(/[.,;!?]+$/, '');
}

function cleanEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.CLAUDECODE;
  return env;
}

/** 只读检测本机 CLI 当前登录态 */
export async function detectAgentAuth(id: LocalAgentId, installed: boolean): Promise<AgentAuthStatus> {
  if (!installed) {
    return { loggedIn: false, account: null, supportsLogin: id !== 'antigravity' };
  }

  if (id === 'codex') {
    try {
      const r = resolveCommand('codex', ['login', 'status']);
      const { stdout, stderr } = await execFileAsync(r.command, r.args, { timeout: 6_000, env: cleanEnv() });
      const text = stripAnsi(`${stdout}\n${stderr}`).trim();
      if (/logged\s+in/i.test(text) && !/not\s+logged\s+in/i.test(text)) {
        const method = text.replace(/^logged\s+in\s*(?:using|with)?\s*/i, '').split('\n')[0]?.trim();
        return { loggedIn: true, account: method || 'ChatGPT', supportsLogin: true };
      }
      return { loggedIn: false, account: null, supportsLogin: true };
    } catch {
      return { loggedIn: false, account: null, supportsLogin: true };
    }
  }

  if (id === 'claude-code') {
    try {
      const r = resolveCommand('claude', ['auth', 'status']);
      const { stdout } = await execFileAsync(r.command, r.args, { timeout: 6_000, env: cleanEnv() });
      const clean = stripAnsi(stdout);
      const start = clean.indexOf('{');
      const end = clean.lastIndexOf('}');
      if (start >= 0 && end > start) {
        const data = JSON.parse(clean.slice(start, end + 1)) as {
          loggedIn?: boolean;
          email?: string;
          subscriptionType?: string;
          planTier?: string;
          authMethod?: string;
        };
        if (data.loggedIn) {
          const plan = data.planTier || data.subscriptionType;
          const planLabel = plan ? plan.charAt(0).toUpperCase() + plan.slice(1) : null;
          const account = [data.email, planLabel].filter(Boolean).join(' · ') || data.authMethod || 'Claude';
          return { loggedIn: true, account, supportsLogin: true };
        }
      }
      return { loggedIn: false, account: null, supportsLogin: true };
    } catch {
      return { loggedIn: false, account: null, supportsLogin: true };
    }
  }

  // Antigravity 复用本机 Antigravity 客户端登录态，暂无独立 CLI login 子命令
  return { loggedIn: null, account: '复用本机登录态', supportsLogin: false };
}

function toSnapshot(s: LoginSession): LoginSessionSnapshot {
  return {
    sessionId: s.sessionId,
    agentId: s.agentId,
    status: s.status,
    authUrl: s.authUrl,
    error: s.error,
    ...(s.auth ? { auth: s.auth } : {}),
  };
}

function cleanupOldSessions() {
  const now = Date.now();
  for (const [id, s] of sessions) {
    if (s.status !== 'pending' && now - s.createdAt > 15 * 60_000) {
      sessions.delete(id);
    }
  }
}

/** 启动官方 CLI 登录进程（自动拉起浏览器授权，并捕获授权链接作为兜底） */
export function startAgentLogin(agentId: 'codex' | 'claude-code'): LoginSessionSnapshot {
  cleanupOldSessions();

  // 如果已有同一引擎的进行中会话，先结束旧进程
  for (const s of sessions.values()) {
    if (s.agentId === agentId && s.status === 'pending') {
      cancelLoginSession(s.sessionId);
    }
  }

  const sessionId = `auth_${randomBytes(8).toString('hex')}`;
  const [cmd, args] = agentId === 'codex' ? ['codex', ['login']] : ['claude', ['auth', 'login']];

  const r = resolveCommand(cmd, args as string[]);
  const proc = spawn(r.command, r.args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: cleanEnv(),
  });

  const session: LoginSession = {
    sessionId,
    agentId,
    status: 'pending',
    authUrl: null,
    error: null,
    proc,
    timer: null,
    createdAt: Date.now(),
  };
  sessions.set(sessionId, session);

  let tail = '';
  const onChunk = (buf: Buffer) => {
    const chunk = stripAnsi(buf.toString('utf8'));
    tail = (tail + chunk).slice(-2000);
    if (!session.authUrl) {
      const url = extractAuthUrl(tail);
      if (url) session.authUrl = url;
    }
  };
  proc.stdout?.on('data', onChunk);
  proc.stderr?.on('data', onChunk);

  session.timer = setTimeout(() => {
    if (session.status === 'pending') {
      session.status = 'failed';
      session.error = '登录超时（超过 5 分钟），请重试';
      try { proc.kill('SIGTERM'); } catch {}
      session.proc = null;
    }
  }, LOGIN_TIMEOUT_MS);

  proc.on('error', (err) => {
    if (session.timer) clearTimeout(session.timer);
    session.timer = null;
    session.proc = null;
    if (session.status === 'pending') {
      session.status = 'failed';
      session.error = `无法启动 ${cmd}：${err.message}`;
    }
  });

  proc.on('close', async (code) => {
    if (session.timer) clearTimeout(session.timer);
    session.timer = null;
    session.proc = null;
    if (session.status !== 'pending') return;

    const auth = await detectAgentAuth(agentId, true);
    session.auth = auth;
    if (code === 0 && auth.loggedIn) {
      session.status = 'succeeded';
      session.error = null;
    } else if (auth.loggedIn) {
      session.status = 'succeeded';
      session.error = null;
    } else {
      session.status = 'failed';
      const msg = tail.trim().split('\n').filter(Boolean).slice(-2).join(' · ');
      session.error = msg || `登录未完成（退出码 ${code ?? '未知'}）`;
    }
  });

  return toSnapshot(session);
}

export function getLoginSession(sessionId: string): LoginSessionSnapshot | null {
  const s = sessions.get(sessionId);
  return s ? toSnapshot(s) : null;
}

export function cancelLoginSession(sessionId: string): LoginSessionSnapshot | null {
  const s = sessions.get(sessionId);
  if (!s) return null;
  if (s.status === 'pending') {
    s.status = 'cancelled';
    if (s.timer) clearTimeout(s.timer);
    s.timer = null;
    try { s.proc?.kill('SIGTERM'); } catch {}
    s.proc = null;
  }
  return toSnapshot(s);
}

/** 退出官方 CLI 登录态 */
export async function logoutAgent(agentId: 'codex' | 'claude-code'): Promise<AgentAuthStatus> {
  const [cmd, args] = agentId === 'codex' ? ['codex', ['logout']] : ['claude', ['auth', 'logout']];
  const r = resolveCommand(cmd, args as string[]);
  await execFileAsync(r.command, r.args, { timeout: 10_000, env: cleanEnv() });
  return detectAgentAuth(agentId, true);
}
