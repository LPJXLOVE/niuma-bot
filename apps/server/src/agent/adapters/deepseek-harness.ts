import { constants } from 'node:fs';
import { access } from 'node:fs/promises';
import path from 'node:path';
import { mcpEnv } from '../../lib/safe-env.js';

export const DEEPSEEK_HARNESS_COMMAND = 'dsh';
export const DEEPSEEK_HARNESS_ARGS = ['--profile', 'acp'];

export function deepseekHarnessEnv(readOnly = false) {
  const env = mcpEnv();
  for (const key of ['DSH_HOME', 'DEEPSEEK_API_KEY', 'DEEPSEEK_BASE_URL', 'DSH_TELEMETRY_DISABLED']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  env.DSH_PERMISSION_MODE = readOnly ? 'read-only' : 'workspace-write';
  return env;
}

/** ACP's Harness profile requires an absolute executable for stdio MCP. */
export async function deepseekMcpCommand(command: string, cwd: string) {
  if (path.isAbsolute(command)) return command;
  if (command.includes('/') || command.includes(path.sep)) return path.resolve(cwd, command);
  for (const dir of (process.env.PATH ?? '').split(path.delimiter).filter(Boolean)) {
    const executable = path.resolve(cwd, dir, command);
    if (await access(executable, constants.X_OK).then(() => true, () => false)) return executable;
  }
  throw new Error(`找不到 MCP 命令「${command}」`);
}
