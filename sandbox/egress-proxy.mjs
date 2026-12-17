// Bot 命令的出站代理（域名级，不解 TLS）。
//
// 云电脑里的风险不在「命令长什么样」，而在「数据离开容器去了哪」。所以 Bot 的网络出口只有这一个：
// - 容器启动时用 iptables 按 uid 限制：Bot（uid 20000+）除了本机回环，什么都连不上（见 entry.sh）
// - 每条命令带上 HTTP(S)_PROXY 指向这里，代理按这次运行被授权的域名放行；没授权的直接拒绝并记下来，
//   命令结果里告诉 Bot 先调用 request_network_access 请用户确认
// - 浏览器（pwuser）不走这里：它有自己的点击/上传审批
//
// 身份：代理的用户名是这条命令的 key，密码是 HMAC(守护进程令牌, key)。Bot 之间 uid 不同，读不到彼此的环境变量。
import { createHmac, timingSafeEqual } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';

// 内网、回环、链路本地（含云厂商元数据 169.254.169.254）、运营商 NAT、组播等：
// 域名就算被授权，解析到这些地址也不连（防止借一个「授权过的域名」摸进 Docker 网络里的数据库、宿主机服务）
// 198.18.0.0/15 不算：Clash、Surge 这类代理的 fake-ip 模式把所有域名都解析到这一段
const PRIVATE = new net.BlockList();
for (const [a, b] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['224.0.0.0', 3]]) PRIVATE.addSubnet(a, b, 'ipv4');
for (const [a, b] of [['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8], ['64:ff9b::', 96], ['2001:db8::', 32]]) PRIVATE.addSubnet(a, b, 'ipv6');
export function isPrivateAddress(ip) {
  const v4 = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip)?.[1];
  if (v4) return PRIVATE.check(v4, 'ipv4');
  const family = net.isIP(ip);
  return family === 0 ? true : PRIVATE.check(ip, family === 6 ? 'ipv6' : 'ipv4');
}

/** 规则 example.com 匹配它自己和所有子域名；*.example.com 只匹配子域名；* 全部放行 */
export function hostAllowed(host, patterns) {
  const h = String(host).toLowerCase().replace(/\.$/, '');
  for (const raw of patterns) {
    const p = String(raw).toLowerCase();
    if (p === '*') return true;
    if (p.startsWith('*.')) {
      if (h.endsWith(p.slice(1))) return true;
    } else if (h === p || h.endsWith(`.${p}`)) return true;
  }
  return false;
}

/** CONNECT 的目标 / 代理请求的绝对网址 → { host, port } */
export function parseTarget(method, url) {
  if (method === 'CONNECT') {
    const m = /^\[?([^\]]+?)\]?:(\d{1,5})$/.exec(url);
    return m ? { host: m[1], port: Number(m[2]) } : null;
  }
  const gw = /^\/__https\/([^/?#]+)(\/.*)?$/.exec(url);
  if (gw) {
    try {
      const u = new URL(`https://${gw[1]}${gw[2] || '/'}`);
      return { host: u.hostname.replace(/^\[|\]$/g, ''), port: Number(u.port || 443) };
    } catch {
      return null;
    }
  }
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:') return null;
    return { host: u.hostname.replace(/^\[|\]$/g, ''), port: Number(u.port || 80) };
  } catch {
    return null;
  }
}

function parseHttpTarget(url) {
  const gw = /^\/__https\/([^/?#]+)(\/.*)?$/.exec(url);
  if (gw) {
    try {
      const u = new URL(`https://${gw[1]}${gw[2] || '/'}`);
      return { host: u.hostname.replace(/^\[|\]$/g, ''), port: Number(u.port || 443), proto: 'https', path: u.pathname + u.search, hostHeader: u.host };
    } catch {
      return null;
    }
  }
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:') return null;
    return { host: u.hostname.replace(/^\[|\]$/g, ''), port: Number(u.port || 80), proto: 'http', path: u.pathname + u.search, hostHeader: u.host };
  } catch {
    return null;
  }
}

// git、pip 等不会先发凭据：收到带这个头的 407 才会带上 URL 里的用户名密码重试
const AUTH_CHALLENGE = 'Basic realm="openbot-egress"';

/**
 * key：一条命令一个（守护进程生成，形如 <运行 tag>~<序号>）。按命令而不是按运行记授权：
 * 带了凭据的命令（和它留在后台的进程）只能连凭据绑定的域名，同一次运行后面的命令改不了它。
 * blockPrivate：测试里连本机的上游时关掉；lookup：测试里换成假的 DNS。
 */
export function createEgressProxy({ secret, policyTtlMs = 6 * 3600_000, blockPrivate = true, lookup = (h) => dnsLookup(h, { all: true, verbatim: true }) }) {
  /** key → { hosts, at } */
  const policies = new Map();
  /** key → 这段时间被拦下的域名 */
  const blocked = new Map();

  const passFor = (tag) => createHmac('sha256', secret).update(`egress:${tag}`).digest('hex').slice(0, 32);

  function setPolicy(tag, hosts, secretRules = []) {
    policies.set(tag, { hosts: [...new Set(hosts)], secretRules: Array.isArray(secretRules) ? secretRules : [], at: Date.now() });
    // 顺手清掉很久没用的（后台进程可能比命令活得久，所以按时间而不是按命令结束清）
    for (const [k, v] of policies) if (Date.now() - v.at > policyTtlMs) policies.delete(k);
  }

  /** 取走一次命令期间被拦下的域名（命令结果里告诉 Bot） */
  function takeBlocked(tag) {
    const s = blocked.get(tag);
    blocked.delete(tag);
    return s ? [...s] : [];
  }

  /** 给一条命令用的环境变量 */
  function envFor(tag, port, opts = {}) {
    const pass = passFor(tag);
    const url = `http://${encodeURIComponent(tag)}:${pass}@127.0.0.1:${port}`;
    const base = {
      HTTP_PROXY: url, HTTPS_PROXY: url, http_proxy: url, https_proxy: url,
      NO_PROXY: 'localhost,127.0.0.1,::1', no_proxy: 'localhost,127.0.0.1,::1',
      // Node 自带的 fetch 默认不读代理变量
      NODE_USE_ENV_PROXY: '1',
    };
    if (opts?.hasSecretRules) {
      base.OPENBOT_HTTPS_GATEWAY = `http://127.0.0.1:${port}/__https`;
      base.OPENBOT_PROXY_AUTH = `Basic ${Buffer.from(`${encodeURIComponent(tag)}:${pass}`).toString('base64')}`;
    }
    return base;
  }

  function identify(req) {
    const header = String(req.headers['proxy-authorization'] ?? req.headers['x-openbot-proxy-auth'] ?? '');
    const m = /^Basic\s+(.+)$/i.exec(header);
    if (!m) return null;
    const raw = Buffer.from(m[1], 'base64').toString('utf8');
    const i = raw.indexOf(':');
    if (i < 0) return null;
    const tag = decodeURIComponent(raw.slice(0, i));
    const want = Buffer.from(passFor(tag));
    const got = Buffer.from(raw.slice(i + 1));
    return want.length === got.length && timingSafeEqual(want, got) ? tag : null;
  }

  const MAX_REDACT_BYTES = 2 * 1024 * 1024;
  function isTextContentType(ct) {
    if (!ct) return true;
    const base = String(ct).split(';', 1)[0].trim().toLowerCase();
    return (
      base.startsWith('text/') ||
      base === 'application/json' ||
      base.endsWith('+json') ||
      base === 'application/xml' ||
      base.endsWith('+xml') ||
      base === 'application/javascript' ||
      base === 'application/x-www-form-urlencoded'
    );
  }

  function redactText(str, needles) {
    let out = str;
    for (const n of needles) {
      if (n.length >= 6) out = out.split(n).join('***');
    }
    return out;
  }

  /**
   * 零暴露凭据注入：沙箱内只持有不透明占位符（如 NIUMA_SECRET_REF_xxx），
   * 代理在请求发往绑定域名时才把请求头里的占位符替换成真实凭据；若发往未绑定域名则直接拦截。
   */
  function applySecretRules(headers, targetHost, rules) {
    if (!rules?.length) return { ok: true, headers, usedValues: [] };
    const out = { ...headers };
    const usedValues = [];
    const addNeedle = (val) => {
      if (!val || val.length < 6) return;
      if (!usedValues.includes(val)) usedValues.push(val);
      const enc = encodeURIComponent(val);
      if (enc !== val && !usedValues.includes(enc)) usedValues.push(enc);
    };
    for (const [k, v] of Object.entries(out)) {
      if (v === undefined) continue;
      const replaceOne = (str) => {
        let cur = str;
        for (const rule of rules) {
          if (!rule.placeholder || !cur.includes(rule.placeholder)) continue;
          if (!hostAllowed(targetHost, rule.hosts ?? [])) {
            return { blocked: true, reason: `凭据占位符仅允许发往绑定域名，已拦截发往 ${targetHost} 的请求` };
          }
          cur = cur.split(rule.placeholder).join(rule.value);
          addNeedle(rule.value);
        }
        return { blocked: false, value: cur };
      };
      if (Array.isArray(v)) {
        const nextArr = [];
        for (const item of v) {
          const r = replaceOne(String(item));
          if (r.blocked) return { ok: false, reason: r.reason };
          nextArr.push(r.value);
        }
        out[k] = nextArr;
      } else {
        const r = replaceOne(String(v));
        if (r.blocked) return { ok: false, reason: r.reason };
        out[k] = r.value;
      }
    }
    return { ok: true, headers: out, usedValues };
  }

  /** 这次请求能不能出去：返回 { ok, tag, reason } */
  function check(req, target) {
    const tag = identify(req);
    if (!tag) return { ok: false, tag: null, reason: '没有有效的代理凭据' };
    const p = policies.get(tag);
    if (!p) return { ok: false, tag, reason: '这次运行没有网络授权' };
    p.at = Date.now();
    if (!hostAllowed(target.host, p.hosts)) {
      if (!blocked.has(tag)) blocked.set(tag, new Set());
      blocked.get(tag).add(target.host.toLowerCase());
      return { ok: false, tag, reason: `${target.host} 未获授权` };
    }
    return { ok: true, tag };
  }

  const message = (reason, grantable = true) => `Niuma Bot 网络出口拦截：${reason}。${grantable ? '需要访问这个网站时，先调用 request_network_access 请用户确认。' : '这类地址不对云电脑里的命令开放。'}\n`;

  /** 解析出要连的地址；解析到内网就拒绝。返回 { ip } 或 { error } —— 之后直接连这个 ip，不再解析第二次 */
  async function resolve(host) {
    if (net.isIP(host)) return blockPrivate && isPrivateAddress(host) ? { error: `${host} 是内网地址` } : { ip: host };
    let addrs;
    try {
      addrs = await lookup(host);
    } catch (e) {
      return { error: `解析不了 ${host}（${e?.code ?? e?.message ?? e}）`, dns: true };
    }
    if (!addrs?.length) return { error: `解析不了 ${host}`, dns: true };
    const bad = blockPrivate ? addrs.find((a) => isPrivateAddress(a.address)) : null;
    if (bad) return { error: `${host} 解析到内网地址 ${bad.address}` };
    // 优先 IPv4：很多容器没有 IPv6 路由
    return { ip: (addrs.find((a) => a.family === 4) ?? addrs[0]).address };
  }

  const server = http.createServer(async (req, res) => {
    req.on('error', () => res.destroy());
    res.on('error', () => {});
    const target = parseHttpTarget(req.url);
    if (!target) {
      res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
      return res.end('只支持代理请求（CONNECT 或 http:// 绝对网址）\n');
    }
    const c = check(req, target);
    if (!c.ok) {
      res.writeHead(c.tag ? 403 : 407, { 'content-type': 'text/plain; charset=utf-8', 'x-openbot-egress': 'blocked', ...(c.tag ? {} : { 'proxy-authenticate': AUTH_CHALLENGE }) });
      return res.end(message(c.reason));
    }
    const r0 = await resolve(target.host);
    if (r0.error) {
      res.writeHead(r0.dns ? 502 : 403, { 'content-type': 'text/plain; charset=utf-8', 'x-openbot-egress': 'blocked' });
      return res.end(r0.dns ? `${r0.error}\n` : message(r0.error, false));
    }
    const headers = { ...req.headers };
    delete headers['proxy-authorization'];
    delete headers['x-openbot-proxy-auth'];
    delete headers['proxy-connection'];
    const policy = policies.get(c.tag);
    const injected = applySecretRules(headers, target.host, policy?.secretRules);
    if (!injected.ok) {
      res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8', 'x-openbot-egress': 'blocked' });
      return res.end(message(injected.reason, false));
    }
    // 连解析好的地址；Host 按目标域名（/__https/ 网关走上游 TLS，普通代理走 HTTP）
    const reqFn = target.proto === 'https' ? https.request : http.request;
    const upHeaders = { ...injected.headers, host: target.hostHeader };
    if (injected.usedValues.length) {
      for (const hk of Object.keys(upHeaders)) {
        if (hk.toLowerCase() === 'accept-encoding') delete upHeaders[hk];
      }
      upHeaders['accept-encoding'] = 'identity';
    }
    const up = reqFn(
      {
        host: r0.ip,
        port: target.port,
        method: req.method,
        path: target.path,
        headers: upHeaders,
        ...(target.proto === 'https' ? { servername: target.host } : {}),
      },
      (r) => {
        if (!injected.usedValues.length) {
          res.writeHead(r.statusCode ?? 502, r.headers);
          r.pipe(res);
          return;
        }
        // 注入过真实凭据的响应：响应头一律脱敏；仅对 ≤2MB 的文本类响应体做脱敏，二进制/大文件直接流式透传防损坏与 OOM
        const textResponse = isTextContentType(r.headers['content-type']);
        const cleanHeaders = {};
        for (const [hk, hv] of Object.entries(r.headers)) {
          const lower = hk.toLowerCase();
          if (hv === undefined) continue;
          if (textResponse && (lower === 'content-length' || lower === 'transfer-encoding')) continue;
          cleanHeaders[hk] = Array.isArray(hv)
            ? hv.map((item) => redactText(String(item), injected.usedValues))
            : redactText(String(hv), injected.usedValues);
        }
        if (!textResponse) {
          res.writeHead(r.statusCode ?? 502, cleanHeaders);
          r.pipe(res);
          return;
        }
        const chunks = [];
        let bufferedBytes = 0;
        let streaming = false;
        r.on('data', (d) => {
          if (streaming) {
            res.write(d);
            return;
          }
          chunks.push(d);
          bufferedBytes += d.length;
          if (bufferedBytes > MAX_REDACT_BYTES) {
            streaming = true;
            res.writeHead(r.statusCode ?? 502, cleanHeaders);
            const prefix = Buffer.from(redactText(Buffer.concat(chunks).toString('utf8'), injected.usedValues), 'utf8');
            chunks.length = 0;
            res.write(prefix);
          }
        });
        r.on('end', () => {
          if (streaming) {
            res.end();
            return;
          }
          const scrubbed = Buffer.from(redactText(Buffer.concat(chunks).toString('utf8'), injected.usedValues), 'utf8');
          cleanHeaders['content-length'] = String(scrubbed.length);
          res.writeHead(r.statusCode ?? 502, cleanHeaders);
          res.end(scrubbed);
        });
      },
    );
    // 客户端没等响应就走了：上游连接也断掉（req 的 close 在请求体读完就会触发，不能用它）
    res.on('close', () => { if (!res.writableFinished) up.destroy(); });
    up.on('error', (e) => {
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
      res.end(`上游连接失败：${e.message}\n`);
    });
    req.pipe(up);
  });

  // 客户端（Bot 的命令）随时可能断开：任何一个连接出错都不能让守护进程崩掉
  server.on('clientError', (_e, socket) => socket.destroy());
  server.on('connect', async (req, socket, head) => {
    socket.on('error', () => socket.destroy());
    const target = parseTarget('CONNECT', req.url);
    const fail = (code, text) => {
      socket.end(`HTTP/1.1 ${code} ${({ 407: 'Proxy Authentication Required', 403: 'Forbidden', 502: 'Bad Gateway' })[code] ?? 'Bad Request'}\r\ncontent-type: text/plain; charset=utf-8\r\nx-openbot-egress: blocked\r\n${code === 407 ? `proxy-authenticate: ${AUTH_CHALLENGE}\r\n` : ''}connection: close\r\n\r\n${text}`);
    };
    if (!target) return fail(400, '目标格式不对\n');
    const c = check(req, target);
    if (!c.ok) return fail(c.tag ? 403 : 407, message(c.reason));
    const r0 = await resolve(target.host);
    if (r0.error) return fail(r0.dns ? 502 : 403, r0.dns ? `${r0.error}\n` : message(r0.error, false));
    if (socket.destroyed) return;
    const up = net.connect(target.port, r0.ip, () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head?.length) up.write(head);
      up.pipe(socket);
      socket.pipe(up);
    });
    up.on('error', () => socket.destroy());
    socket.on('close', () => up.destroy());
  });

  return { server, setPolicy, takeBlocked, envFor, hostAllowed, policyOf: (key) => policies.get(key)?.hosts };
}
