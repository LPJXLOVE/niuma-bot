/**
 * 宿主侧零暴露 HTTP 请求客户端（借鉴 Anthropic Managed Agents 凭据外置注入）：
 * 沙箱/模型只需在请求头、URL 查询参数或请求体里写 {{secret:名称}}，
 * 由宿主机在校验凭据绑定域名、出口白名单与单次 DNS 解析（防 DNS Rebinding / SSRF）后
 * 直接连接已解析 IP 并发起请求；所有安全校验全部通过后才记录凭据使用审计；
 * 响应中如意外回显凭据明文或 URL 编码形式也会自动脱敏为 ***。
 */
import { lookup as dnsLookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';

const PRIVATE = new net.BlockList();
for (const [a, b] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.168.0.0', 16], ['224.0.0.0', 3],
] as const) PRIVATE.addSubnet(a, b, 'ipv4');
for (const [a, b] of [['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8], ['64:ff9b::', 96]] as const) {
  PRIVATE.addSubnet(a, b, 'ipv6');
}

function isPrivateIp(ip: string): boolean {
  const v4 = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip)?.[1];
  if (v4) return PRIVATE.check(v4, 'ipv4');
  const family = net.isIP(ip);
  return family === 0 ? true : PRIVATE.check(ip, family === 6 ? 'ipv6' : 'ipv4');
}

function hostMatches(host: string, patterns: readonly string[]): boolean {
  const h = host.toLowerCase().replace(/\.$/, '');
  for (const raw of patterns) {
    const p = raw.toLowerCase().trim();
    if (!p) continue;
    if (p === '*') return true;
    if (p.startsWith('*.')) {
      if (h.endsWith(p.slice(1))) return true;
    } else if (h === p || h.endsWith(`.${p}`)) {
      return true;
    }
  }
  return false;
}

const SECRET_REF_RE = /\{\{secret:([A-Za-z0-9_.-]{1,80})\}\}/g;
const MAX_BODY_BYTES = 128 * 1024;
const MAX_BODY_CHARS = 64 * 1024;

function redact(text: string, needles: string[]): string {
  let out = text;
  for (const n of needles) {
    if (n.length >= 6) out = out.split(n).join('***');
  }
  return out;
}

export interface ResolvedSecretRef {
  id: string;
  value: string;
  domains: string[] | null;
}

export interface SecretHttpInput {
  url: string;
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD';
  headers?: Record<string, string>;
  body?: string;
  timeoutSec?: number;
  allowHosts: readonly string[];
  resolveSecret: (name: string) => Promise<ResolvedSecretRef | null>;
  onSecretUsed?: (name: string, id: string) => Promise<void>;
  blockPrivate?: boolean;
  lookup?: (host: string) => Promise<{ address: string; family: number }[]>;
}

export async function executeSecretHttp(opts: SecretHttpInput) {
  let u: URL;
  try {
    u = new URL(opts.url);
  } catch {
    return { error: `网址格式无效：${opts.url}` };
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    return { error: '仅支持 http:// 或 https:// 网址' };
  }
  const targetHost = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (SECRET_REF_RE.test(targetHost)) {
    SECRET_REF_RE.lastIndex = 0;
    return { error: '不允许在域名（hostname）中使用凭据占位符' };
  }
  SECRET_REF_RE.lastIndex = 0;

  // 1. 校验出口域名白名单
  if (!hostMatches(targetHost, opts.allowHosts)) {
    return {
      error: `域名 ${targetHost} 未在当前网络白名单中，请先调用 request_network_access 请用户确认`,
      networkBlocked: [targetHost],
    };
  }

  // 2. 解析请求头、URL 路径/查询参数与请求体中的 {{secret:NAME}}，并校验凭据绑定域名
  const secretCache = new Map<string, ResolvedSecretRef>();
  const redactNeedles: string[] = [];

  const substitute = async (raw: string, encodeForUrl = false): Promise<{ ok: true; value: string } | { ok: false; error: string; networkBlocked?: string[] }> => {
    let val = raw;
    const names = [...val.matchAll(SECRET_REF_RE)].map((m) => m[1]);
    for (const name of names) {
      let resolved = secretCache.get(name);
      if (!resolved) {
        const fetched = await opts.resolveSecret(name);
        if (!fetched) return { ok: false, error: `保险箱里没有名为 ${name} 的凭据，请先调用 list_secrets` };
        resolved = fetched;
        secretCache.set(name, resolved);
        if (resolved.value.length >= 6) {
          redactNeedles.push(resolved.value);
          const encoded = encodeURIComponent(resolved.value);
          if (encoded !== resolved.value) redactNeedles.push(encoded);
        }
      }
      if (!resolved.domains?.length && opts.allowHosts.some((h) => h.trim() === '*')) {
        return {
          ok: false,
          error: `凭据「${name}」未绑定域名，且当前网络权限为全开放（*），为防止凭据外泄已拦截；可调用 request_secret（传入同名凭据 ${name} 与 domain: "${targetHost}"）请用户一键确认绑定域名，或在保险箱为该凭据绑定允许的域名`,
          networkBlocked: [targetHost],
        };
      }
      if (resolved.domains && !hostMatches(targetHost, resolved.domains)) {
        return {
          ok: false,
          error: `凭据「${name}」仅绑定域名（${resolved.domains.join('、')}），已拦截发往 ${targetHost} 的请求`,
          networkBlocked: [targetHost],
        };
      }
      const replacement = encodeForUrl ? encodeURIComponent(resolved.value) : resolved.value;
      val = val.split(`{{secret:${name}}}`).join(replacement);
    }
    return { ok: true, value: val };
  };

  const injectedHeaders: Record<string, string> = {};
  for (const [k, rawVal] of Object.entries(opts.headers ?? {})) {
    const sub = await substitute(String(rawVal ?? ''), false);
    if (!sub.ok) return { error: sub.error, ...(sub.networkBlocked ? { networkBlocked: sub.networkBlocked } : {}) };
    injectedHeaders[k] = sub.value;
  }

  const rawPathAndQuery = u.pathname + u.search;
  // URL 中的占位符可能已被 URL 编码成 %7B%7Bsecret%3ANAME%7D%7D，还原后统一替换
  const normalizedPathAndQuery = rawPathAndQuery.replace(/%7B%7Bsecret(?:%3A|:)([A-Za-z0-9_.-]{1,80})%7D%7D/gi, '{{secret:$1}}');
  const pathSub = await substitute(normalizedPathAndQuery, true);
  if (!pathSub.ok) return { error: pathSub.error, ...(pathSub.networkBlocked ? { networkBlocked: pathSub.networkBlocked } : {}) };

  const method = opts.method ?? 'GET';
  let injectedBody: string | undefined;
  if (method !== 'GET' && method !== 'HEAD' && opts.body !== undefined) {
    const bodySub = await substitute(opts.body, false);
    if (!bodySub.ok) return { error: bodySub.error, ...(bodySub.networkBlocked ? { networkBlocked: bodySub.networkBlocked } : {}) };
    injectedBody = bodySub.value;
  }

  // 3. 单次 DNS 解析 + SSRF 防护：锁定目标 IP 直连，彻底消除 DNS Rebinding（TOCTOU）
  let connectIp = targetHost;
  if (net.isIP(targetHost)) {
    if (opts.blockPrivate !== false && isPrivateIp(targetHost)) {
      return { error: `禁止访问内网地址：${targetHost}`, networkBlocked: [targetHost] };
    }
  } else {
    const lookup = opts.lookup ?? ((h: string) => dnsLookup(h, { all: true, verbatim: true }));
    let addrs: { address: string; family: number }[];
    try {
      addrs = await lookup(targetHost);
    } catch (e: any) {
      return { error: `无法解析域名 ${targetHost}：${e?.message ?? e}` };
    }
    if (!addrs.length) {
      return { error: `无法解析域名 ${targetHost}` };
    }
    if (opts.blockPrivate !== false && addrs.some((a) => isPrivateIp(a.address))) {
      return { error: `域名 ${targetHost} 解析到内网地址，已拦截`, networkBlocked: [targetHost] };
    }
    connectIp = (addrs.find((a) => a.family === 4) ?? addrs[0]).address;
  }

  // 4. 所有安全校验全部通过后，再写入凭据使用审计
  if (opts.onSecretUsed && secretCache.size > 0) {
    for (const [name, resolved] of secretCache.entries()) {
      await opts.onSecretUsed(name, resolved.id);
    }
  }

  // 5. 绑定已解析 IP 直连（不自动跟随 3xx 重定向，防止凭据被重定向泄露）
  const isHttps = u.protocol === 'https:';
  const port = Number(u.port || (isHttps ? 443 : 80));
  const timeoutMs = Math.min(Math.max(opts.timeoutSec ?? 30, 1), 120) * 1000;
  const reqHeaders: Record<string, string> = {};
  for (const [k, v] of Object.entries(injectedHeaders)) {
    const lower = k.toLowerCase();
    if (lower === 'host' || lower === 'accept-encoding') continue;
    reqHeaders[k] = v;
  }
  reqHeaders.host = u.host;
  // 强制 identity 明文响应，避免 gzip/br 压缩字节导致响应乱码及回显脱敏失效
  reqHeaders['accept-encoding'] = 'identity';
  if (injectedBody !== undefined && !Object.keys(reqHeaders).some((k) => k.toLowerCase() === 'content-length')) {
    reqHeaders['content-length'] = String(Buffer.byteLength(injectedBody, 'utf8'));
  }

  return new Promise((resolve) => {
    const reqFn = isHttps ? https.request : http.request;
    const req = reqFn(
      {
        host: connectIp,
        port,
        method,
        path: pathSub.value,
        headers: reqHeaders,
        ...(isHttps ? { servername: targetHost } : {}),
      },
      (res) => {
        const chunks: Buffer[] = [];
        let received = 0;
        let truncated = false;
        res.on('data', (chunk: Buffer) => {
          if (received < MAX_BODY_BYTES) {
            const remain = MAX_BODY_BYTES - received;
            chunks.push(chunk.length > remain ? chunk.subarray(0, remain) : chunk);
            received += Math.min(chunk.length, remain);
          }
          if (received >= MAX_BODY_BYTES) truncated = true;
        });
        res.on('end', () => {
          const rawBody = Buffer.concat(chunks).toString('utf8');
          const charTruncated = rawBody.length > MAX_BODY_CHARS;
          const body = redact(charTruncated ? rawBody.slice(0, MAX_BODY_CHARS) : rawBody, redactNeedles);
          const respHeaders: Record<string, string> = {};
          for (const [hk, hv] of Object.entries(res.headers)) {
            if (hv === undefined) continue;
            const joined = Array.isArray(hv) ? hv.join(', ') : String(hv);
            respHeaders[hk] = redact(joined, redactNeedles);
          }
          const status = res.statusCode ?? 0;
          resolve({
            status,
            ok: status >= 200 && status < 300,
            headers: respHeaders,
            body,
            ...(truncated || charTruncated ? { truncated: true } : {}),
          });
        });
        res.on('error', (e: any) => {
          resolve({ error: `HTTP 响应读取失败：${redact(e?.message ?? String(e), redactNeedles)}` });
        });
      },
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`请求超时（>${Math.round(timeoutMs / 1000)}s）`));
    });
    req.on('error', (e: any) => {
      resolve({ error: `HTTP 请求失败：${redact(e?.message ?? String(e), redactNeedles)}` });
    });
    if (injectedBody !== undefined) req.write(injectedBody);
    req.end();
  });
}
