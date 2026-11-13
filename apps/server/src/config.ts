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
  sandboxImage: env('SANDBOX_IMAGE', 'openbot-sandbox:latest'),
  workerConcurrency: Number(env('WORKER_CONCURRENCY', '4')),
  /** 审批卡片超时时间 */
  approvalTimeoutMs: 30 * 60 * 1000,
};
