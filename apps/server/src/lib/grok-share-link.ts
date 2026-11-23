import { DomUtils, parseDocument } from 'htmlparser2';

const origin = 'https://x.ai';
const shareId = /^[A-Za-z0-9_-]{21}$/;
const maxBytes = 2 * 1024 * 1024;
const error = (message: string, statusCode: number) => Object.assign(new Error(message), { statusCode });

export function parseGrokShareLink(link: string): string | null {
  const url = URL.parse(link);
  if (!url || (url.hostname !== 'x.ai' && url.protocol !== 'grokbot:')) return null;

  const id = url.protocol === 'grokbot:' && url.host === 'app' && url.pathname === '/v1/bot-template'
    ? url.searchParams.get('id')
    : url.origin === origin
      ? /^\/bot\/([^/]+)\/?$/.exec(url.pathname)?.[1]
      : null;
  if (!id || !shareId.test(id) || url.username || url.password) {
    throw error('请粘贴 Grok Bot 的模板分享链接（https://x.ai/bot/…）', 400);
  }
  return id;
}

export async function fetchGrokSharePreview(id: string, request = fetch) {
  if (!shareId.test(id)) throw error('Grok Bot 分享 ID 无效', 400);
  const url = `${origin}/bot/${id}`;
  let html = '';
  try {
    const res = await request(url, {
      headers: { Accept: 'text/html' },
      signal: AbortSignal.timeout(10_000),
      redirect: 'manual',
    });
    if ([401, 403, 404, 410].includes(res.status) || res.status >= 300 && res.status < 400) {
      throw error('无法访问这个 Grok Bot 模板。请检查链接是否已公开发布、是否仍然有效。', 404);
    }
    if (!res.ok || !res.body || !res.headers.get('content-type')?.includes('text/html')) {
      throw error('Grok Bot 暂未返回可用的分享页，请稍后重试。', 502);
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let bytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > maxBytes) {
          await reader.cancel();
          throw error('Grok Bot 分享页太大，无法读取。', 502);
        }
        html += decoder.decode(value, { stream: true });
      }
      html += decoder.decode();
    } finally {
      reader.releaseLock();
    }
  } catch (err) {
    if (err instanceof Error && 'statusCode' in err) throw err;
    throw error('Niuma Bot 无法连接 x.ai，请检查 Niuma Bot 服务端的网络后重试。', 502);
  }

  const dom = parseDocument(html);
  const meta = (property: string) => DomUtils.findOne(
    (tag) => tag.name === 'meta' && tag.attribs.property === property, dom.children,
  )?.attribs.content?.trim();
  const install = DomUtils.findOne(
    (tag) => tag.name === 'a' && tag.attribs.href === `grokbot://app/v1/bot-template?id=${id}`, dom.children,
  );
  const card = DomUtils.findOne((tag) => tag.name === 'article', dom.children);
  const heading = card && DomUtils.findOne((tag) => tag.name === 'h1', card.children);
  const name = heading && (heading.attribs.title || DomUtils.textContent(heading)).trim();
  if (!install || !name || meta('og:url') !== url) {
    throw error('没有读到公开的 Grok Bot 模板。请检查分享权限和链接是否仍然有效。', 404);
  }
  const about = DomUtils.findOne((tag) => tag.name === 'p' && Boolean(tag.attribs.title), card.children);
  const description = about?.attribs.title.trim() || meta('og:description') || '';
  return { source: 'grok-bot-public', name, description };
}
