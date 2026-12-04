/**
 * 用开发环境里已经接入的模型服务商跑评测（key 只在内存里传给评测进程，不打印、不写文件）：
 *   node --env-file=../../.env --import tsx evals/with-provider.ts --provider DeepSeek --model deepseek-v4-pro -- --tasks csv-summary
 *   别的评测脚本用 --script：... --script evals/memory.ts -- --repeat 3
 */
import { spawn } from 'node:child_process';
import { eq, or } from 'drizzle-orm';
import { db, schema } from '../src/db/index.ts';
import { decrypt } from '../src/lib/crypto.ts';

const argv = process.argv.slice(2);
const sep = argv.indexOf('--');
const own = sep >= 0 ? argv.slice(0, sep) : argv;
const rest = sep >= 0 ? argv.slice(sep + 1) : [];
const get = (k: string) => (own.includes(`--${k}`) ? own[own.indexOf(`--${k}`) + 1] : undefined);
const script = get('script') ?? 'evals/run.ts';
const name = get('provider');
const model = get('model');
if (!name || !model) throw new Error('用法：--provider <名称或 ID> --model <模型> [-- 评测参数]');

const [p] = await db.select().from(schema.providers).where(or(eq(schema.providers.name, name), eq(schema.providers.id, name)));
if (!p) throw new Error(`找不到服务商 ${name}`);
const env = {
  ...process.env,
  EVAL_KIND: p.kind,
  EVAL_BASE_URL: p.baseUrl ?? '',
  EVAL_API_KEY: p.apiKeyEnc ? decrypt(p.apiKeyEnc) : '',
  EVAL_MODEL: model,
};
console.log(`▶ 服务商 ${p.name}（${p.kind}，${p.baseUrl}），模型 ${model}`);
// 默认评 model 引擎；传了 --engines 就用传的（比如 codex 把云电脑操作交给这个模型）
const engines = script !== 'evals/run.ts' || rest.includes('--engines') ? [] : ['--engines', 'model'];
const child = spawn(process.execPath, ['--import', 'tsx', script, ...engines, ...rest], { stdio: 'inherit', env });
child.on('exit', (code) => process.exit(code ?? 1));
