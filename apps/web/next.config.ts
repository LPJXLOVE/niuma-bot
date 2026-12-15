import type { NextConfig } from 'next';
import { readFileSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import path from 'node:path';

function readAppVersion(): string {
  if (process.env.NEXT_PUBLIC_APP_VERSION) return process.env.NEXT_PUBLIC_APP_VERSION;
  for (const rel of ['../../package.json', 'package.json']) {
    try {
      const pkg = JSON.parse(readFileSync(path.resolve(__dirname, rel), 'utf8')) as { version?: string };
      if (pkg.version) return pkg.version;
    } catch { /* ignore */ }
  }
  return '0.0.0';
}

// Next.js 校验 HMR 的 Origin；只允许本机实际绑定的私网 IPv4 地址。
const privateIPv4 = /^(?:10\.|172\.(?:1[6-9]|2\d|3[01])\.|192\.168\.)/;
const lanDevOrigins = Object.values(networkInterfaces()).flatMap((addresses) =>
  (addresses ?? [])
    .filter(({ address, family, internal }) => family === 'IPv4' && !internal && privateIPv4.test(address))
    .map(({ address }) => address),
);

const nextConfig: NextConfig = {
  // 读取仓库根目录的 .env 里的 NEXT_PUBLIC_API_URL
  // 默认与网页同域：生产由 Caddy 转发 /api，开发由下方 rewrites 转发到 :4000（局域网其他设备可直接访问 :3000）
  env: {
    NEXT_PUBLIC_API_URL: process.env.NEXT_PUBLIC_API_URL ?? '',
    NEXT_PUBLIC_APP_VERSION: readAppVersion(),
  },
  async rewrites() {
    if (process.env.NODE_ENV === 'production' || process.env.NEXT_PUBLIC_API_URL) return [];
    return [{ source: '/api/:path*', destination: 'http://127.0.0.1:4000/api/:path*' }];
  },
  experimental: {
    // 避免导入 GitHub 多文件技能等较慢接口在开发代理层 30s 被直接截断成 HTTP 500
    proxyTimeout: 120_000,
  },
  output: 'standalone',
  allowedDevOrigins: ['127.0.0.1', ...new Set(lanDevOrigins)],
  devIndicators: false,
  turbopack: { root: path.resolve(__dirname, '../..') },
};
export default nextConfig;
