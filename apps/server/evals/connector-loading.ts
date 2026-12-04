/**
 * 大连接器加载方式实验：多步、真要用连接器的任务，比较两种加载方式的成本和准确率。
 *
 * 用法（在 apps/server 下）：
 *   npx tsx --env-file=../../.env evals/connector-loading.ts <工具目录.json> [服务商 id] [模型] [重复次数] [规则，逗号分隔]
 * 工具目录的抓法见 evals/tool-choice.ts。
 *
 * 规则：
 * - group（现在的产品实现，直接调用 toolsets.ts）：大连接器整组按需加载；点名时预加载整组；
 *   中途 enable_tools 会改动请求最前面的工具列表。
 * - append（原型，还不在产品里）：工具列表从头到尾不变，固定带 load_connector_tools / call_connector_tool；
 *   加载时把要用的工具说明作为工具结果追加在对话里，前文不动（学 Anthropic defer_loading / tool_reference）。
 *   参数由我们按说明校验（ajv），不对就把错误返回给模型。
 *
 * 动手前写下的预测（2026-12-04，可被推翻）：
 * 1. 中途加载后的那一步，没命中缓存的 token：group 约 7 万；append < 1 万。
 * 2. append 调用连接器时，参数第一次就通过校验的比例 ≥ 95%。
 * 3. append 的完成率不低于 group。
 * 4. 每个任务折合全价成本：append 比 group 低 30% 以上（点名任务里 group 每步都带整组说明）。
 *
 * 所有工具都不真的执行：连接器返回按工具名编的模拟数据，其他工具返回固定说明。
 *
 * 结果（2026-12-04，gpt-6.1-sol 经中转，6 个任务 × 3 遍）：
 *   group ：完成 9/18（没点名 3/6），每任务折合全价 38,453，每完成一个约 77k，连接器参数被拒 0/63
 *   append：完成 6/18（没点名 0/6），每任务折合全价 30,296，每完成一个约 91k，连接器参数被拒 0/42
 *   预测 2 成立；预测 3、4 不成立；预测 1 没测出来（同一缓存键下前面的任务已缓存了带 Notion 的工具列表，
 *   要每个任务用全新缓存键单独测）。append 最常见的失败：通用工具查到结果后改用浏览器打开 notion.so，
 *   不再调用连接器工具——追加在对话里的工具说明，模型不当作能直接用的工具。结论：不采用 append。
 *   注意：模拟数据太粗（查什么都返回同一批、打开哪页都返回同一页），两边完成率都只有一半，
 *   只适合相对比较；再用它做决定前，先让模拟结果和查询、页面 id 对应。
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import AjvMod from 'ajv';
import { generateText, jsonSchema, tool, type ToolSet } from 'ai';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { db, schema } from '../src/db/index.js';
import { buildModel } from '../src/models/registry.js';
import { initialGroups, mcpLazyGroups, mcpPreloadGroups, withToolLoading } from '../src/agent/toolsets.js';

const Ajv: any = (AjvMod as any).default ?? AjvMod;

interface Task {
  text: string;
  /** 调用到这个连接器工具（短名）就算完成 */
  done: string[];
  named: boolean;
}

export const ALL_TASKS: Task[] = [
  { text: '@Notion 搜一下标题含「周报」的页面，读最新的一篇，把要点汇总成一个新页面「周报汇总」', done: ['notion-create-pages'], named: true },
  { text: '在 Notion 里找到「发布排期」数据库，查出本周的条目，给第一条加一个评论「已确认」', done: ['notion-create-comment'], named: true },
  { text: '把今天的待办「写周报、开会、回邮件」存到 Notion，建一个新页面', done: ['notion-create-pages'], named: true },
  { text: '用 notion 找到最新一篇会议纪要，读完后在里面加一条评论，总结三点结论', done: ['notion-create-comment'], named: true },
  { text: '查一下我笔记库里关于 Base64 的文章，把它的标题改成「Base64 入门」', done: ['notion-update-page'], named: false },
  { text: '看看我日历这周有什么安排，给周三的会建一页会议纪要', done: ['notion-create-meeting-note', 'notion-create-pages'], named: false },
];
const only = process.env.ONLY_TASK;
export const TASKS = only ? ALL_TASKS.filter((t) => t.text.includes(only)) : ALL_TASKS;

const MAX_STEPS = 10;
const STUB = { note: '（评测模拟结果：工具没有真正执行。请继续完成用户的请求。）' };

/** 按连接器工具名编一份看起来合理的结果，让多步任务能走下去 */
function connectorStub(short: string): unknown {
  if (/search|query|list-recent|list-shared|list-private/.test(short))
    return { results: [
      { id: 'page_a1', title: '周报 第49周', url: 'https://www.notion.so/page_a1', last_edited: '2026-12-04' },
      { id: 'page_b2', title: 'Base64 是什么', url: 'https://www.notion.so/page_b2', last_edited: '2026-11-20' },
      { id: 'db_c3', title: '发布排期', type: 'database', url: 'https://www.notion.so/db_c3' },
      { id: 'page_d4', title: '会议纪要 12/03 产品周会', url: 'https://www.notion.so/page_d4', last_edited: '2026-12-03' },
    ] };
  if (/calendar-list-events/.test(short))
    return { events: [
      { id: 'evt_1', title: '产品周会', start: '2026-12-02T10:00' },
      { id: 'evt_2', title: '客户回访', start: '2026-12-03T15:00' },
    ] };
  if (/fetch/.test(short))
    return { id: 'page_a1', title: '周报 第49周', content: '本周：1. 上线按需加载连接器；2. 修复审批超时；3. 新增选对工具评测。下周：客户访谈。' };
  if (/create|update|comment|move|duplicate/.test(short)) return { ok: true, id: 'new_9f2', url: 'https://www.notion.so/new_9f2' };
  return { ok: true };
}

const shortName = (full: string) => full.split('__').slice(2).join('__');

/** append 规则的原型：工具列表固定，加载结果追加在对话里 */
function appendLoading(full: ToolSet, enabled: Set<string>) {
  const mcp = mcpLazyGroups(full);
  const lazyNames = new Set([...mcp.values()].flat());
  const base: ToolSet = Object.fromEntries(Object.entries(full).filter(([n]) => !lazyNames.has(n)));
  const inner = withToolLoading(base, enabled); // 内置分组和产品一样
  const byShort = new Map<string, string>();
  for (const n of lazyNames) byShort.set(shortName(n), n);
  const loaded = new Set<string>();
  const ajv = new Ajv({ strict: false, allErrors: true });
  const stats = { calls: 0, invalid: 0, notLoaded: 0 };
  const resolve = (name: string) => (lazyNames.has(name) ? name : byShort.get(name) ?? byShort.get(name.replace(/^notion__/, '')) ?? null);
  const catalog = [...mcp].map(([g, names]) => `- ${g.slice(4)}（${names.length} 个）：${names.map(shortName).join('、')}`).join('\n');

  const extra: ToolSet = {
    load_connector_tools: tool({
      description: `加载连接器里要用的工具：返回这些工具的完整说明和参数格式，然后用 call_connector_tool 调用。只加载要用的几个。\n可用的连接器和工具名：\n${catalog}`,
      inputSchema: z.object({ tools: z.array(z.string()).min(1).describe('工具名，比如 notion-search') }),
      execute: async ({ tools }) => {
        const out: unknown[] = [];
        for (const t of tools) {
          const full2 = resolve(t);
          if (!full2) { out.push({ name: t, error: '没有这个工具' }); continue; }
          loaded.add(full2);
          const def: any = full[full2];
          out.push({ name: shortName(full2), description: def.description, parameters: def.inputSchema?.jsonSchema ?? {} });
        }
        return { tools: out, note: '用 call_connector_tool({ tool, arguments }) 调用，arguments 按 parameters 填写。' };
      },
    }),
    call_connector_tool: tool({
      description: '调用已经用 load_connector_tools 加载过的连接器工具。arguments 必须符合加载时返回的 parameters。',
      inputSchema: z.object({ tool: z.string(), arguments: z.record(z.string(), z.any()).default({}) }),
      execute: async ({ tool: t, arguments: args }) => {
        stats.calls++;
        const full2 = resolve(t);
        if (!full2 || !loaded.has(full2)) {
          stats.notLoaded++;
          return { error: `${t} 还没有加载，先用 load_connector_tools 加载它` };
        }
        const validate = ajv.compile((full[full2] as any).inputSchema?.jsonSchema ?? {});
        if (!validate(args)) {
          stats.invalid++;
          return { error: '参数不符合格式', details: ajv.errorsText(validate.errors) };
        }
        return connectorStub(shortName(full2));
      },
    }),
  };
  return {
    tools: { ...inner.tools, ...extra } as ToolSet,
    activeTools: () => [...inner.activeTools(), ...Object.keys(extra)],
    stats,
  };
}

async function main() {
  const [catalogPath, providerId = 'prov_9kttrofpurxvi5no', modelId = 'gpt-6.1-sol', repeatArg = '1', rulesArg = 'group,append'] = process.argv.slice(2);
  if (!catalogPath) throw new Error('用法：evals/connector-loading.ts <工具目录.json> [服务商 id] [模型] [重复次数] [规则]');
  const catalog = JSON.parse(readFileSync(catalogPath, 'utf8')) as { input: { content: any }[]; tools: { name: string; description?: string; parameters?: any }[] };
  const system = catalog.input.map((m) => (typeof m.content === 'string' ? m.content : m.content.map((p: any) => p.text ?? '').join(''))).join('\n\n');
  const raw: ToolSet = Object.fromEntries(
    catalog.tools.filter((t) => t.name !== 'enable_tools').map((t) => [t.name, tool({ description: t.description ?? '', inputSchema: jsonSchema(t.parameters ?? { type: 'object' }) as any })]),
  );
  // 连接器工具返回模拟数据，其他工具返回固定说明
  const full: ToolSet = Object.fromEntries(Object.entries(raw).map(([n, t]) => [n, { ...t, execute: async () => (n.startsWith('mcp__') ? connectorStub(shortName(n)) : STUB) }]));
  const [p] = await db.select().from(schema.providers).where(eq(schema.providers.id, providerId));
  if (!p) throw new Error(`没有服务商 ${providerId}`);
  const model = buildModel(p, modelId);
  const rules = rulesArg.split(',') as ('group' | 'append')[];
  const repeat = Math.max(1, Number(repeatArg));

  const rows: any[] = [];
  for (const rule of rules) {
    for (let r = 0; r < repeat; r++) {
      for (const task of TASKS) {
        const enabled = initialGroups({ text: task.text, usedTools: [], isPrimary: false, trigger: 'user' });
        let loading: { tools: ToolSet; activeTools: () => string[]; stats?: any };
        if (rule === 'group') {
          for (const g of mcpPreloadGroups(full, { text: task.text, usedTools: [] })) enabled.add(g);
          loading = withToolLoading(full, enabled);
        } else loading = appendLoading(full, enabled);

        const calledDone = (steps: any[]) =>
          steps.some((st) => (st.toolCalls ?? []).some((c: any) => {
            const name = rule === 'group' ? shortName(c.toolName) : c.toolName === 'call_connector_tool' ? String(c.input?.tool ?? '').replace(/^.*__/, '') : '';
            return task.done.includes(name);
          }));
        // group 规则下，连接器参数由 AI SDK 按说明校验，不对会变成工具错误
        const res: any = await generateText({
          model,
          system,
          prompt: task.text,
          tools: loading.tools,
          prepareStep: () => ({ activeTools: loading.activeTools() as any }),
          stopWhen: ({ steps }: any) => steps.length >= MAX_STEPS || calledDone(steps),
          toolChoice: 'auto',
          maxOutputTokens: 1500,
          providerOptions: { openai: { promptCacheKey: `connector-loading:${rule}`, parallelToolCalls: false } },
        } as any).catch((e: any) => ({ error: String(e?.message ?? e) }));
        if (res.error) {
          rows.push({ rule, text: task.text, error: res.error });
          console.log(`[${rule}] 出错 ${task.text.slice(0, 20)}：${res.error.slice(0, 160)}`);
          continue;
        }
        const steps = res.steps.map((st: any) => ({
          calls: (st.toolCalls ?? []).map((c: any) =>
            c.toolName === 'enable_tools' ? `enable(${(c.input?.groups ?? []).join(',')})`
              : c.toolName === 'load_connector_tools' ? `load(${(c.input?.tools ?? []).join(',')})`
              : c.toolName === 'call_connector_tool' ? `call(${c.input?.tool})`
              : c.toolName.startsWith('mcp__') ? shortName(c.toolName) : c.toolName),
          toolErrors: (st.content ?? []).filter((x: any) => x.type === 'tool-error').length,
          in: st.usage?.inputTokens ?? 0,
          cached: st.usage?.inputTokenDetails?.cacheReadTokens ?? 0,
        }));
        // 加载之后的那一步：没命中缓存的 token
        const loadIdx = steps.findIndex((s: any) => s.calls.some((c: string) => c.startsWith('enable(mcp:') || c.startsWith('load(')));
        const afterLoad = loadIdx >= 0 && steps[loadIdx + 1] ? steps[loadIdx + 1].in - steps[loadIdx + 1].cached : null;
        const tin = steps.reduce((a: number, s: any) => a + s.in, 0);
        const unc = steps.reduce((a: number, s: any) => a + s.in - s.cached, 0);
        const directCalls = rule === 'group' ? steps.flatMap((s: any) => s.calls).filter((c: string) => c.startsWith('notion-')).length : 0;
        const directErrors = rule === 'group' ? steps.reduce((a: number, s: any) => a + s.toolErrors, 0) : 0;
        const row = {
          rule, text: task.text, named: task.named, done: calledDone(res.steps), steps: steps.length,
          in: tin, uncached: unc, cost: Math.round(unc + (tin - unc) * 0.1), afterLoad,
          connectorCalls: rule === 'append' ? loading.stats!.calls : directCalls,
          argInvalid: rule === 'append' ? loading.stats!.invalid : directErrors,
          notLoaded: rule === 'append' ? loading.stats!.notLoaded : 0,
          trace: steps.map((s: any) => s.calls.join('+') || '（文字）'),
          perStep: steps.map((s: any) => [s.in, s.cached]),
        };
        rows.push(row);
        console.log(`[${rule}] ${row.done ? '完成' : '未完成'} ${row.steps}步 成本${row.cost} 加载后未命中${row.afterLoad ?? '-'} ${task.text.slice(0, 18)} → ${row.trace.join(' → ')}`);
      }
    }
  }

  console.log('\n规则    任务  完成  平均步数  每任务折合全价  加载后那步未命中(平均)  连接器调用  参数被拒  未加载就调用');
  for (const rule of rules) {
    const rs = rows.filter((x) => x.rule === rule && !x.error);
    const avg = (xs: number[]) => (xs.length ? Math.round(xs.reduce((a, b) => a + b, 0) / xs.length) : '-');
    const al = rs.map((x) => x.afterLoad).filter((x) => x != null);
    const calls = rs.reduce((a, x) => a + x.connectorCalls, 0);
    const bad = rs.reduce((a, x) => a + x.argInvalid, 0);
    console.log(`${rule.padEnd(6)}  ${String(rs.length).padStart(4)}  ${String(rs.filter((x) => x.done).length).padStart(4)}  ${String(avg(rs.map((x) => x.steps))).padStart(8)}  ${String(avg(rs.map((x) => x.cost))).padStart(14)}  ${String(avg(al)).padStart(20)}（${al.length}次）  ${String(calls).padStart(8)}  ${String(bad).padStart(6)}  ${rs.reduce((a, x) => a + x.notLoaded, 0)}`);
    for (const named of [true, false]) {
      const sub = rs.filter((x) => x.named === named);
      console.log(`        ${named ? '点名' : '没点名'}：完成 ${sub.filter((x) => x.done).length}/${sub.length}，每任务折合全价 ${avg(sub.map((x) => x.cost))}`);
    }
  }
  const dir = path.join(import.meta.dirname, 'results');
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `connector-loading-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  writeFileSync(file, JSON.stringify({ modelId, providerId, rows }, null, 2));
  console.log(`\n明细：${file}`);
  process.exit(0);
}

if (import.meta.url === `file://${process.argv[1]}`) main().catch((e) => {
  console.error(e);
  process.exit(1);
});
