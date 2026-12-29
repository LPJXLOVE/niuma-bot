import { parseWorkerRole, type WorkerRole } from './lib/channel-leader.js';

function env(name: string, fallback?: string): string {
  const v = process.env[name] ?? fallback;
  if (v === undefined) throw new Error(`Missing env var ${name}`);
  return v;
}

export const config = {
  databaseUrl: env('DATABASE_URL', 'postgres://openbot:openbot@localhost:5433/openbot'),
  redisUrl: env('REDIS_URL', 'redis://localhost:6380'),
  secretKey: env('SECRET_KEY'),
  adminToken: process.env.ADMIN_TOKEN || '',
  apiPort: Number(env('API_PORT', '4000')),
  apiHost: env('API_HOST', '127.0.0.1'),
  webOrigin: env('WEB_ORIGIN', 'http://localhost:3000'),
  sandboxDriver: env('SANDBOX_DRIVER', 'docker') as 'docker' | 'local',
  sandboxImage: env('SANDBOX_IMAGE', 'niumabot-sandbox:latest'),
  /** 同时“真正在跑”的任务数；等待审批的任务不占名额 */
  workerConcurrency: Number(env('WORKER_CONCURRENCY', '4')),
  /** Worker 职责：all（默认，任务队列 + IM 通道选主）/ jobs（仅跑任务队列，适合横向扩容）/ channels（仅跑 IM 通道网关） */
  workerRole: parseWorkerRole(process.env.WORKER_ROLE) as WorkerRole,
  /** 发给模型的上下文预算（估算 token），超过后压缩较早的对话 */
  contextTokenBudget: Number(env('CONTEXT_TOKEN_BUDGET', '60000')),
  /** 可选：任务通知推送到 Telegram */
  telegramBotToken: process.env.TELEGRAM_BOT_TOKEN || '',
  telegramChatId: process.env.TELEGRAM_CHAT_ID || '',
  /** 可选：任务通知 POST 到这个地址（JSON） */
  notifyWebhookUrl: process.env.NOTIFY_WEBHOOK_URL || '',
  /** 通知里的链接前缀 */
  webUrl: process.env.WEB_URL || env('WEB_ORIGIN', 'http://localhost:3000'),
  /** Cookie 只走 HTTPS；生产环境（Caddy 后面）设为 1 */
  cookieSecure: process.env.COOKIE_SECURE === '1',
  /** 云电脑容器加入的 Docker 网络（Worker 自己也在容器里运行时设置，例如 openbot_default） */
  sandboxNetwork: process.env.SANDBOX_NETWORK || '',
  /** 云电脑容器名前缀（同一台机器跑多套 Niuma Bot 时区分） */
  sandboxPrefix: process.env.SANDBOX_PREFIX || 'openbot-sandbox',
  /** 云电脑容器内存上限（MB，默认 4096；多身份有头 Chromium + 重页面至少 4 GiB） */
  sandboxMemoryMb: Math.max(1024, Number(process.env.SANDBOX_MEMORY_MB || '4096') || 4096),
  /** 云电脑容器 CPU 核数上限（默认 2，多 Bot 并发重页面可按需调大） */
  sandboxCpus: Math.max(1, Number(process.env.SANDBOX_CPUS || '2') || 2),
  /** 云电脑容器 /dev/shm 共享内存大小（MB，默认 512；多 Bot 并发重页面可调大以防 Chromium 崩溃） */
  sandboxShmMb: Math.max(256, Number(process.env.SANDBOX_SHM_MB || '512') || 512),
  /** 云电脑容器进程+线程上限（cgroup pids.max，默认 2048；Chromium 单渲染进程即占 ~20 线程） */
  sandboxPidsLimit: Math.max(512, Number(process.env.SANDBOX_PIDS_LIMIT || '2048') || 2048),
  /** 启动时执行数据库迁移（生产环境） */
  runMigrations: process.env.RUN_MIGRATIONS === '1',
  /** 由桌面应用托管启动（错误提示里给出桌面端的操作路径） */
  desktop: process.env.OPENBOT_DESKTOP === '1',
  /** 审批卡片超时时间 */
  approvalTimeoutMs: 30 * 60 * 1000,
  /** 用户表单（异步提问）超时时间：默认 60 分钟，可通过 FORM_TIMEOUT_MS 调整 */
  formTimeoutMs: Number(process.env.FORM_TIMEOUT_MS || String(60 * 60 * 1000)),
};
