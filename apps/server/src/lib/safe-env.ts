/**
 * 给子进程的环境变量：不把 Niuma Bot 服务器自己的密钥（加密密钥、数据库、管理令牌……）传下去。
 *
 * - 本机 Agent（Codex / Claude Code）：去掉 Niuma Bot 的密钥，其余照旧（它们要用你本机的登录、代理等）。
 * - 本地命令型 MCP（stdio）：只给最小的一组（PATH、HOME、语言、代理），加上它自己配置的变量。
 * - 所有子进程共享同一份补全了用户级 bin 目录的 PATH，确保一键安装后的 CLI 在检测与运行时都能被找到。
 */
import { homedir } from 'node:os';
import path from 'node:path';

const OPENBOT_SECRETS = /^(SECRET_KEY|DATABASE_URL|REDIS_URL|ADMIN_TOKEN|TELEGRAM_BOT_TOKEN|TELEGRAM_CHAT_ID|NOTIFY_WEBHOOK_URL|SMTP_\w+|OPENBOT_TEST_\w+|COOKIE_SECURE)$/;

const BASE = ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TMPDIR', 'TEMP', 'TMP', 'TERM', 'TZ',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy', 'ALL_PROXY', 'all_proxy',
  'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'SYSTEMROOT', 'APPDATA', 'LOCALAPPDATA', 'USERPROFILE'];

/** 返回补充了常见用户级 CLI bin 目录的 PATH 字符串（跨平台） */
export function expandedPath(baseEnv: NodeJS.ProcessEnv = process.env): string {
  const sep = process.platform === 'win32' ? ';' : ':';
  const home = homedir();
  const extras = process.platform === 'win32'
    ? [
        path.join(baseEnv.LOCALAPPDATA ?? path.join(home, 'AppData', 'Local'), 'agy', 'bin'),
        path.join(baseEnv.APPDATA ?? path.join(home, 'AppData', 'Roaming'), 'npm'),
      ]
    : [
        path.join(home, '.local', 'bin'),
        path.join(home, '.npm-global', 'bin'),
      ];
  const cur = baseEnv.PATH ?? baseEnv.Path ?? '';
  const parts = cur.split(sep).filter(Boolean);
  for (const dir of extras) {
    if (!parts.includes(dir)) parts.push(dir);
  }
  return parts.join(sep);
}

/** 返回带有扩展 PATH 的完整 process.env 副本（用于本机 CLI 检测与安装） */
export function expandedProcessEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const nextPath = expandedPath(baseEnv);
  return { ...baseEnv, PATH: nextPath, ...(process.platform === 'win32' ? { Path: nextPath } : {}) };
}

export function agentEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !OPENBOT_SECRETS.test(k)) env[k] = v;
  const nextPath = expandedPath();
  env.PATH = nextPath;
  if (process.platform === 'win32') env.Path = nextPath;
  return env;
}

export function mcpEnv(extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const k of BASE) if (process.env[k]) env[k] = process.env[k]!;
  const nextPath = expandedPath();
  env.PATH = nextPath;
  if (process.platform === 'win32') env.Path = nextPath;
  return { ...env, ...extra };
}
