/** 评测环境：和开发、测试环境完全隔离（独立数据库、Redis 库、端口、云电脑前缀） */
export const E = {
  apiPort: 4200,
  mockPort: 11996,
  db: 'openbot_eval',
  redisDb: 2,
  sandboxPrefix: 'openbot-eval-sandbox',
  owner: { email: 'eval@eval.local', password: 'eval-pass-123' },
};
export const API = `http://127.0.0.1:${E.apiPort}`;
export const MOCK_LLM = `http://127.0.0.1:${E.mockPort}/v1`;

export const evalEnv = (): Record<string, string> => ({
  ...(process.env as Record<string, string>),
  NODE_ENV: 'development',
  DATABASE_URL: `postgres://openbot:openbot@localhost:5433/${E.db}`,
  REDIS_URL: `redis://localhost:6380/${E.redisDb}`,
  SECRET_KEY: 'eval-secret-key-0123456789abcdef0',
  ADMIN_TOKEN: 'eval-admin-token',
  API_PORT: String(E.apiPort),
  API_HOST: '127.0.0.1',
  WEB_ORIGIN: 'http://localhost:3200',
  WEB_URL: 'http://localhost:3200',
  SANDBOX_DRIVER: 'docker',
  SANDBOX_IMAGE: 'niumabot-sandbox:latest',
  SANDBOX_PREFIX: E.sandboxPrefix,
  RUN_MIGRATIONS: '1',
  WORKER_CONCURRENCY: '4',
  // 评测不需要外部推送
  TELEGRAM_BOT_TOKEN: '',
  NOTIFY_WEBHOOK_URL: '',
});
