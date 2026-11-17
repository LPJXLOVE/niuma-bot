import { build } from 'esbuild';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const out = join(here, '..', 'assets', 'canvas-runtime.js');
const result = await build({
  entryPoints: [join(here, 'runtime.tsx')],
  bundle: true, minify: true, format: 'iife', target: 'es2020', write: false, legalComments: 'none',
  loader: { '.css': 'text' }, define: { 'process.env.NODE_ENV': '"production"' },
});
const code = result.outputFiles[0].text;
writeFileSync(out, code);
const hash = createHash('sha256').update(code).digest('hex').slice(0, 12);
writeFileSync(join(here, '..', 'assets', 'canvas-runtime.hash'), hash);
console.log(`canvas runtime ${(code.length / 1024).toFixed(0)}KB hash=${hash}`);
