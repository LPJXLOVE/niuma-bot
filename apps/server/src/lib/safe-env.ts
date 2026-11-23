/**
 * 给子进程的环境变量：不把 Niuma Bot 服务器自己的密钥（加密密钥、数据库、管理令牌……）传下去。
 *
 * - 本机 Agent（Codex / Claude Code）：去掉 Niuma Bot 的密钥，其余照旧（它们要用你本机的登录、代理等）。
 * - 本地命令型 MCP（stdio）：只给最小的一组（PATH、HOME、语言、代理），加上它自己配置的变量。
 */
const OPENBOT_SECRETS = /^(SECRET_KEY|DATABASE_URL|REDIS_URL|ADMIN_TOKEN|TELEGRAM_BOT_TOKEN|TELEGRAM_CHAT_ID|NOTIFY_WEBHOOK_URL|SMTP_\w+|OPENBOT_TEST_\w+|COOKIE_SECURE)$/;

const BASE = ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TMPDIR', 'TEMP', 'TMP', 'TERM', 'TZ',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy', 'ALL_PROXY', 'all_proxy',
  'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'SYSTEMROOT', 'APPDATA', 'LOCALAPPDATA', 'USERPROFILE'];

export function agentEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !OPENBOT_SECRETS.test(k)) env[k] = v;
  return env;
}

export function mcpEnv(extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const k of BASE) if (process.env[k]) env[k] = process.env[k]!;
  return { ...env, ...extra };
}
