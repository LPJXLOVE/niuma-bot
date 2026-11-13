/** Telegram Bot API 的最小封装。基础地址可用 TELEGRAM_API_BASE 覆盖（测试时指向模拟服务） */
export const TG_BASE = process.env.TELEGRAM_API_BASE || 'https://api.telegram.org';

export class TelegramError extends Error {
  constructor(public code: number, message: string) {
    super(message);
  }
}

export async function tg<T = any>(token: string, method: string, body: Record<string, unknown> = {}, timeoutMs = 30_000): Promise<T> {
  const res = await fetch(`${TG_BASE}/bot${token}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const json = (await res.json().catch(() => ({}))) as { ok?: boolean; result?: T; description?: string; error_code?: number };
  if (!json.ok) throw new TelegramError(json.error_code ?? res.status, json.description ?? `Telegram HTTP ${res.status}`);
  return json.result as T;
}

/** 发送图片 / 文件（multipart） */
export async function tgUpload(token: string, method: 'sendPhoto' | 'sendDocument', chatId: string, field: 'photo' | 'document', file: { name: string; data: Buffer; type: string }, caption?: string) {
  const fd = new FormData();
  fd.append('chat_id', chatId);
  if (caption) fd.append('caption', caption.slice(0, 1000));
  fd.append(field, new Blob([new Uint8Array(file.data)], { type: file.type }), file.name);
  const res = await fetch(`${TG_BASE}/bot${token}/${method}`, { method: 'POST', body: fd, signal: AbortSignal.timeout(60_000) });
  const json = (await res.json().catch(() => ({}))) as any;
  if (!json.ok) throw new TelegramError(json.error_code ?? res.status, json.description ?? 'upload failed');
  return json.result;
}

/** 下载用户发来的文件 */
export async function tgDownload(token: string, fileId: string): Promise<{ data: Buffer; path: string }> {
  const f = await tg<{ file_path: string }>(token, 'getFile', { file_id: fileId });
  const res = await fetch(`${TG_BASE}/file/bot${token}/${f.file_path}`, { signal: AbortSignal.timeout(60_000) });
  if (!res.ok) throw new TelegramError(res.status, '下载文件失败');
  return { data: Buffer.from(await res.arrayBuffer()), path: f.file_path };
}

/** Telegram 单条消息最多 4096 字符：按段落切分 */
export function splitMessage(text: string, max = 3900): string[] {
  if (text.length <= max) return [text];
  const parts: string[] = [];
  let rest = text;
  while (rest.length > max) {
    let cut = rest.lastIndexOf('\n', max);
    if (cut < max * 0.5) cut = max;
    parts.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n/, '');
  }
  if (rest) parts.push(rest);
  return parts;
}
