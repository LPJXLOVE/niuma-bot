import type { NextConfig } from 'next';
import { networkInterfaces } from 'node:os';
import path from 'node:path';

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
  env: { NEXT_PUBLIC_API_URL: process.env.NEXT_PUBLIC_API_URL ?? '' },
  async rewrites() {
    if (process.env.NODE_ENV === 'production' || process.env.NEXT_PUBLIC_API_URL) return [];
    return [{ source: '/api/:path*', destination: 'http://127.0.0.1:4000/api/:path*' }];
  },
  output: 'standalone',
  allowedDevOrigins: ['127.0.0.1', ...new Set(lanDevOrigins)],
  devIndicators: false,
  turbopack: { root: path.resolve(__dirname, '../..') },
};
export default nextConfig;
