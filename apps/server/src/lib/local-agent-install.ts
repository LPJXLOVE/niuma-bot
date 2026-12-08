import { execFile, spawn } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import { access, mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { CODEBUDDY_CODE_COMMAND, CODEBUDDY_CODE_INSTALL_CMD, CODEBUDDY_CODE_NPM_PACKAGE } from '../agent/adapters/codebuddy-code.js';
import { resolveCommand, WHICH } from './command.js';
import { newId } from './id.js';
import { expandedProcessEnv } from './safe-env.js';

const run = promisify(execFile);
const ANSI_RE = /\x1B\[[0-?]*[ -/]*[@-~]/g;
const MAX_LOG_LINES = 30;
const INSTALL_TIMEOUT_MS = 180_000;
const JOB_TTL_MS = 15 * 60_000;

export type LocalAgentInstallerSpec =
  | {
      mode: 'npm';
      npmPackage: string;
      cliCommand: string;
      installCommand: string;
      docsUrl: string;
      loginCommand?: string;
    }
  | {
      mode: 'script';
      cliCommand: string;
      posixCommand: string;
      winCommand: string;
      docsUrl: string;
      loginCommand?: string;
    };

export const LOCAL_AGENT_INSTALLERS: Record<string, LocalAgentInstallerSpec> = {
  codex: {
    mode: 'npm',
    npmPackage: '@openai/codex',
    cliCommand: 'codex',
    installCommand: 'npm install -g @openai/codex',
    docsUrl: 'https://github.com/openai/codex',
  },
  'claude-code': {
    mode: 'npm',
    npmPackage: '@anthropic-ai/claude-code',
    cliCommand: 'claude',
    installCommand: 'npm install -g @anthropic-ai/claude-code',
    docsUrl: 'https://docs.anthropic.com/en/docs/claude-code',
  },
  antigravity: {
    mode: 'script',
    cliCommand: 'agy',
    posixCommand: 'curl -fsSL https://antigravity.google/cli/install.sh | bash',
    winCommand: 'irm https://antigravity.google/cli/install.ps1 | iex',
    docsUrl: 'https://antigravity.google/docs/getting-started',
    loginCommand: 'agy',
  },
  'deepseek-harness': {
    mode: 'npm',
    npmPackage: '@deepseek-ai/dsh',
    cliCommand: 'dsh',
    installCommand: 'npm install -g @deepseek-ai/dsh',
    docsUrl: 'https://www.npmjs.com/package/@deepseek-ai/dsh',
    loginCommand: 'dsh',
  },
  'minimax-code': {
    mode: 'npm',
    npmPackage: '@minimax-ai/code',
    cliCommand: 'mcode',
    installCommand: 'npm install -g @minimax-ai/code',
    docsUrl: 'https://www.npmjs.com/package/@minimax-ai/code',
    loginCommand: 'mcode login',
  },
  'codebuddy-code': {
    mode: 'npm',
    npmPackage: CODEBUDDY_CODE_NPM_PACKAGE,
    cliCommand: CODEBUDDY_CODE_COMMAND,
    installCommand: CODEBUDDY_CODE_INSTALL_CMD,
    docsUrl: 'https://copilot.tencent.com/cli',
    loginCommand: 'codebuddy',
  },
};

export interface LocalAgentInstallInfo {
  command: string;
  docsUrl: string;
  canAutoInstall: boolean;
  loginCommand?: string;
}

export function getInstallInfo(id: string): LocalAgentInstallInfo | undefined {
  const spec = LOCAL_AGENT_INSTALLERS[id];
  if (!spec) return undefined;
  const command = spec.mode === 'npm'
    ? spec.installCommand
    : process.platform === 'win32'
      ? spec.winCommand
      : spec.posixCommand;
  return {
    command,
    docsUrl: spec.docsUrl,
    canAutoInstall: true,
    ...(spec.loginCommand ? { loginCommand: spec.loginCommand } : {}),
  };
}

/** 检测本机安装的 Agent CLI（使用统一的扩展 PATH） */
export async function detectLocalCli(command: string): Promise<{ installed: boolean; version: string | null; path: string | null }> {
  const env = expandedProcessEnv();
  try {
    const r = resolveCommand(command, ['--version'], { env });
    const { stdout } = await run(r.command, r.args, { timeout: 10_000, env });
    const { stdout: where } = await run(WHICH, [command], { timeout: 5_000, env }).catch(() => ({ stdout: '' }));
    return { installed: true, version: stdout.trim().split('\n')[0], path: where.trim().split(/\r?\n/)[0] || null };
  } catch {
    return { installed: false, version: null, path: null };
  }
}

export interface InstallJobSnapshot {
  jobId: string;
  agentId: string;
  status: 'running' | 'succeeded' | 'failed';
  logs: string[];
  version: string | null;
  path: string | null;
  error: string | null;
  startedAt: number;
  finishedAt: number | null;
}

const jobs = new Map<string, InstallJobSnapshot>();
const activeByAgent = new Map<string, string>();

function pruneOldJobs() {
  const now = Date.now();
  for (const [id, job] of jobs) {
    if (job.finishedAt && now - job.finishedAt > JOB_TTL_MS) {
      jobs.delete(id);
    }
  }
}

function appendLog(job: InstallJobSnapshot, chunk: string) {
  const cleaned = chunk.replace(ANSI_RE, '').replace(/\r/g, '\n');
  for (const raw of cleaned.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    job.logs.push(line.slice(0, 240));
    if (job.logs.length > MAX_LOG_LINES) job.logs.shift();
  }
}

/**
 * 在非 Windows 环境检查 npm 全局 prefix 是否可写；若不可写则自动回退到 ~/.npm-global，
 * 避免无 sudo 权限时直接撞 EACCES（~/.npm-global/bin 已在 expandedProcessEnv 的 PATH 中）。
 */
async function prepareNpmEnv(env: NodeJS.ProcessEnv, job: InstallJobSnapshot): Promise<NodeJS.ProcessEnv> {
  if (process.platform === 'win32' || env.NPM_CONFIG_PREFIX) return env;
  try {
    const npmCmd = resolveCommand('npm', ['prefix', '-g'], { env });
    const { stdout } = await run(npmCmd.command, npmCmd.args, { timeout: 8_000, env });
    const prefix = stdout.trim();
    if (prefix) {
      await access(prefix, fsConstants.W_OK);
      return env;
    }
  } catch {
    // 全局目录不可写或检测失败，自动回退到用户级目录
  }
  const userPrefix = path.join(homedir(), '.npm-global');
  await mkdir(path.join(userPrefix, 'bin'), { recursive: true }).catch(() => {});
  appendLog(job, `检测到全局 npm 目录不可写，自动改用用户目录：${userPrefix}`);
  return { ...env, NPM_CONFIG_PREFIX: userPrefix };
}

export function getInstallJob(jobId: string): InstallJobSnapshot | null {
  pruneOldJobs();
  const job = jobs.get(jobId);
  return job ? { ...job, logs: [...job.logs] } : null;
}

export function getActiveInstallJobForAgent(agentId: string): InstallJobSnapshot | null {
  const jobId = activeByAgent.get(agentId);
  return jobId ? getInstallJob(jobId) : null;
}

export function startAgentInstall(agentId: string): InstallJobSnapshot {
  pruneOldJobs();
  const spec = LOCAL_AGENT_INSTALLERS[agentId];
  if (!spec) {
    throw Object.assign(new Error('该引擎暂不支持一键安装，请按官方文档手动安装'), { statusCode: 400 });
  }
  const existingId = activeByAgent.get(agentId);
  if (existingId) {
    const existing = jobs.get(existingId);
    if (existing && existing.status === 'running') {
      return { ...existing, logs: [...existing.logs] };
    }
  }

  const job: InstallJobSnapshot = {
    jobId: newId('inst'),
    agentId,
    status: 'running',
    logs: [],
    version: null,
    path: null,
    error: null,
    startedAt: Date.now(),
    finishedAt: null,
  };
  jobs.set(job.jobId, job);
  activeByAgent.set(agentId, job.jobId);

  void executeInstallJob(job, spec);
  return { ...job, logs: [...job.logs] };
}

async function executeInstallJob(job: InstallJobSnapshot, spec: LocalAgentInstallerSpec) {
  try {
    let env = expandedProcessEnv();
    let spawnCmd: string;
    let spawnArgs: string[];

    if (spec.mode === 'npm') {
      env = await prepareNpmEnv(env, job);
      const resolved = resolveCommand('npm', ['install', '-g', spec.npmPackage], { env });
      spawnCmd = resolved.command;
      spawnArgs = resolved.args;
      appendLog(job, `$ npm install -g ${spec.npmPackage}`);
    } else if (process.platform === 'win32') {
      spawnCmd = 'powershell';
      spawnArgs = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', spec.winCommand];
      appendLog(job, `$ ${spec.winCommand}`);
    } else {
      spawnCmd = 'bash';
      spawnArgs = ['-c', spec.posixCommand];
      appendLog(job, `$ ${spec.posixCommand}`);
    }

    const exitCode = await new Promise<number>((resolve, reject) => {
      const child = spawn(spawnCmd, spawnArgs, { env, stdio: ['ignore', 'pipe', 'pipe'] });
      const timer = setTimeout(() => {
        child.kill('SIGTERM');
        reject(new Error('安装超时（超过 3 分钟），请检查网络或代理后重试'));
      }, INSTALL_TIMEOUT_MS);

      child.stdout?.on('data', (buf) => appendLog(job, String(buf)));
      child.stderr?.on('data', (buf) => appendLog(job, String(buf)));
      child.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        resolve(code ?? 1);
      });
    });

    if (exitCode !== 0) {
      job.status = 'failed';
      job.error = job.logs.slice(-3).join(' | ') || `安装进程异常退出（code ${exitCode}）`;
      return;
    }

    const detected = await detectLocalCli(spec.cliCommand);
    if (!detected.installed) {
      job.status = 'failed';
      job.error = `安装命令已执行，但未检测到 ${spec.cliCommand}，请检查安装目录是否在 PATH 中`;
      return;
    }

    job.status = 'succeeded';
    job.version = detected.version;
    job.path = detected.path;
  } catch (e: any) {
    job.status = 'failed';
    job.error = String(e?.message ?? e).slice(0, 400);
  } finally {
    job.finishedAt = Date.now();
    if (activeByAgent.get(job.agentId) === job.jobId) {
      activeByAgent.delete(job.agentId);
    }
  }
}
