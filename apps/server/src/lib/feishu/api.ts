/**
 * 飞书开放平台接口（只实现 Niuma Bot 用到的部分）。
 * 用 fetch 直接调用，方便测试时指向模拟服务（FEISHU_API_BASE）。
 */
import { createCipheriv, createDecipheriv, createHash } from 'node:crypto';

export type FeishuDomain = 'feishu' | 'lark';

export const apiBase = (domain: FeishuDomain) =>
  process.env.FEISHU_API_BASE || (domain === 'lark' ? 'https://open.larksuite.com' : 'https://open.feishu.cn');

/** 打开和机器人单聊的链接 */
export const botChatLink = (domain: FeishuDomain, appId: string) =>
  `https://${domain === 'lark' ? 'applink.larksuite.com' : 'applink.feishu.cn'}/client/bot/open?appId=${encodeURIComponent(appId)}`;

export class FeishuError extends Error {
  constructor(public code: number, message: string) {
    super(message);
  }
}

export interface FeishuCreds { appId: string; appSecret: string; domain: FeishuDomain }

const tokens = new Map<string, { token: string; until: number }>();

export async function tenantToken(c: FeishuCreds): Promise<string> {
  const key = `${c.domain}:${c.appId}:${createHash('sha256').update(c.appSecret).digest('hex').slice(0, 12)}`;
  const hit = tokens.get(key);
  if (hit && hit.until > Date.now()) return hit.token;
  const res = await fetch(`${apiBase(c.domain)}/open-apis/auth/v3/tenant_access_token/internal`, {
    method: 'POST',
    headers: { 'content-type': 'application/json; charset=utf-8' },
    body: JSON.stringify({ app_id: c.appId, app_secret: c.appSecret }),
    signal: AbortSignal.timeout(15_000),
  });
  const j: any = await res.json().catch(() => ({}));
  if (j.code !== 0 || !j.tenant_access_token) throw new FeishuError(j.code ?? res.status, j.msg || `获取访问凭证失败（HTTP ${res.status}）`);
  // 提前 5 分钟过期，避免用到快失效的凭证
  tokens.set(key, { token: j.tenant_access_token, until: Date.now() + Math.max(60, (j.expire ?? 7200) - 300) * 1000 });
  return j.tenant_access_token;
}

export async function fs<T = any>(c: FeishuCreds, method: string, path: string, body?: unknown, timeoutMs = 20_000): Promise<T> {
  const token = await tenantToken(c);
  const res = await fetch(`${apiBase(c.domain)}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { 'content-type': 'application/json; charset=utf-8' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const j: any = await res.json().catch(() => ({}));
  if (j.code !== 0) {
    // 凭证失效：清掉缓存，下次重新获取
    if (j.code === 99991663 || j.code === 99991661) tokens.clear();
    throw new FeishuError(j.code ?? res.status, j.msg || `HTTP ${res.status}`);
  }
  return j.data as T;
}

export const botInfo = async (c: FeishuCreds) => {
  const token = await tenantToken(c);
  const res = await fetch(`${apiBase(c.domain)}/open-apis/bot/v3/info`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15_000) });
  const j: any = await res.json().catch(() => ({}));
  if (j.code !== 0) throw new FeishuError(j.code ?? res.status, j.msg || `HTTP ${res.status}`);
  return j.bot as { app_name: string; open_id: string };
};

/** 发消息：to 是 chat_id（oc_ 开头）或 open_id（ou_ 开头） */
export async function sendMessage(c: FeishuCreds, to: string, msgType: string, content: unknown) {
  const type = to.startsWith('ou_') ? 'open_id' : 'chat_id';
  return fs<{ message_id: string }>(c, 'POST', `/open-apis/im/v1/messages?receive_id_type=${type}`, { receive_id: to, msg_type: msgType, content: JSON.stringify(content) });
}

export async function replyMessage(c: FeishuCreds, messageId: string, msgType: string, content: unknown) {
  return fs<{ message_id: string }>(c, 'POST', `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/reply`, { msg_type: msgType, content: JSON.stringify(content) });
}

/** 更新已发出的卡片（审批处理后去掉按钮） */
export async function updateCard(c: FeishuCreds, messageId: string, card: unknown) {
  return fs(c, 'PATCH', `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}`, { content: JSON.stringify(card) });
}

/** 给消息加表情回应（收到消息时表示“在处理了”） */
export const react = (c: FeishuCreds, messageId: string, emoji: string) =>
  fs(c, 'POST', `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/reactions`, { reaction_type: { emoji_type: emoji } });

/** 下载消息里的图片或文件 */
export async function downloadResource(c: FeishuCreds, messageId: string, key: string, type: 'image' | 'file'): Promise<Buffer> {
  const token = await tenantToken(c);
  const res = await fetch(`${apiBase(c.domain)}/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/resources/${encodeURIComponent(key)}?type=${type}`, {
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok || (res.headers.get('content-type') ?? '').includes('application/json')) {
    const j: any = await res.json().catch(() => ({}));
    throw new FeishuError(j.code ?? res.status, j.msg || `下载失败（HTTP ${res.status}）`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > 50 * 1024 * 1024) throw new FeishuError(413, '文件超过 50MB');
  return buf;
}

export async function uploadImage(c: FeishuCreds, name: string, data: Buffer, type: string): Promise<string> {
  const token = await tenantToken(c);
  const form = new FormData();
  form.append('image_type', 'message');
  form.append('image', new Blob([new Uint8Array(data)], { type }), name);
  const res = await fetch(`${apiBase(c.domain)}/open-apis/im/v1/images`, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: form, signal: AbortSignal.timeout(60_000) });
  const j: any = await res.json().catch(() => ({}));
  if (j.code !== 0) throw new FeishuError(j.code ?? res.status, j.msg || `HTTP ${res.status}`);
  return j.data.image_key;
}

// ---------------- 事件回调（HTTP 方式）的加解密和签名 ----------------

/** 设置了 Encrypt Key 时，飞书把事件加密成 { encrypt }：AES-256-CBC，key = sha256(encryptKey)，前 16 字节是 IV */
export function decryptEvent(encryptKey: string, encrypted: string): any {
  const key = createHash('sha256').update(encryptKey).digest();
  const buf = Buffer.from(encrypted, 'base64');
  const decipher = createDecipheriv('aes-256-cbc', key, buf.subarray(0, 16));
  const plain = Buffer.concat([decipher.update(buf.subarray(16)), decipher.final()]).toString('utf8');
  return JSON.parse(plain);
}

/** 测试用：按飞书的方式加密 */
export function encryptEvent(encryptKey: string, payload: unknown, iv = Buffer.alloc(16, 7)): string {
  const key = createHash('sha256').update(encryptKey).digest();
  const cipher = createCipheriv('aes-256-cbc', key, iv);
  return Buffer.concat([iv, cipher.update(JSON.stringify(payload), 'utf8'), cipher.final()]).toString('base64');
}

/** 签名：sha256(timestamp + nonce + encryptKey + body) */
export const signature = (timestamp: string, nonce: string, encryptKey: string, body: string) =>
  createHash('sha256').update(timestamp + nonce + encryptKey + body).digest('hex');

// ---------------- 消息内容 ----------------

/** 从飞书消息里取文字：text 直接取；post（富文本）把各段文字拼起来；去掉 @ 占位符 */
export function messageText(type: string, content: string, mentions: { key: string; name?: string }[] = [], botKeys: string[] = []): string {
  let c: any;
  try {
    c = JSON.parse(content || '{}');
  } catch {
    return '';
  }
  let text = '';
  if (type === 'text') text = c.text ?? '';
  else if (type === 'post') {
    const body = c.content ? c : (c.zh_cn ?? c.en_us ?? Object.values(c)[0] ?? {});
    const lines: string[] = body.title ? [body.title] : [];
    for (const para of body.content ?? []) {
      lines.push(
        (para as any[])
          .map((el) => (el.tag === 'text' ? el.text : el.tag === 'a' ? `${el.text ?? ''}(${el.href})` : el.tag === 'at' ? (botKeys.includes(el.user_id) ? '' : `@${el.user_name ?? ''}`) : el.tag === 'code_block' ? `\n\`\`\`\n${el.text}\n\`\`\`\n` : ''))
          .join(''),
      );
    }
    text = lines.join('\n');
  }
  // @机器人 的占位符去掉；@其他人换成名字
  for (const m of mentions) text = text.split(m.key).join(botKeys.includes(m.key) ? '' : `@${m.name ?? ''}`);
  return text.replace(/[ \t]+/g, ' ').trim();
}

/** 富文本里的图片 */
export function postImages(content: string): string[] {
  try {
    const c = JSON.parse(content || '{}');
    const body = c.content ? c : (c.zh_cn ?? c.en_us ?? Object.values(c)[0] ?? {});
    return (body.content ?? []).flat().filter((el: any) => el?.tag === 'img' && el.image_key).map((el: any) => el.image_key);
  } catch {
    return [];
  }
}

// ---------------- 卡片 ----------------

type Button = { text: string; value: Record<string, string>; type?: 'primary' | 'danger' | 'default' };

export function card(opts: { title?: string; template?: string; markdown: string; buttons?: Button[]; note?: string }) {
  const elements: any[] = [{ tag: 'markdown', content: opts.markdown || ' ' }];
  if (opts.buttons?.length) {
    elements.push({
      tag: 'action',
      actions: opts.buttons.map((b) => ({ tag: 'button', text: { tag: 'plain_text', content: b.text }, type: b.type ?? 'default', value: b.value })),
    });
  }
  if (opts.note) elements.push({ tag: 'note', elements: [{ tag: 'plain_text', content: opts.note }] });
  return {
    config: { wide_screen_mode: true, update_multi: true },
    ...(opts.title ? { header: { title: { tag: 'plain_text', content: opts.title.slice(0, 100) }, template: opts.template ?? 'blue' } } : {}),
    elements,
  };
}

/** 卡片内容有大小限制：长文按段落切开，每段不超过 limit 个字符 */
export function splitMarkdown(text: string, limit = 3500): string[] {
  if (text.length <= limit) return [text];
  const out: string[] = [];
  let cur = '';
  for (const para of text.split(/\n(?=\n)|(?<=\n)\n/)) {
    if ((cur + para).length > limit && cur) {
      out.push(cur);
      cur = '';
    }
    if (para.length > limit) {
      for (let i = 0; i < para.length; i += limit) out.push(para.slice(i, i + limit));
      continue;
    }
    cur += para;
  }
  if (cur.trim()) out.push(cur);
  return out;
}
