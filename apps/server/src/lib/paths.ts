import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
/** 仓库根目录 */
export const repoRoot = path.resolve(here, '../../../..');
export const uploadsDir = path.join(repoRoot, 'data', 'uploads');
export const defaultAgentCwd = (botId: string) => path.join(repoRoot, 'data', 'agents', botId);
