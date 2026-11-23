import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
/** 仓库根目录 */
export const repoRoot = path.resolve(here, '../../../..');
/** 数据目录：默认仓库根目录下的 data；桌面端打包版通过 DATA_DIR 指向用户目录（应用包本身只读、升级会被覆盖） */
export const dataDir = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(repoRoot, 'data');
export const uploadsDir = path.join(dataDir, 'uploads');
export const defaultAgentCwd = (botId: string) => path.join(dataDir, 'agents', botId);
