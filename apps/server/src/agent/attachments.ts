import { copyFile, mkdir, readFile } from 'node:fs/promises';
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

/** 把附件放进本机 Agent 的工作目录，返回绝对路径 */
export async function copyToDir(cwd: string, atts: UploadRefPart[]) {
  const paths: string[] = [];
  for (const a of atts) {
    const dest = path.join(cwd, 'uploads', a.id, a.name);
    await mkdir(path.dirname(dest), { recursive: true });
    await copyFile(hostUploadPath(a), dest);
    paths.push(dest);
  }
  return paths;
}

/**
 * 模型引擎：把消息历史里的附件引用换成真实内容。
 * 图片 → 图片字节（多模态）；其他文件 → 文字说明它在云电脑里的位置。
 */
export async function resolveForModel(messages: ModelMessage[]): Promise<ModelMessage[]> {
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
        const where = sandboxUploadPath(r);
        if (p.type === 'image') {
          const data = await readFile(hostUploadPath(r)).catch(() => null);
          if (data) parts.push({ type: 'image', image: data, mediaType: p.mediaType });
          parts.push({ type: 'text', text: `（图片附件 ${r.name}，也保存在云电脑 ${where}）` });
        } else {
          parts.push({ type: 'text', text: `（附件 ${r.name}，类型 ${p.mediaType || '未知'}，已保存到云电脑 ${where}，可以用工具读取）` });
        }
      }
      return { ...m, content: parts } as ModelMessage;
    }),
  );
}
