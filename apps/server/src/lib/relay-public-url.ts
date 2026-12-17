/**
 * 外网回调地址（Niuma Relay）：桌面端登录并连上中转后，把分到的地址写进数据目录的 relay/public-url.json
 * （或通过仅本机回环的设置接口写入），关闭或移除设备时删掉。
 * 读的时候按修改时间和大小缓存，文件变了立即生效。
 */
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';

let cache: { file: string; stamp: string; value: string | null } | null = null;

/** 只接受不带路径和参数的 https 地址，否则当没开启 */
export function normalizeRelayPublicUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' || u.username || u.password || u.search || u.hash) return null;
  if (u.pathname !== '/' && u.pathname !== '') return null;
  return `https://${u.host}`;
}

export function readRelayPublicUrl(dataDir: string): string | null {
  const file = path.join(dataDir, 'relay', 'public-url.json');
  let stamp: string;
  try {
    const st = statSync(file);
    stamp = `${st.mtimeMs}:${st.size}`;
  } catch {
    cache = null;
    return null;
  }
  if (cache && cache.file === file && cache.stamp === stamp) return cache.value;
  let value: string | null = null;
  try {
    value = normalizeRelayPublicUrl(JSON.parse(readFileSync(file, 'utf8'))?.url);
  } catch {
    value = null;
  }
  cache = { file, stamp, value };
  return value;
}

/** 写入或清除数据目录里的 relay/public-url.json；传 null 表示清除 */
export function writeRelayPublicUrl(dataDir: string, raw: string | null): string | null {
  const file = path.join(dataDir, 'relay', 'public-url.json');
  if (raw === null) {
    rmSync(file, { force: true });
    if (cache?.file === file) cache = null;
    return null;
  }
  const value = normalizeRelayPublicUrl(raw);
  if (!value) throw Object.assign(new Error('外网回调地址必须是无路径的 https 地址'), { statusCode: 400 });
  const content = JSON.stringify({ url: value });
  let unchanged = false;
  try {
    unchanged = readFileSync(file, 'utf8') === content;
  } catch {
    unchanged = false;
  }
  if (!unchanged) {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  try {
    const st = statSync(file);
    cache = { file, stamp: `${st.mtimeMs}:${st.size}`, value };
  } catch {
    cache = null;
  }
  return value;
}
