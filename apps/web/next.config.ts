import type { NextConfig } from 'next';
import path from 'node:path';

const nextConfig: NextConfig = {
  // 读取仓库根目录的 .env 里的 NEXT_PUBLIC_API_URL
  env: { NEXT_PUBLIC_API_URL: process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000' },
  devIndicators: false,
  turbopack: { root: path.resolve(__dirname, '../..') },
};
export default nextConfig;
