import { access, readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import type { AgentAuthStatus } from '../../lib/local-agent-auth.js';
import { codebuddyModels, type AgentModels } from '../../lib/agent-models.js';
import { DEEPSEEK_HARNESS_ARGS, DEEPSEEK_HARNESS_COMMAND, deepseekHarnessEnv } from './deepseek-harness.js';
import { MINIMAX_CODE_ARGS, MINIMAX_CODE_COMMAND, MINIMAX_CODE_MODELS, minimaxCodeEnv } from './minimax-code.js';
import { CODEBUDDY_CODE_ARGS, CODEBUDDY_CODE_COMMAND, codebuddyCodeEnv } from './codebuddy-code.js';

export type AcpPresetId = 'deepseek-harness' | 'minimax-code' | 'codebuddy-code';

export interface AcpPresetSpec {
  id: AcpPresetId;
  name: string;
  vendor: string;
  command: string;
  args: readonly string[];
  skillsDir: string;
  probeTmpPrefix: string;
  secretEnvKey?: string;
  loginCommand?: string;
  env: (readOnly: boolean) => Record<string, string>;
  detectAuth: (installed: boolean) => Promise<AgentAuthStatus>;
  listModels: (installed: boolean) => Promise<AgentModels>;
}

async function anyPathExists(paths: string[]): Promise<boolean> {
  for (const p of paths) {
    try {
      await access(p);
      return true;
    } catch {
      // continue
    }
  }
  return false;
}

async function anyDirNonEmpty(dirs: string[]): Promise<boolean> {
  for (const d of dirs) {
    try {
      const entries = await readdir(d);
      if (entries.some((name) => !name.startsWith('.'))) return true;
    } catch {
      // continue
    }
  }
  return false;
}

function makeCliAuthDetector(opts: {
  envKeys: string[];
  configPaths: () => string[];
  nonEmptyDirs?: () => string[];
}) {
  return async (installed: boolean): Promise<AgentAuthStatus> => {
    if (!installed) {
      return { loggedIn: null, account: null, supportsLogin: false };
    }
    const envHit = opts.envKeys.find((k) => Boolean(process.env[k]?.trim()));
    if (envHit) {
      return { loggedIn: true, account: envHit, supportsLogin: false };
    }
    if (await anyPathExists(opts.configPaths())) {
      return { loggedIn: true, account: null, supportsLogin: false };
    }
    if (opts.nonEmptyDirs && await anyDirNonEmpty(opts.nonEmptyDirs())) {
      return { loggedIn: true, account: null, supportsLogin: false };
    }
    return { loggedIn: false, account: null, supportsLogin: false };
  };
}

export const ACP_PRESETS: Record<AcpPresetId, AcpPresetSpec> = {
  'deepseek-harness': {
    id: 'deepseek-harness',
    name: 'DeepSeek Harness',
    vendor: 'DeepSeek',
    command: DEEPSEEK_HARNESS_COMMAND,
    args: DEEPSEEK_HARNESS_ARGS,
    skillsDir: '.dsh',
    probeTmpPrefix: 'openbot-dsh-probe-',
    secretEnvKey: 'DEEPSEEK_API_KEY',
    loginCommand: 'dsh',
    env: (readOnly) => deepseekHarnessEnv(readOnly),
    detectAuth: makeCliAuthDetector({
      envKeys: ['DEEPSEEK_API_KEY'],
      configPaths: () => {
        const base = process.env.DSH_HOME || path.join(homedir(), '.dsh');
        return [
          path.join(base, '.credentials.yaml'),
          path.join(base, 'credentials.yaml'),
          path.join(base, 'auth.json'),
          path.join(base, 'config.json'),
          path.join(base, 'credentials.json'),
        ];
      },
    }),
    listModels: async () => ({ models: [], defaultModel: null }),
  },
  'minimax-code': {
    id: 'minimax-code',
    name: 'MiniMax Code',
    vendor: 'MiniMax',
    command: MINIMAX_CODE_COMMAND,
    args: MINIMAX_CODE_ARGS,
    skillsDir: '.agents',
    probeTmpPrefix: 'openbot-mcode-probe-',
    secretEnvKey: 'MINIMAX_API_KEY',
    loginCommand: 'mcode login',
    env: () => minimaxCodeEnv(),
    detectAuth: makeCliAuthDetector({
      envKeys: ['MINIMAX_API_KEY'],
      configPaths: () => {
        const base = process.env.MCODE_HOME || path.join(homedir(), '.mcode');
        return [path.join(base, 'auth.json'), path.join(base, 'config.json'), path.join(base, 'credentials.json')];
      },
    }),
    listModels: async () => ({
      models: MINIMAX_CODE_MODELS.map((id) => ({ id, name: id, description: '' })),
      defaultModel: MINIMAX_CODE_MODELS[0],
    }),
  },
  'codebuddy-code': {
    id: 'codebuddy-code',
    name: 'CodeBuddy Code',
    vendor: 'Tencent',
    command: CODEBUDDY_CODE_COMMAND,
    args: CODEBUDDY_CODE_ARGS,
    skillsDir: '.codebuddy',
    probeTmpPrefix: 'openbot-codebuddy-probe-',
    secretEnvKey: 'CODEBUDDY_API_KEY',
    loginCommand: 'codebuddy',
    env: () => codebuddyCodeEnv(),
    detectAuth: makeCliAuthDetector({
      envKeys: ['CODEBUDDY_API_KEY'],
      configPaths: () => {
        const base = process.env.CODEBUDDY_HOME || path.join(homedir(), '.codebuddy');
        return [path.join(base, 'auth.json'), path.join(base, 'models.json'), path.join(base, 'settings.json')];
      },
      nonEmptyDirs: () => {
        const base = process.env.CODEBUDDY_HOME || path.join(homedir(), '.codebuddy');
        return [path.join(base, 'local_storage')];
      },
    }),
    listModels: (installed) => (installed ? codebuddyModels() : Promise.resolve({ models: [], defaultModel: null })),
  },
};

export const ACP_PRESET_LIST: readonly AcpPresetSpec[] = Object.values(ACP_PRESETS);

export function getAcpPreset(engine: string): AcpPresetSpec | undefined {
  return (ACP_PRESETS as Record<string, AcpPresetSpec | undefined>)[engine];
}
