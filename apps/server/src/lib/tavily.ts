import { z } from 'zod';

export const searchInput = z.object({ query: z.string().trim().min(1).max(1000), maxResults: z.number().int().min(1).max(8).default(5) });
export const fetchInput = z.object({ url: z.string().url().max(4000) });

/** URLs are sent to Tavily; the application never fetches arbitrary destinations itself. */
export function publicWebUrl(value: string): string {
  const url = new URL(value);
  const host = url.hostname.toLowerCase();
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || !host.includes('.') || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal') || /^[\d.]+$/.test(host) || host.includes(':')) {
    throw new Error('请提供公开网站的 HTTP 或 HTTPS 地址');
  }
  return url.href;
}

export class TavilyClient {
  constructor(private key: string, private request: typeof fetch = fetch) {}

  private async call(path: string, body: unknown, signal?: AbortSignal): Promise<any> {
    let response: Response;
    try {
      response = await this.request(`https://api.tavily.com/${path}`, {
        method: 'POST', redirect: 'error',
        headers: { Authorization: `Bearer ${this.key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.any([AbortSignal.timeout(30_000), ...(signal ? [signal] : [])]),
      });
    } catch {
      if (signal?.aborted) throw new Error('联网操作已取消');
      throw new Error('无法连接联网搜索服务，请稍后重试');
    }
    // Never expose upstream response bodies: they can contain credentials or request data.
    if (!response.ok) throw new Error(response.status === 401 || response.status === 403 ? 'Tavily API Key 无效或无访问权限' : response.status === 429 || response.status === 432 ? '联网搜索额度不足或请求过于频繁' : `联网搜索服务暂时不可用（${response.status}）`);
    try { return await response.json(); } catch { throw new Error('联网搜索服务返回了无效数据'); }
  }

  async search(input: z.input<typeof searchInput>, signal?: AbortSignal) {
    const { query, maxResults } = searchInput.parse(input);
    const data = await this.call('search', { query, max_results: maxResults, search_depth: 'basic', include_answer: false, include_raw_content: false, auto_parameters: false }, signal);
    if (!Array.isArray(data.results)) throw new Error('联网搜索服务返回了无效数据');
    return { query, results: data.results.slice(0, maxResults).flatMap((r: any) => {
      try {
        const url = publicWebUrl(r.url);
        return [{ title: String(r.title ?? '').slice(0, 300), url, content: String(r.content ?? '').slice(0, 2500) }];
      } catch { return []; }
    }) };
  }

  async extract(input: z.input<typeof fetchInput>, signal?: AbortSignal) {
    const url = publicWebUrl(fetchInput.parse(input).url);
    const data = await this.call('extract', { urls: [url], extract_depth: 'basic', format: 'markdown' }, signal);
    const result = data.results?.[0];
    if (!result || typeof result.raw_content !== 'string' || !result.raw_content.trim()) throw new Error('无法读取该网页，可尝试搜索其他来源或使用浏览器');
    return { url: publicWebUrl(result.url ?? url), content: result.raw_content.slice(0, 12_000), truncated: result.raw_content.length > 12_000 };
  }
}
