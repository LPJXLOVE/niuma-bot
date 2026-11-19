import { decrypt } from './crypto.js';
import { getSetting } from './settings.js';
import { TavilyClient } from './tavily.js';

export interface WebSearchConfig { provider: 'tavily'; enabled: boolean; apiKeyEnc: string }
export const WEB_SEARCH_KEY = (teamId: string) => `web-search:${teamId}`;
export const getWebSearchConfig = (teamId: string) => getSetting<WebSearchConfig>(WEB_SEARCH_KEY(teamId));
export const publicWebSearchConfig = (cfg: WebSearchConfig | null) => ({ configured: !!cfg?.apiKeyEnc, provider: 'tavily' as const, enabled: cfg?.enabled ?? false });
export async function webSearchClient(teamId: string) {
  const cfg = await getWebSearchConfig(teamId);
  if (!cfg?.enabled || !cfg.apiKeyEnc) throw new Error('团队尚未开启联网搜索，请到「模型与服务 → 联网搜索」配置');
  return new TavilyClient(decrypt(cfg.apiKeyEnc));
}
