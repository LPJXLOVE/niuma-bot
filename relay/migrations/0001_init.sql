-- Niuma 账号（P1：邮箱验证码登录）
CREATE TABLE accounts (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'active', -- active | banned
  created_ip TEXT,
  created_at INTEGER NOT NULL,
  last_login_at INTEGER
);
CREATE INDEX accounts_created_ip ON accounts(created_ip, created_at);

CREATE TABLE login_codes (
  email TEXT PRIMARY KEY,
  code_hash TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  sent_at INTEGER NOT NULL
);

CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

-- 桌面端登录配对：桌面端拿着 secret 轮询，用户在浏览器里登录后批准
CREATE TABLE pairs (
  id TEXT PRIMARY KEY,
  secret_hash TEXT NOT NULL UNIQUE,
  device_name TEXT NOT NULL,
  platform TEXT NOT NULL,
  status TEXT NOT NULL, -- pending | approved | used
  account_id TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE devices (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  public_key TEXT NOT NULL,
  name TEXT NOT NULL,
  platform TEXT NOT NULL,
  hostname TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER,
  revoked_at INTEGER
);
CREATE INDEX devices_account ON devices(account_id);

-- 子域名属于账号；退出登录后保留 30 天，重新登录可以沿用
CREATE TABLE hostnames (
  name TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  device_id TEXT,
  status TEXT NOT NULL, -- active | detached | suspended
  created_at INTEGER NOT NULL,
  detached_at INTEGER
);
CREATE INDEX hostnames_account ON hostnames(account_id);

-- 通用限流计数：key + 时间窗口
CREATE TABLE rate_limits (
  key TEXT PRIMARY KEY,
  window_start INTEGER NOT NULL,
  count INTEGER NOT NULL
);

-- 设备签名请求的防重放
CREATE TABLE nonces (
  nonce TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL
);
