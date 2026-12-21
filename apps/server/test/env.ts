import path from 'node:path';
import os from 'node:os';
/** 测试环境配置：和开发环境完全隔离（独立数据库、Redis 库、端口、云电脑前缀） */
export const T = {
  apiPort: Number(process.env.TEST_API_PORT ?? 4100),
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
  // 自动重试：测试里不等 30 秒
  AUTO_RETRY_DELAY_MS: '300',
  DATABASE_URL: `postgres://openbot:openbot@localhost:5433/${T.db}`,
  REDIS_URL: 'redis://localhost:6380/1',
  SECRET_KEY: 'test-secret-key-0123456789abcdef',
  // 从本机浏览器导入登录状态：用假的浏览器目录和钥匙串密码
  OPENBOT_TEST_BROWSER_DIR: path.join(os.tmpdir(), 'openbot-test-browsers'),
  OPENBOT_TEST_KEYCHAIN: 'test-keychain-pass',
  // GitHub 触发：用测试里的假 GitHub 接口
  GITHUB_API_BASE: 'http://127.0.0.1:11994',
  // Slack：假的 Web API + Socket Mode，worker 每 0.5 秒同步一次连接
  SLACK_API_BASE: 'http://127.0.0.1:11993/api',
  SLACK_SYNC_MS: '500',
  // iMessage：假的「信息」数据库和发信记录
  OPENBOT_TEST_CHATDB: path.join(os.tmpdir(), 'openbot-test-chat.db'),
  OPENBOT_TEST_IMESSAGE_OUT: path.join(os.tmpdir(), 'openbot-test-imessage-out.jsonl'),
  IMESSAGE_POLL_MS: '300',
  // 委派的「等多少分钟」：测试里一分钟算 400 毫秒
  DELEGATION_MINUTE_MS: '400',
  // Webhook 排队重试：测试里 1 秒试一次、最多 8 次
  WEBHOOK_RETRY_MS: '1000',
  WEBHOOK_RETRY_ATTEMPTS: '8',
  ADMIN_TOKEN: 'test-admin-token',
  API_PORT: String(T.apiPort),
  API_HOST: '127.0.0.1',
  WEB_ORIGIN: 'http://localhost:3100',
  WEB_URL: 'http://localhost:3100',
  SANDBOX_DRIVER: 'docker',
  // 设成一个不存在的镜像 = 没有云电脑（test/89-no-cloud.test.ts 用）
  SANDBOX_IMAGE: process.env.TEST_SANDBOX_IMAGE ?? 'niumabot-sandbox:latest',
  SANDBOX_PREFIX: T.sandboxPrefix,
  RUN_MIGRATIONS: '1',
  WORKER_CONCURRENCY: '16',
  TELEGRAM_API_BASE: `http://127.0.0.1:${T.telegramPort}`,
  FEISHU_API_BASE: `http://127.0.0.1:${T.feishuPort}`,
});
