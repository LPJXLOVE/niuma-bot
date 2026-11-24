/**
 * 消息给网页显示用：去掉截图的 base64（界面用文件路径显示图片），过长的工具输入输出截断，
 * 用户展开时再按需取完整内容（/api/messages/:id/full）。数据库里的原始消息不变，模型续接时照常使用。
 */
type Msg = { role: string; content: any };

/** 网页上一次最多显示这么多字，更长的截断 */
export const DISPLAY_LIMIT = 3000;
/**
 * 内容是 JSON 的长字符串：解析后只截断里面超长的字段，结构保持完整；结果超过这个长度就退回整段截断，免得几千项的列表把每条消息撑得很重。
 * 为什么不能直接整段截断：网页要从 deliver_files 这类工具的结果里读出文件列表，JSON 被拦腰切断就解析不了，
 * 交付物卡片和视频、图片预览都不显示（带元数据的文件超过 6 个就会超过 3000 字）。
 */
export const STRUCTURED_MAX = 64_000;

const isBase64Image = (p: any) => p && typeof p === 'object' && (p.type === 'file' || p.type === 'image' || p.type === 'image-data' || p.type === 'file-data') && (typeof p.data === 'string' || typeof p.data?.data === 'string' || typeof p.image === 'string');

/**
 * 长字符串的内容是 JSON（对象或数组）时：只截断里面超长的字段，保持结构；字段都不长就原样返回（连格式都不改）。
 * 不是 JSON、解析失败、或处理后仍超过 STRUCTURED_MAX 返回 null，由调用方整段截断。
 */
function truncateJson(v: string, limit: number, flag: { truncated: boolean }): string | null {
  const head = v.trimStart()[0];
  if (head !== '{' && head !== '[') return null;
  let parsed: unknown;
  try { parsed = JSON.parse(v); } catch { return null; }
  if (parsed === null || typeof parsed !== 'object') return null;
  const inner = { truncated: false };
  const cleaned = clean(parsed, limit, inner);
  const compact = JSON.stringify(cleaned);
  // 没有任何字段被截断、也没有去掉 base64：原样返回，保留原来的格式
  const out = !inner.truncated && compact === JSON.stringify(parsed) ? v : JSON.stringify(cleaned, null, /^\s*[[{]\s*\n/.test(v) ? 2 : undefined);
  if (out.length > STRUCTURED_MAX) return null;
  if (inner.truncated) flag.truncated = true;
  return out;
}

/** 去掉 base64；limit 不为空时把长字符串截断。返回是否截断过 */
function clean(v: any, limit: number | null, flag: { truncated: boolean }): any {
  if (typeof v === 'string') {
    if (limit !== null && v.length > limit) {
      const structured = truncateJson(v, limit, flag);
      if (structured !== null) return structured;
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
