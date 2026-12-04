import { mcpEnv } from '../../lib/safe-env.js';

export const MINIMAX_CODE_COMMAND = 'mcode';
export const MINIMAX_CODE_ARGS = ['acp'];
export const MINIMAX_CODE_MODELS = ['MiniMax-M4', 'MiniMax-M3.1-Flash', 'MiniMax-M3'] as const;

export function minimaxCodeEnv() {
  const env = mcpEnv();
  for (const key of ['MCODE_HOME', 'MINIMAX_API_KEY', 'MINIMAX_API_HOST', 'MINIMAX_BASE_URL']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return env;
}
