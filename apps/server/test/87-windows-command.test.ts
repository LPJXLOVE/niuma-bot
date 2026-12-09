// Windows 上启动本机 CLI：npm 的 .cmd 包装脚本解析成 node + 脚本，不经过 cmd.exe（lib/command.ts）。
// 用假的文件系统模拟 Windows，不需要数据库，在 macOS / Linux 上也能跑。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findOnPath, parseNpmCmdShim, resolveCommand, UnsupportedCommandError } from '../src/lib/command.ts';

const NPM_DIR = 'C:\\Users\\me\\AppData\\Roaming\\npm';
const CODEX_SHIM = `@ECHO off
GOTO start
:find_dp0
SET dp0=%~dp0
EXIT /b
:start
SETLOCAL
CALL :find_dp0

IF EXIST "%dp0%\\node.exe" (
  SET "_prog=%dp0%\\node.exe"
) ELSE (
  SET "_prog=node"
  SET PATHEXT=%PATHEXT:;.JS;=;%
)

endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*
`;

function fakeFs(files: Record<string, string>) {
  const lower = new Map(Object.entries(files).map(([k, v]) => [k.toLowerCase(), v]));
  return {
    exists: (p: string) => lower.has(p.toLowerCase()),
    read: (p: string) => {
      const v = lower.get(p.toLowerCase());
      if (v === undefined) throw new Error(`ENOENT ${p}`);
      return v;
    },
  };
}

const env = { Path: `C:\\Windows\\system32;"${NPM_DIR}";C:\\Program Files\\nodejs`, PATHEXT: '.COM;.EXE;.BAT;.CMD' };

test('macOS / Linux：原样返回，交给 PATH', () => {
  assert.deepEqual(resolveCommand('codex', ['exec', 'hi'], { platform: 'darwin' }), { command: 'codex', args: ['exec', 'hi'] });
});

test('解析 npm 的 .cmd 包装脚本：找到实际运行的 JS 文件', () => {
  const r = parseNpmCmdShim(CODEX_SHIM, `${NPM_DIR}\\codex.cmd`);
  assert.equal(r?.target, `${NPM_DIR}\\node_modules\\@openai\\codex\\bin\\codex.js`);
  assert.equal(r?.interpreter, 'node');
});

test('npm 装的 codex：用 PATH 里的 node 直接跑脚本，提示词原样作为参数（不经过 cmd.exe）', () => {
  const fs = fakeFs({ [`${NPM_DIR}\\codex.cmd`]: CODEX_SHIM, 'C:\\Program Files\\nodejs\\node.exe': '' });
  const prompt = '第一行\n第二行 "引号" 100% & del *.* | echo';
  const r = resolveCommand('codex', ['exec', prompt], { platform: 'win32', env, ...fs });
  assert.equal(r.command, 'C:\\Program Files\\nodejs\\node.exe');
  assert.deepEqual(r.args, [`${NPM_DIR}\\node_modules\\@openai\\codex\\bin\\codex.js`, 'exec', prompt]);
});

test('包装脚本旁边有 node.exe 时优先用它（和 .cmd 自己的逻辑一致）', () => {
  const fs = fakeFs({ [`${NPM_DIR}\\codex.cmd`]: CODEX_SHIM, [`${NPM_DIR}\\node.exe`]: '', 'C:\\Program Files\\nodejs\\node.exe': '' });
  assert.equal(resolveCommand('codex', [], { platform: 'win32', env, ...fs }).command, `${NPM_DIR}\\node.exe`);
});

test('.exe（Claude Code 原生安装版等）直接执行；PATHEXT 里 .EXE 排在 .CMD 前面', () => {
  const fs = fakeFs({ 'C:\\Users\\me\\.local\\bin\\claude.exe': '', [`${NPM_DIR}\\claude.cmd`]: CODEX_SHIM });
  const e = { ...env, Path: `C:\\Users\\me\\.local\\bin;${NPM_DIR}` };
  assert.deepEqual(resolveCommand('claude', ['-p', 'x'], { platform: 'win32', env: e, ...fs }), { command: 'C:\\Users\\me\\.local\\bin\\claude.exe', args: ['-p', 'x'] });
});

test('认不出来的 .cmd / .bat：明确报错，绝不经过 shell', () => {
  const fs = fakeFs({ 'C:\\tools\\agy.bat': '@echo off\r\ncall something.exe %*\r\n' });
  assert.throws(() => resolveCommand('agy', ['--x'], { platform: 'win32', env: { ...env, Path: 'C:\\tools' }, ...fs }), UnsupportedCommandError);
});

test('没有扩展名的 node 脚本（package.json 的 bin 常这样写）也能解析', () => {
  const shim = CODEX_SHIM.replace('bin\\codex.js', 'bin\\dsh');
  const fs = fakeFs({ [`${NPM_DIR}\\dsh.cmd`]: shim, 'C:\\Program Files\\nodejs\\node.exe': '' });
  assert.deepEqual(resolveCommand('dsh', ['acp'], { platform: 'win32', env, ...fs }).args, [`${NPM_DIR}\\node_modules\\@openai\\codex\\bin\\dsh`, 'acp']);
});

test('包装的是 .exe：直接运行那个 .exe', () => {
  const shim = `@ECHO off\r\n"%dp0%\\node_modules\\tool\\bin\\tool.exe"   %*\r\n`;
  const fs = fakeFs({ [`${NPM_DIR}\\tool.cmd`]: shim });
  assert.deepEqual(resolveCommand('tool', ['a'], { platform: 'win32', env, ...fs }), { command: `${NPM_DIR}\\node_modules\\tool\\bin\\tool.exe`, args: ['a'] });
});

test('解释器不是 node（比如 python）：不处理，明确报错', () => {
  const shim = CODEX_SHIM.replace('SET "_prog=%dp0%\\node.exe"', 'SET "_prog=%dp0%\\python.exe"').replace('SET "_prog=node"', 'SET "_prog=python"');
  const fs = fakeFs({ [`${NPM_DIR}\\py.cmd`]: shim });
  assert.throws(() => resolveCommand('py', [], { platform: 'win32', env, ...fs }), UnsupportedCommandError);
});

test('找不到命令：原样返回，让调用方给出「没有找到命令」的提示', () => {
  assert.deepEqual(resolveCommand('codex', ['a'], { platform: 'win32', env, ...fakeFs({}) }), { command: 'codex', args: ['a'] });
});

test('带路径的命令也按 PATHEXT 补扩展名', () => {
  const fs = fakeFs({ 'D:\\acp\\agent.exe': '' });
  assert.equal(findOnPath('D:\\acp\\agent', env, fs.exists), 'D:\\acp\\agent.exe');
});

const NPM_CMD = `:: Created by npm, please don't edit manually.
@ECHO OFF
SETLOCAL
SET "NODE_EXE=%~dp0\\node.exe"
IF NOT EXIST "%NODE_EXE%" (
  SET "NODE_EXE=node"
)
SET "NPM_PREFIX_JS=%~dp0\\node_modules\\npm\\bin\\npm-prefix.js"
SET "NPM_CLI_JS=%~dp0\\node_modules\\npm\\bin\\npm-cli.js"
FOR /F "delims=" %%F IN ('CALL "%NODE_EXE%" "%NPM_PREFIX_JS%"') DO (
  SET "NPM_PREFIX_NPM_CLI_JS=%%F\\node_modules\\npm\\bin\\npm-cli.js"
)
IF EXIST "%NPM_PREFIX_NPM_CLI_JS%" (
  SET "NPM_CLI_JS=%NPM_PREFIX_NPM_CLI_JS%"
)
"%NODE_EXE%" "%NPM_CLI_JS%" %*
`;

test('Node.js 自带的 npm.cmd / npx.cmd：解析成 node.exe + npm-cli.js，Windows 一键安装本地引擎可用', () => {
  const fs = fakeFs({ 'E:\\web\\npm.cmd': NPM_CMD, 'E:\\web\\node.exe': '' });
  const r = resolveCommand('npm', ['install', '-g', '@tencent-ai/codebuddy-code'], { platform: 'win32', env: { ...env, Path: 'E:\\web' }, ...fs });
  assert.equal(r.command, 'E:\\web\\node.exe');
  assert.deepEqual(r.args, ['E:\\web\\node_modules\\npm\\bin\\npm-cli.js', 'install', '-g', '@tencent-ai/codebuddy-code']);
});
