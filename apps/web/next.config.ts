import type { NextConfig } from 'next';
import path from 'node:path';

const nextConfig: NextConfig = {
  // 读取仓库根目录的 .env 里的 NEXT_PUBLIC_API_URL
  // 开发：API 在 :4000；生产：和网页同域（由 Caddy 转发 /api）
  env: { NEXT_PUBLIC_API_URL: process.env.NEXT_PUBLIC_API_URL ?? (process.env.NODE_ENV === 'production' ? '' : 'http://localhost:4000') },
  output: 'standalone',
  devIndicators: false,
  turbopack: { root: path.resolve(__dirname, '../..') },
};
export default nextConfig;
