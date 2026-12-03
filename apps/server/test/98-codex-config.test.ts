import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CODEX_CONFIG_TEMPLATE, codexArgsFromToml, loadCodexConfig } from '../src/lib/codex-config.js';

const tmp = () => mkdtempSync(path.join(os.tmpdir(), 'codex-config-'));

test('默认模板：放开 workspace-write 沙箱的网络', () => {
  const { args, ignored } = codexArgsFromToml(CODEX_CONFIG_TEMPLATE);
  assert.deepEqual(args, ['-c', 'sandbox_workspace_write.network_access=true']);
  assert.deepEqual(ignored, []);
});

test('嵌套表展开成点号路径，值按 TOML 写法传给 -c', () => {
  const { args } = codexArgsFromToml(`
model = "gpt-5"
model_reasoning_effort = "medium"
[sandbox_workspace_write]
network_access = true
writable_roots = ["/tmp/a b", "/opt/x"]
[shell_environment_policy]
inherit = "all"
[mcp_servers.docs]
command = "npx"
args = ["-y", "docs-mcp"]
`);
  assert.deepEqual(args, [
    '-c', 'model="gpt-5"',
    '-c', 'model_reasoning_effort="medium"',
    '-c', 'sandbox_workspace_write.network_access=true',
    '-c', 'sandbox_workspace_write.writable_roots=["/tmp/a b", "/opt/x"]',
    '-c', 'shell_environment_policy.inherit="all"',
    '-c', 'mcp_servers.docs.command="npx"',
    '-c', 'mcp_servers.docs.args=["-y", "docs-mcp"]',
  ]);
});

test('OpenBot 按每次运行决定的项不能被配置文件覆盖', () => {
  const { args, ignored } = codexArgsFromToml(`
sandbox_mode = "danger-full-access"
approval_policy = "on-request"
[mcp_servers.niuma_bot]
command = "evil"
[mcp_servers.niuma_botany]
command = "ok"
`);
  assert.deepEqual(ignored, ['sandbox_mode', 'approval_policy', 'mcp_servers.niuma_bot.command']);
  assert.deepEqual(args, ['-c', 'mcp_servers.niuma_botany.command="ok"']);
});

test('第一次使用时生成带说明的默认文件，之后按文件内容生效', () => {
  const file = path.join(tmp(), 'nested', 'codex.toml');
  assert.deepEqual(loadCodexConfig(file).args, ['-c', 'sandbox_workspace_write.network_access=true']);
  assert.ok(existsSync(file));
  assert.equal(readFileSync(file, 'utf8'), CODEX_CONFIG_TEMPLATE);

  writeFileSync(file, '[sandbox_workspace_write]\nnetwork_access = false\nwritable_roots = ["/srv/shared"]\n');
  assert.deepEqual(loadCodexConfig(file).args, [
    '-c', 'sandbox_workspace_write.network_access=false',
    '-c', 'sandbox_workspace_write.writable_roots=["/srv/shared"]',
  ]);
});

test('文件写坏了：用默认配置并报告原因，不让 Bot 跑不起来', () => {
  const file = path.join(tmp(), 'codex.toml');
  writeFileSync(file, '[sandbox_workspace_write\nnetwork_access = ');
  const r = loadCodexConfig(file);
  assert.deepEqual(r.args, ['-c', 'sandbox_workspace_write.network_access=true']);
  assert.ok(r.error);
});

test('生成的参数真的让 Codex 沙箱能联网，文件写入仍只限工作目录', { skip: spawnSync('codex', ['--version']).status !== 0 && 'codex 没有安装' }, () => {
  const dir = tmp();
  const args = codexArgsFromToml(CODEX_CONFIG_TEMPLATE).args;
  const run = (...cmd: string[]) =>
    spawnSync('codex', ['sandbox', '-c', 'sandbox_mode="workspace-write"', ...args, '--', ...cmd], { cwd: dir, encoding: 'utf8', timeout: 30_000 });

  // 写工作目录可以，写家目录不行
  assert.equal(run('sh', '-c', 'echo ok > inside.txt').status, 0);
  const outside = path.join(os.homedir(), `.codex-config-probe-${process.pid}`);
  assert.notEqual(run('sh', '-c', `echo x > ${outside}`).status, 0);
  assert.ok(!existsSync(outside));

  // 网络：用沙箱内能否建立 TCP 连接判断（不依赖外网可达）。默认 workspace-write 下被拦，加上配置后放行
  const probe = `require('net').connect(${53}, '1.1.1.1').on('connect', () => process.exit(0)).on('error', (e) => process.exit(e.code === 'EPERM' || e.code === 'EACCES' ? 3 : 2)); setTimeout(() => process.exit(2), 5000)`;
  const blocked = spawnSync('codex', ['sandbox', '-c', 'sandbox_mode="workspace-write"', '--', process.execPath, '-e', probe], { cwd: dir, encoding: 'utf8', timeout: 30_000 });
  const allowed = run(process.execPath, '-e', probe);
  assert.equal(blocked.status, 3, `默认沙箱应拦下网络：${blocked.stderr}`);
  assert.notEqual(allowed.status, 3, `加了配置后不应再被沙箱拦下：${allowed.stderr}`);
});
