import tls from 'node:tls';
import type { Certificate } from 'electron';

/**
 * 节点桥接用 Node 的 `ws` 连服务器，而窗口用 Chromium：
 *  - Chromium 信任系统钥匙串 / 证书库里的根证书（含公司内部 CA）；
 *  - Electron 里 Node 看不到系统证书（`tls.getCACertificates('system')` 恒为空），只认自带的公共根证书。
 * 结果是公司内网服务器「网页能打开、节点桥接连不上」。
 *
 * 做法：记录 Chromium 已经**验证通过**的证书链，让 `ws` 额外信任同一条链。
 * 信任的判断仍然来自系统（Chromium 验证通过才记录），没有放宽任何校验：
 * 只对 Chromium 访问过、且验证通过的主机生效，主机名校验照常进行。
 */
const verified = new Map<string, string[]>();

/** 把证书和它的签发者逐级展开成 PEM 列表 */
export function chainPems(cert: Certificate): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  let cur: Certificate | undefined = cert;
  while (cur && out.length < 8) {
    if (seen.has(cur.data)) break;
    seen.add(cur.data);
    out.push(cur.data);
    cur = cur.issuerCert;
  }
  return out;
}

export function recordVerifiedChain(hostname: string, cert: Certificate): void {
  const pems = chainPems(cert);
  if (pems.length) verified.set(hostname.toLowerCase(), pems);
}

/**
 * 给 `ws` 用的 TLS 选项：自带的公共根证书 + Chromium 验证过的这个主机的证书链。
 *
 * Chromium 给出的链通常不含最终的根证书（只到中间 CA），而 Node 默认要求链条走到一个自签的根，
 * 所以要开 `allowPartialTrustChain`，让链里的中间证书也能当信任锚（Node ≥ 22.9）。
 * 已用私有 CA 的三层链验证：只接受 Chromium 验证过的链，无关 CA / 同名的伪造证书仍被拒绝，主机名校验仍然生效。
 */
export function tlsTrustForHost(hostname: string): { ca: string[]; allowPartialTrustChain: true } | undefined {
  const chain = verified.get(hostname.toLowerCase());
  return chain ? { ca: [...tls.rootCertificates, ...chain], allowPartialTrustChain: true } : undefined;
}
