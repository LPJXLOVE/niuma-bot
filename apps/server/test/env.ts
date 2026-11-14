/** 测试环境配置：和开发环境完全隔离（独立数据库、Redis 库、端口、云电脑前缀） */
export const T = {
  apiPort: 4100,
  mockPort: 11998,
  telegramPort: 11997,
  feishuPort: 11995,
  smtpPort: 3027,
  imapPort: 3145,
  db: 'openbot_test',
  sandboxPrefix: 'openbot-test-sandbox',
  owner: { email: 'owner@test.local', password: 'owner-pass-123' },
};

export const API = `http://127.0.0.1:${T.apiPort}`;
export const MOCK_LLM = `http://127.0.0.1:${T.mockPort}/v1`;

export const serverEnv = (): Record<string, string> => ({
  ...(process.env as Record<string, string>),
  NODE_ENV: 'test',
  DATABASE_URL: `postgres://openbot:openbot@localhost:5433/${T.db}`,
  REDIS_URL: 'redis://localhost:6380/1',
  SECRET_KEY: 'test-secret-key-0123456789abcdef',
  ADMIN_TOKEN: 'test-admin-token',
  API_PORT: String(T.apiPort),
  API_HOST: '127.0.0.1',
  WEB_ORIGIN: 'http://localhost:3100',
  WEB_URL: 'http://localhost:3100',
  SANDBOX_DRIVER: 'docker',
  SANDBOX_IMAGE: 'openbot-sandbox:latest',
  SANDBOX_PREFIX: T.sandboxPrefix,
  RUN_MIGRATIONS: '1',
  WORKER_CONCURRENCY: '4',
  TELEGRAM_API_BASE: `http://127.0.0.1:${T.telegramPort}`,
  FEISHU_API_BASE: `http://127.0.0.1:${T.feishuPort}`,
});
