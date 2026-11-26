import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
/** 仓库根目录 */
export const repoRoot = path.resolve(here, '../../../..');
/** 数据目录：默认仓库根目录下的 data；桌面端打包版通过 DATA_DIR 指向用户目录（应用包本身只读、升级会被覆盖） */
export const dataDir = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(repoRoot, 'data');
export const uploadsDir = path.join(dataDir, 'uploads');
export const defaultAgentCwd = (botId: string) => path.join(dataDir, 'agents', botId);

/**
 * 若本机 Bot 使用的是默认暂存工作目录且位于平台仓库根目录内部，返回 GIT_CEILING_DIRECTORIES，
 * 阻止 Codex / Claude Code / Git 等工具向上遍历发现宿主仓库 `.git` 并越界读取平台源码。
 */
export function isolatedAgentGitCeiling(cwd: string, isDefaultScratch: boolean): string | undefined {
  if (!isDefaultScratch) return undefined;
  const resolved = path.resolve(cwd);
  if (resolved !== repoRoot && resolved.startsWith(repoRoot + path.sep)) {
    return path.dirname(resolved);
  }
  return undefined;
}
