import { access, copyFile, mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import type { ModelMessage } from 'ai';
import { parseUploadRef } from '../lib/media.js';
import { uploadsDir } from '../lib/paths.js';
import { sandboxCall } from '../sandbox/index.js';

export interface UploadRefPart { id: string; name: string; mediaType: string; isImage: boolean }

/** 找出一条用户消息里的附件引用 */
export function attachmentsOf(content: unknown): UploadRefPart[] {
  if (!Array.isArray(content)) return [];
  const out: UploadRefPart[] = [];
  for (const p of content as any[]) {
    const ref = p.type === 'image' ? p.image : p.type === 'file' ? p.data : null;
    const r = typeof ref === 'string' ? parseUploadRef(ref) : null;
    if (r) out.push({ ...r, mediaType: p.mediaType ?? '', isImage: p.type === 'image' });
  }
  return out;
}

export const hostUploadPath = (a: { id: string; name: string }) => path.join(uploadsDir, a.id, a.name);
export const sandboxUploadPath = (a: { id: string; name: string }) => `/workspace/uploads/${a.id}/${a.name}`;

/** 把附件放进云电脑，Bot 可以用工具读取 */
export async function copyToSandbox(userId: string, atts: UploadRefPart[]) {
  for (const a of atts) {
    const data = await readFile(hostUploadPath(a));
    await sandboxCall(userId, '/fs/write', { path: sandboxUploadPath(a), content: data.toString('base64'), encoding: 'base64' }, 120_000);
  }
}

const isPdf = (mediaType: string, name: string) => mediaType === 'application/pdf' || /\.pdf$/i.test(name);

/** 把附件放进本机 Agent 的工作目录，返回绝对路径。skipExisting：已经放过的不再复制（补放历史附件用） */
export async function copyToDir(cwd: string, atts: UploadRefPart[], opts: { skipExisting?: boolean } = {}) {
  const paths: string[] = [];
  for (const a of atts) {
    const dest = path.join(cwd, 'uploads', a.id, a.name);
    paths.push(dest);
    if (opts.skipExisting && (await access(dest).then(() => true, () => false))) continue;
    await mkdir(path.dirname(dest), { recursive: true });
    await copyFile(hostUploadPath(a), dest).catch((e) => {
      // 历史附件的原文件可能已被清理：补放时跳过，本次新附件照常报错
      if (!opts.skipExisting) throw e;
    });
  }
  return paths;
}

/** 直接交给模型读的 PDF 上限：再大就只告诉位置（服务商普遍限制在 32MB 左右，还要算 token） */
const MAX_NATIVE_PDF = 20 * 1024 * 1024;

/**
 * 模型引擎：把消息历史里的附件引用换成真实内容。
 * 图片 → 图片字节（多模态）；其他文件 → 文字说明它在工作区里的位置。
 * localRoot：没有云电脑时 Bot 的本机工作目录（附件由 copyToDir 放在它的 uploads/ 下）。
 * nativePdf：模型能直接读 PDF 时，没有云电脑（没法用命令解析）就把 PDF 原样交给模型。
 */
export async function resolveForModel(messages: ModelMessage[], opts: { localRoot?: string; nativePdf?: boolean } = {}): Promise<ModelMessage[]> {
  const { localRoot, nativePdf } = opts;
  return Promise.all(
    messages.map(async (m) => {
      if (m.role !== 'user' || !Array.isArray(m.content)) return m;
      const parts: any[] = [];
      for (const p of m.content as any[]) {
        const ref = p.type === 'image' ? p.image : p.type === 'file' ? p.data : null;
        const r = typeof ref === 'string' ? parseUploadRef(ref) : null;
        if (!r) {
          parts.push(p);
          continue;
        }
        const where = localRoot ? path.join(localRoot, 'uploads', r.id, r.name) : sandboxUploadPath(r);
        const place = localRoot ? '工作目录' : '云电脑';
        if (p.type === 'image') {
          const data = await readFile(hostUploadPath(r)).catch(() => null);
          if (data) parts.push({ type: 'image', image: data, mediaType: p.mediaType });
          parts.push({ type: 'text', text: `（图片附件 ${r.name}，也保存在${place} ${where}）` });
        } else if (localRoot && nativePdf && isPdf(p.mediaType, r.name)) {
          const data = await readFile(hostUploadPath(r)).catch(() => null);
          if (data && data.length <= MAX_NATIVE_PDF) {
            parts.push({ type: 'file', data, mediaType: 'application/pdf', filename: r.name });
            parts.push({ type: 'text', text: `（PDF 附件 ${r.name}，内容已直接给你，也保存在${place} ${where}）` });
          } else {
            parts.push({ type: 'text', text: `（PDF 附件 ${r.name}${data ? '，太大没法直接读' : ''}，保存在${place} ${where}）` });
          }
        } else {
          parts.push({ type: 'text', text: `（附件 ${r.name}，类型 ${p.mediaType || '未知'}，已保存到${place} ${where}，${localRoot ? '文本文件可以用 read_file 读取' : '可以用工具读取'}）` });
        }
      }
      return { ...m, content: parts } as ModelMessage;
    }),
  );
}
