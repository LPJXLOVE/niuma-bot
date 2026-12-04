import type { NextConfig } from 'next';
import path from 'node:path';

const nextConfig: NextConfig = {
  // 读取仓库根目录的 .env 里的 NEXT_PUBLIC_API_URL
  // 默认与网页同域：生产由 Caddy 转发 /api，开发由下方 rewrites 转发到 :4000（局域网其他设备可直接访问 :3000）
  env: { NEXT_PUBLIC_API_URL: process.env.NEXT_PUBLIC_API_URL ?? '' },
  async rewrites() {
    if (process.env.NODE_ENV === 'production' || process.env.NEXT_PUBLIC_API_URL) return [];
    return [{ source: '/api/:path*', destination: 'http://127.0.0.1:4000/api/:path*' }];
  },
  output: 'standalone',
  devIndicators: false,
  turbopack: { root: path.resolve(__dirname, '../..') },
};
export default nextConfig;
