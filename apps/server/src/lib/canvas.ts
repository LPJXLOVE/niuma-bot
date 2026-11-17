import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { transform } from 'sucrase';

/** Canvas：Bot 写 React 源码，服务端校验后包成一个自包含的 HTML 外壳；真正的编译和渲染在沙箱 iframe 里的运行时完成 */
const assets = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'assets');
let cached: { code: string; hash: string } | null = null;
export function canvasRuntime() {
  if (!cached) cached = { code: readFileSync(path.join(assets, 'canvas-runtime.js'), 'utf8'), hash: readFileSync(path.join(assets, 'canvas-runtime.hash'), 'utf8').trim() };
  return cached;
}
export const canvasRuntimePath = () => `/api/share/runtime/canvas-${canvasRuntime().hash}.js`;

export const MAX_CANVAS_SOURCE = 1024 * 1024;
const ALLOWED_IMPORTS = new Set(['react', 'react/jsx-runtime', '@openbot/canvas']);

/** 发布前检查：语法错误、不支持的导入、没有默认导出的组件。返回给 Bot 的错误信息要能直接照着改 */
export function validateCanvas(source: string): string | null {
  if (Buffer.byteLength(source) > MAX_CANVAS_SOURCE) return 'Canvas 源码太大（上限 1MB），请精简';
  for (const m of source.matchAll(/(?:^|\n)\s*import\s+(?:[^'"\n]*?from\s+)?['"]([^'"]+)['"]/g)) {
    if (!ALLOWED_IMPORTS.has(m[1])) return `不支持导入「${m[1]}」。只能导入 react 和 @openbot/canvas；图表和表格用 @openbot/canvas 里的组件，其他可视化请自己用 React + SVG 写。`;
  }
  try {
    transform(source, { transforms: ['typescript', 'jsx', 'imports'], jsxRuntime: 'automatic', production: true, filePath: 'canvas.tsx' });
  } catch (e) {
    return `语法错误：${(e as Error).message}`;
  }
  if (!/export\s+default\b|export\s*\{[^}]*\bas\s+default\b/.test(source)) return '需要 export default 一个 React 组件，例如：export default function App() { return <Page title="标题">…</Page> }';
  return null;
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
export function renderCanvasHtml(source: string, title: string) {
  const json = JSON.stringify(source).replace(/</g, '\\u003c').replace(new RegExp('\\u2028', 'g'), '\\u2028').replace(new RegExp('\\u2029', 'g'), '\\u2029');
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title></head><body><div id="root"></div><script id="oc-source" type="application/json">${json}</script><script src="${canvasRuntimePath()}"></script></body></html>`;
}

/** 按「旧文本 → 新文本」修改源码；每处旧文本必须恰好出现一次（除非 replaceAll） */
export function applyEdits(source: string, edits: { old: string; new: string; replaceAll?: boolean }[]): { source: string } | { error: string } {
  let out = source;
  for (const [i, e] of edits.entries()) {
    if (!e.old) return { error: `第 ${i + 1} 处修改：旧文本不能为空` };
    const count = out.split(e.old).length - 1;
    if (!count) return { error: `第 ${i + 1} 处修改：源码里找不到这段旧文本（空格和换行要完全一致）。先用 canvas_read 看最新源码` };
    if (count > 1 && !e.replaceAll) return { error: `第 ${i + 1} 处修改：这段旧文本出现了 ${count} 次，请多带一点上下文让它唯一，或设置 replaceAll` };
    out = e.replaceAll ? out.split(e.old).join(e.new) : out.replace(e.old, () => e.new);
  }
  return { source: out };
}
