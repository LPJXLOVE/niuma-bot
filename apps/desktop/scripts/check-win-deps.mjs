// Windows 安装包的依赖检查：内置的 Postgres / Redis 里每个 exe、dll 依赖的 DLL，
// 要么在同一个目录（随安装包带上了），要么是 Windows 自带的系统 DLL。
// 构建机装了 Visual Studio、MSYS2，缺 DLL 在那里也能运行，冒烟测试发现不了；干净的用户电脑上一打开就启动失败。
// 只读 PE 文件的导入表，不运行任何程序，所以在 macOS / Linux 上也能检查 Windows 的包。
//
// 用法：node scripts/check-win-deps.mjs [bundle 目录，默认 apps/desktop/bundle]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(process.argv[2] || path.join(here, '..', 'bundle'));

// Windows 10 及以上自带的 DLL（api-ms-win-* 是 UCRT 的转发库，系统自带）
const SYSTEM = new Set(
  ['kernel32', 'kernelbase', 'ntdll', 'advapi32', 'user32', 'gdi32', 'shell32', 'ole32', 'oleaut32', 'ws2_32', 'secur32', 'crypt32',
    'bcrypt', 'ncrypt', 'wldap32', 'userenv', 'netapi32', 'iphlpapi', 'dnsapi', 'mswsock', 'version', 'shlwapi', 'comdlg32', 'comctl32',
    'winmm', 'rpcrt4', 'psapi', 'dbghelp', 'normaliz', 'wininet', 'winhttp', 'uxtheme', 'imm32', 'msimg32', 'gdiplus', 'winspool',
    'oleacc', 'setupapi', 'cfgmgr32', 'powrprof', 'wtsapi32', 'msvcrt', 'ucrtbase', 'sspicli', 'cryptbase', 'msi', 'mpr', 'authz', 'pdh', 'wevtapi', 'dwmapi'].map((n) => `${n}.dll`).concat(['winspool.drv']),
);
const isSystem = (dll) => SYSTEM.has(dll) || dll.startsWith('api-ms-win-') || dll.startsWith('ext-ms-win-');

/** 读 PE 导入表，返回依赖的 DLL 名（小写）；不是 PE 文件返回 null */
export function peImports(buf) {
  if (buf.length < 0x40 || buf.readUInt16LE(0) !== 0x5a4d) return null; // MZ
  const pe = buf.readUInt32LE(0x3c);
  if (buf.readUInt32LE(pe) !== 0x4550) return null; // PE\0\0
  const nsec = buf.readUInt16LE(pe + 6);
  const optSize = buf.readUInt16LE(pe + 20);
  const opt = pe + 24;
  const magic = buf.readUInt16LE(opt);
  const importRva = buf.readUInt32LE(opt + (magic === 0x20b ? 112 : 96) + 8);
  if (!importRva) return [];
  const secs = [];
  for (let i = 0; i < nsec; i++) {
    const o = pe + 24 + optSize + i * 40;
    secs.push({ vsize: buf.readUInt32LE(o + 8), va: buf.readUInt32LE(o + 12), rsize: buf.readUInt32LE(o + 16), raw: buf.readUInt32LE(o + 20) });
  }
  const off = (rva) => {
    const s = secs.find((x) => rva >= x.va && rva < x.va + Math.max(x.vsize, x.rsize));
    return s ? rva - s.va + s.raw : -1;
  };
  const out = [];
  for (let o = off(importRva); o >= 0 && o + 20 <= buf.length; o += 20) {
    const nameRva = buf.readUInt32LE(o + 12);
    if (!nameRva) break;
    const n = off(nameRva);
    if (n < 0) break;
    out.push(buf.toString('latin1', n, buf.indexOf(0, n)).toLowerCase());
  }
  return out;
}

/** 检查一个目录（及子目录）：同目录里有的 DLL、额外指定的目录里有的 DLL、系统 DLL 都算满足 */
export function checkDir(dir, extraDirs = []) {
  const problems = [];
  const walk = (d) => {
    const entries = fs.readdirSync(d, { withFileTypes: true });
    const local = new Set([...entries.filter((e) => e.isFile()).map((e) => e.name.toLowerCase()), ...extraDirs.flatMap((x) => (fs.existsSync(x) ? fs.readdirSync(x).map((n) => n.toLowerCase()) : []))]);
    for (const e of entries) {
      const f = path.join(d, e.name);
      if (e.isDirectory()) walk(f);
      else if (/\.(exe|dll)$/i.test(e.name)) {
        const imports = peImports(fs.readFileSync(f));
        if (!imports) continue;
        const missing = imports.filter((x) => !local.has(x) && !isSystem(x));
        if (missing.length) problems.push(`${path.relative(root, f)} 缺少：${missing.join(', ')}`);
      }
    }
  };
  walk(dir);
  return problems;
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('check-win-deps.mjs')) {
  const pgBin = path.join(root, 'postgres', 'bin');
  const targets = [
    // Postgres 的扩展（lib\*.dll）由 postgres.exe 加载，bin 目录里的 DLL 对它们也可见
    { dir: pgBin, extra: [] },
    { dir: path.join(root, 'postgres', 'lib'), extra: [pgBin] },
    { dir: path.join(root, 'redis'), extra: [] },
  ].filter((t) => fs.existsSync(t.dir));
  if (!targets.length) {
    console.error(`没有找到内置的 Postgres / Redis：${root}`);
    process.exit(2);
  }
  const problems = targets.flatMap((t) => checkDir(t.dir, t.extra));
  if (problems.length) {
    console.error(`有 ${problems.length} 个文件的依赖没有随安装包带上（干净的 Windows 上会启动失败）：\n${problems.slice(0, 40).join('\n')}`);
    process.exit(1);
  }
  console.log(`OK：${targets.map((t) => path.relative(root, t.dir)).join('、')} 的依赖都已带上或是系统自带`);
}
