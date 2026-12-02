/**
 * 企业微信开放平台接口（自建应用模式，零外部依赖）。
 * 支持 WECOM_API_BASE 环境变量，方便私有化企业微信代理或本地测试模拟服务。
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

export const apiBase = () => (process.env.WECOM_API_BASE || 'https://qyapi.weixin.qq.com').replace(/\/+$/, '');

export class WecomError extends Error {
  constructor(public code: number, message: string) {
    super(message);
  }
}

export interface WecomCreds {
  corpId: string;
  agentId: number;
  corpSecret: string;
}

const tokens = new Map<string, { token: string; until: number }>();

export function clearTokenCache() {
  tokens.clear();
}

export async function getAccessToken(c: WecomCreds): Promise<string> {
  const key = `${c.corpId}:${c.agentId}:${createHash('sha256').update(c.corpSecret).digest('hex').slice(0, 12)}`;
  const hit = tokens.get(key);
  if (hit && hit.until > Date.now()) return hit.token;
  const url = `${apiBase()}/cgi-bin/gettoken?corpid=${encodeURIComponent(c.corpId)}&corpsecret=${encodeURIComponent(c.corpSecret)}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
  const j: any = await res.json().catch(() => ({}));
  if (j.errcode !== 0 || !j.access_token) {
    throw new WecomError(j.errcode ?? res.status, j.errmsg || `获取 access_token 失败（HTTP ${res.status}）`);
  }
  tokens.set(key, { token: j.access_token, until: Date.now() + Math.max(60, (j.expires_in ?? 7200) - 300) * 1000 });
  return j.access_token;
}

async function wcFetch<T = any>(c: WecomCreds, method: 'GET' | 'POST', path: string, body?: unknown, timeoutMs = 20_000): Promise<T> {
  const token = await getAccessToken(c);
  const sep = path.includes('?') ? '&' : '?';
  const res = await fetch(`${apiBase()}${path}${sep}access_token=${encodeURIComponent(token)}`, {
    method,
    headers: body !== undefined ? { 'content-type': 'application/json; charset=utf-8' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const j: any = await res.json().catch(() => ({}));
  if (j.errcode !== 0) {
    if ([40001, 40014, 42001].includes(j.errcode)) tokens.clear();
    throw new WecomError(j.errcode ?? res.status, j.errmsg || `HTTP ${res.status}`);
  }
  return j as T;
}

/** 验证凭证并获取自建应用信息 */
export async function getAgentInfo(c: WecomCreds): Promise<{ name: string; agentid: number; square_logo_url?: string }> {
  return wcFetch(c, 'GET', `/cgi-bin/agent/get?agentid=${encodeURIComponent(String(c.agentId))}`);
}

export async function sendText(c: WecomCreds, toUser: string, content: string) {
  return wcFetch<{ msgid?: string; response_code?: string }>(c, 'POST', '/cgi-bin/message/send', {
    touser: toUser,
    msgtype: 'text',
    agentid: c.agentId,
    text: { content },
  });
}

export async function sendMarkdown(c: WecomCreds, toUser: string, content: string) {
  return wcFetch<{ msgid?: string; response_code?: string }>(c, 'POST', '/cgi-bin/message/send', {
    touser: toUser,
    msgtype: 'markdown',
    agentid: c.agentId,
    markdown: { content },
  });
}

export interface WecomCardButton {
  text: string;
  key: string;
  /** 1: 蓝底白字（主按钮）, 2: 灰底黑字, 3: 灰底红字（危险）, 4: 灰底蓝字 */
  style?: 1 | 2 | 3 | 4;
}

/** 发送按钮交互型模板卡片（用于审批确认、切换 Bot） */
export async function sendButtonCard(
  c: WecomCreds,
  toUser: string,
  opts: { taskId: string; title: string; desc?: string; subTitle?: string; buttons: WecomCardButton[] },
) {
  return wcFetch<{ msgid?: string; response_code?: string }>(c, 'POST', '/cgi-bin/message/send', {
    touser: toUser,
    msgtype: 'template_card',
    agentid: c.agentId,
    template_card: {
      card_type: 'button_interaction',
      task_id: opts.taskId,
      main_title: {
        title: opts.title.slice(0, 36),
        ...(opts.desc ? { desc: opts.desc.slice(0, 64) } : {}),
      },
      ...(opts.subTitle ? { sub_title_text: opts.subTitle.slice(0, 160) } : {}),
      button_list: opts.buttons.slice(0, 6).map((b) => ({
        text: b.text.slice(0, 10),
        style: b.style ?? 2,
        key: b.key,
      })),
    },
  });
}

/** 更新已发出的模板卡片按钮状态（审批处理或切换 Bot 后置灰并替换文案） */
export async function updateTemplateCardButton(
  c: WecomCreds,
  opts: { userIds: string[]; responseCode: string; replaceName: string },
) {
  return wcFetch(c, 'POST', '/cgi-bin/message/update_template_card', {
    userids: opts.userIds,
    agentid: c.agentId,
    response_code: opts.responseCode,
    button: { replace_name: opts.replaceName.slice(0, 10) },
  });
}

export async function sendImage(c: WecomCreds, toUser: string, mediaId: string) {
  return wcFetch<{ msgid?: string }>(c, 'POST', '/cgi-bin/message/send', {
    touser: toUser,
    msgtype: 'image',
    agentid: c.agentId,
    image: { media_id: mediaId },
  });
}

/** 下载用户发送的图片或文件 */
export async function downloadMedia(c: WecomCreds, mediaId: string): Promise<{ data: Buffer; fileName?: string; contentType: string }> {
  const token = await getAccessToken(c);
  const res = await fetch(
    `${apiBase()}/cgi-bin/media/get?access_token=${encodeURIComponent(token)}&media_id=${encodeURIComponent(mediaId)}`,
    { signal: AbortSignal.timeout(60_000) },
  );
  const contentType = res.headers.get('content-type') ?? 'application/octet-stream';
  if (!res.ok || contentType.includes('application/json')) {
    const j: any = await res.json().catch(() => ({}));
    throw new WecomError(j.errcode ?? res.status, j.errmsg || `下载媒体失败（HTTP ${res.status}）`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > 50 * 1024 * 1024) throw new WecomError(413, '文件超过 50MB');
  const cd = res.headers.get('content-disposition') ?? '';
  const m = cd.match(/filename\*=UTF-8''([^;\s]+)/i) ?? cd.match(/filename="?([^";\r\n]+)"?/i);
  const fileName = m ? decodeURIComponent(m[1]) : undefined;
  return { data: buf, fileName, contentType };
}

/** 上传临时素材（图片/文件），返回 media_id */
export async function uploadMedia(c: WecomCreds, type: 'image' | 'file', name: string, data: Buffer, mime: string): Promise<string> {
  const token = await getAccessToken(c);
  const form = new FormData();
  form.append('media', new Blob([new Uint8Array(data)], { type: mime }), name);
  const res = await fetch(
    `${apiBase()}/cgi-bin/media/upload?access_token=${encodeURIComponent(token)}&type=${type}`,
    { method: 'POST', body: form, signal: AbortSignal.timeout(60_000) },
  );
  const j: any = await res.json().catch(() => ({}));
  if (j.errcode !== 0 || !j.media_id) {
    throw new WecomError(j.errcode ?? res.status, j.errmsg || `上传素材失败（HTTP ${res.status}）`);
  }
  return j.media_id;
}

// ---------------- 企业微信回调加解密与签名（官方协议） ----------------

/**
 * 校验签名：将 token、timestamp、nonce、encrypt 四个参数按字典序排序后拼接做 SHA-1。
 */
export function msgSignature(token: string, timestamp: string, nonce: string, encrypt: string): string {
  return createHash('sha1').update([token, timestamp, nonce, encrypt].sort().join('')).digest('hex');
}

function aesKeyFromEncoding(encodingAesKey: string): Buffer {
  const trimmed = encodingAesKey.trim();
  if (!/^[A-Za-z0-9+/]{43}$/.test(trimmed)) {
    throw new Error('EncodingAESKey 应为 43 位字符');
  }
  const key = Buffer.from(`${trimmed}=`, 'base64');
  if (key.length !== 32) throw new Error('EncodingAESKey 解码长度无效');
  return key;
}

/**
 * 解密企业微信回调密文（AES-256-CBC + 32 字节 PKCS#7 填充）。
 * 结构：16 字节随机串 + 4 字节网络字节序明文长度 + 明文 + receiveid（corpId）
 */
export function decryptMessage(encodingAesKey: string, encrypted: string, expectedCorpId?: string): { message: string; receiveId: string } {
  const key = aesKeyFromEncoding(encodingAesKey);
  const iv = key.subarray(0, 16);
  const decipher = createDecipheriv('aes-256-cbc', key, iv);
  decipher.setAutoPadding(false);
  const raw = Buffer.concat([decipher.update(Buffer.from(encrypted, 'base64')), decipher.final()]);
  if (raw.length < 32) throw new Error('密文长度无效');
  const pad = raw[raw.length - 1];
  if (pad < 1 || pad > 32 || pad > raw.length) throw new Error('PKCS#7 填充无效');
  const unpadded = raw.subarray(0, raw.length - pad);
  if (unpadded.length < 20) throw new Error('解密载荷长度无效');
  const msgLen = unpadded.readUInt32BE(16);
  if (20 + msgLen > unpadded.length) throw new Error('消息长度字段越界');
  const message = unpadded.subarray(20, 20 + msgLen).toString('utf8');
  const receiveId = unpadded.subarray(20 + msgLen).toString('utf8');
  if (expectedCorpId && receiveId !== expectedCorpId) {
    throw new Error(`CorpID 不匹配（期望 ${expectedCorpId}，收到 ${receiveId}）`);
  }
  return { message, receiveId };
}

/** 加密明文（按企业微信 32 字节 PKCS#7 规范，用于被动回复与测试） */
export function encryptMessage(encodingAesKey: string, corpId: string, plainText: string, rand16 = randomBytes(16)): string {
  const key = aesKeyFromEncoding(encodingAesKey);
  const iv = key.subarray(0, 16);
  const msgBuf = Buffer.from(plainText, 'utf8');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(msgBuf.length, 0);
  const idBuf = Buffer.from(corpId, 'utf8');
  const body = Buffer.concat([rand16.subarray(0, 16), lenBuf, msgBuf, idBuf]);
  const blockSize = 32;
  const padLen = blockSize - (body.length % blockSize);
  const padded = Buffer.concat([body, Buffer.alloc(padLen, padLen)]);
  const cipher = createCipheriv('aes-256-cbc', key, iv);
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(padded), cipher.final()]).toString('base64');
}

// ---------------- XML 解析与 Markdown 分片 ----------------

function unescapeXml(s: string): string {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

/** 解析企业微信简单平铺 XML 为键值对 */
export function parseXml(xml: string): Record<string, string> {
  const out: Record<string, string> = {};
  const inner = xml.replace(/^[\s\S]*?<xml[^>]*>/i, '').replace(/<\/xml>[\s\S]*$/i, '');
  const re = /<([A-Za-z0-9_]+)>(?:<!\[CDATA\[([\s\S]*?)\]\]>|([^<]*))<\/\1>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(inner))) {
    out[m[1]] = m[2] !== undefined ? m[2] : unescapeXml((m[3] ?? '').trim());
  }
  return out;
}

/**
 * 企业微信 markdown 消息上限为 2048 字节（UTF-8）。
 * 按段落切分，确保每片 UTF-8 字节数不超过 maxBytes（默认 1900 留安全余量）。
 */
export function splitMarkdownByBytes(text: string, maxBytes = 1900): string[] {
  const byteLen = (s: string) => Buffer.byteLength(s, 'utf8');
  if (byteLen(text) <= maxBytes) return [text];

  const pushChunked = (out: string[], s: string) => {
    let cur = '';
    for (const ch of s) {
      if (byteLen(cur + ch) > maxBytes) {
        if (cur) out.push(cur);
        cur = ch;
      } else {
        cur += ch;
      }
    }
    if (cur) out.push(cur);
  };

  const out: string[] = [];
  let cur = '';
  for (const para of text.split(/\n\n+/)) {
    const candidate = cur ? `${cur}\n\n${para}` : para;
    if (byteLen(candidate) <= maxBytes) {
      cur = candidate;
      continue;
    }
    if (cur) {
      out.push(cur);
      cur = '';
    }
    if (byteLen(para) <= maxBytes) {
      cur = para;
    } else {
      pushChunked(out, para);
    }
  }
  if (cur.trim()) out.push(cur);
  return out;
}
