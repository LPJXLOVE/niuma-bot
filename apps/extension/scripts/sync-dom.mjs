// 和云电脑共用的两份代码，原样复制进扩展：
//   sandbox/browser-page.mjs → dom.js：在页面里执行的函数（给元素编号 collect，browser_run 用的读取、按描述找元素）
//   sandbox/browser-run.mjs  → run.js：browser_run 的执行引擎（逐步执行、核对期望）
// 两个源文件都不 import 任何东西，所以可以整份复制。改了那边之后运行 `npm run sync -w @openbot/extension`；--check 只检查是否一致（CI 用）。
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const FILES = [
  ['browser-page.mjs', 'dom.js'],
  ['browser-run.mjs', 'run.js'],
];
let stale = false;
for (const [from, to] of FILES) {
  const src = readFileSync(fileURLToPath(new URL(`../../../sandbox/${from}`, import.meta.url)), 'utf8');
  if (/^\s*import\s/m.test(src)) throw new Error(`sandbox/${from} 里有 import：扩展里没法用，共用的代码必须自包含`);
  const out = `// 自动生成，不要手改：来自 sandbox/${from}，用 \`npm run sync -w @openbot/extension\` 更新\n${src}`;
  const target = fileURLToPath(new URL(`../${to}`, import.meta.url));
  if (process.argv.includes('--check')) {
    if (!existsSync(target) || readFileSync(target, 'utf8') !== out) { console.error(`${to} 和 sandbox/${from} 不一致，请运行 npm run sync -w @openbot/extension`); stale = true; }
  } else writeFileSync(target, out);
}
if (stale) process.exit(1);
