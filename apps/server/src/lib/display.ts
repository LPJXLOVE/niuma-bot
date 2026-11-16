/**
 * 消息给网页显示用：去掉截图的 base64（界面用文件路径显示图片），过长的工具输入输出截断，
 * 用户展开时再按需取完整内容（/api/messages/:id/full）。数据库里的原始消息不变，模型续接时照常使用。
 */
type Msg = { role: string; content: any };

/** 网页上一次最多显示这么多字，更长的截断 */
export const DISPLAY_LIMIT = 3000;

const isBase64Image = (p: any) => p && typeof p === 'object' && (p.type === 'file' || p.type === 'image' || p.type === 'image-data' || p.type === 'file-data') && (typeof p.data === 'string' || typeof p.data?.data === 'string' || typeof p.image === 'string');

/** 去掉 base64；limit 不为空时把长字符串截断。返回是否截断过 */
function clean(v: any, limit: number | null, flag: { truncated: boolean }): any {
  if (typeof v === 'string') {
    if (limit !== null && v.length > limit) {
      flag.truncated = true;
      return `${v.slice(0, limit)}\n…（还有 ${v.length - limit} 字，展开查看全部）`;
    }
    return v;
  }
  if (Array.isArray(v)) return v.map((x) => (isBase64Image(x) ? { type: x.type, mediaType: x.mediaType, omitted: true } : clean(x, limit, flag)));
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) {
      if (k === 'base64' && typeof x === 'string') continue;
      out[k] = clean(x, limit, flag);
    }
    return out;
  }
  return v;
}

/** 给网页的版本：工具结果和工具输入里的长内容截断，标出 truncated */
export function forDisplay<T extends Msg>(m: T, limit: number | null = DISPLAY_LIMIT): T {
  if (m.role === 'user') return m;
  const parts = m.content?.content;
  if (!Array.isArray(parts)) return m;
  const content = parts.map((p: any) => {
    if (p?.type !== 'tool-result' && p?.type !== 'tool-call') return p;
    const flag = { truncated: false };
    const cleaned = p.type === 'tool-result' ? { ...p, output: clean(p.output, limit, flag) } : { ...p, input: clean(p.input, limit, flag) };
    return flag.truncated ? { ...cleaned, truncated: true } : cleaned;
  });
  return { ...m, content: { ...m.content, content } };
}
