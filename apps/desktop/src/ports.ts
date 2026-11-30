import bundled from './bundled-ports.json';

export interface AppPorts {
  web: number;
  api: number;
}

/** 源码仓库开发（npm run dev）用的端口 */
export const DEV_PORTS: AppPorts = { web: 3000, api: 4000 };
/**
 * 安装包自带服务用的端口：故意避开 3000 / 4000，不和用户自己在跑的开发服务（Next.js、各种 API）抢端口。
 * 数值放在 bundled-ports.json，scripts/bundle.mjs 构建网页时也读它（API 地址要在构建时写进网页）。
 */
export const BUNDLED_PORTS: AppPorts = { web: bundled.web, api: bundled.api };

/** 本机网页地址对应的 API 地址：网页和 API 是两个端口（服务器部署版同域，不需要这一步）；不是本机已知端口时返回 null */
export function localApiFor(webUrl: string): string | null {
  try {
    const u = new URL(webUrl);
    if (u.hostname !== 'localhost' && u.hostname !== '127.0.0.1') return null;
    for (const p of [DEV_PORTS, BUNDLED_PORTS]) {
      if (u.port === String(p.web)) return `${u.protocol}//${u.hostname}:${p.api}`;
    }
  } catch {
    // 地址格式不对
  }
  return null;
}
