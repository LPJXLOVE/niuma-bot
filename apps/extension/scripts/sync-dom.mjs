// 快照逻辑（给页面元素编号）和云电脑共用同一份：sandbox/browser-dom.mjs 的 collect。
// 改了那边之后运行 `npm run sync -w @openbot/extension` 重新生成 dom.js；--check 只检查是否一致（CI 用）。
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const src = readFileSync(fileURLToPath(new URL('../../../sandbox/browser-dom.mjs', import.meta.url)), 'utf8');
const i = src.indexOf('export function collect');
if (i < 0) throw new Error('browser-dom.mjs 里找不到 collect');
const out = `// 自动生成，不要手改：来自 sandbox/browser-dom.mjs，用 \`npm run sync -w @openbot/extension\` 更新\n${src.slice(i)}`;
const target = fileURLToPath(new URL('../dom.js', import.meta.url));
if (process.argv.includes('--check')) {
  if (!existsSync(target) || readFileSync(target, 'utf8') !== out) { console.error('dom.js 和 sandbox/browser-dom.mjs 不一致，请运行 npm run sync'); process.exit(1); }
} else writeFileSync(target, out);
