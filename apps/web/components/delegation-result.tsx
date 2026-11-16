'use client';
import { mediaUrl } from '@/lib/api';
import { Markdown } from './markdown';
import { BotContext, FileChip } from './media';

/** 委派结果的正文和「产出」文件分开 */
export function splitProduced(text: string) {
  const i = text.lastIndexOf('\n产出：\n');
  if (i < 0) return { body: text.trim(), files: [] as string[] };
  const files = text.slice(i + 5).split('\n').map((l) => l.replace(/^-\s*/, '').trim()).filter((l) => l && !l.startsWith('网页「'));
  return { body: text.slice(0, i).trim(), files };
}

/** 收起时显示的一句话 */
export function resultPreview(text: string) {
  const { body } = splitProduced(text);
  const line = body.replace(/[#>*`|_-]+/g, ' ').split('\n').map((l) => l.trim()).filter(Boolean).at(-1) ?? '';
  return line.length > 60 ? `${line.slice(0, 60)}…` : line;
}

/**
 * 委派结果的内容：按正文格式显示（链接、图片可以打开），文件在交回结果的那个 Bot 的工作目录里。
 */
export function DelegationResult({ botId, text }: { botId?: string; text: string }) {
  const { body, files } = splitProduced(text);
  const inner = (
    <div className="mt-1.5 space-y-2 text-[13px] text-fg">
      {body && <Markdown text={body} />}
      {files.length > 0 && (
        <div>
          <div className="mb-1 text-xs text-muted">产出 {files.length} 个文件</div>
          <div className="flex flex-wrap gap-1.5">
            {files.map((f) => <FileChip key={f} name={f.split('/').pop() ?? f} href={botId ? mediaUrl(botId, f) : undefined} />)}
          </div>
        </div>
      )}
    </div>
  );
  return botId ? <BotContext.Provider value={botId}>{inner}</BotContext.Provider> : inner;
}
