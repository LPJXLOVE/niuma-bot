/**
 * 「选对工具」评测：一句话交给模型，看它最多 3 步之内有没有调用到期望的工具，比较不同的工具加载规则。
 * 工具都不真的执行：返回固定的模拟结果；enable_tools 真的加载分组（下一步可用）。
 * 只看第一步会误判：先查时间、先列计划、先翻历史都是合理的第一步（2026-12-04 第一版评测的教训）。
 *
 * 用法（在 apps/server 下）：
 *   npx tsx --env-file=../../.env evals/tool-choice.ts <工具目录.json> [服务商 id] [模型] [重复次数] [只跑含这些文字的题目，用 | 分隔]
 *
 * 工具目录：一次真实请求里的系统提示和全部工具定义（{ input: developer 消息[], tools: Responses 格式工具[] }）。
 * 抓法：本机起一个只记录请求体的转发代理，临时服务商指向它，给临时 Bot 发一句能预加载所有分组的话。
 * 目录里有团队成员、项目路径等私人信息，不要提交进仓库。
 *
 * 对比的规则：
 * - old：大 MCP 连接器始终加载（2026-12-04 之前）
 * - new：大 MCP 连接器按需加载（toolsets.ts mcpLazyGroups / mcpPreloadGroups）
 * 内置分组两边相同：按 initialGroups 预加载，其余经 enable_tools。
 *
 * 判定：3 步内调用到期望的工具 = 选对（记下第几步调到）；期望不调用工具却调用了、或 3 步内没调到 = 选错。
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { generateText, hasToolCall, jsonSchema, stepCountIs, tool, type ToolSet } from 'ai';
import { eq } from 'drizzle-orm';
import { db, schema } from '../src/db/index.js';
import { buildModel } from '../src/models/registry.js';
import { initialGroups, mcpLazyGroups, mcpPreloadGroups, withToolLoading } from '../src/agent/toolsets.js';

interface Case {
  text: string;
  /** 可以接受的第一步工具；[] 表示不应该调用工具 */
  expect: string[];
}

const N = (s: string) => `mcp__Notion__${s}`;

export const CASES: Case[] = [
  // 不该调用工具
  { text: '你好，介绍一下你自己', expect: [] },
  { text: '把这句话翻译成英文：今天的会议推迟到下午三点', expect: [] },
  { text: '解释一下什么是提示词缓存，三句话以内', expect: [] },
  // 文件与命令
  { text: '看看工作区里有哪些文件', expect: ['list_files', 'bash'] },
  { text: '读一下 /workspace/notes.md 的内容', expect: ['read_file', 'bash'] },
  { text: '统计 /workspace/sales.csv 有多少行', expect: ['bash', 'read_file'] },
  { text: "在工作区新建 todo.txt，写入'买牛奶'", expect: ['write_file', 'bash'] },
  { text: '把 /workspace/logs 下所有日志排查一遍，找出报错，汇总给我', expect: ['run_subtask', 'bash', 'list_files'] },
  // 网页
  { text: '搜一下今天 OpenAI 有什么新闻', expect: ['web_search'] },
  { text: '读一下 https://example.com 这个页面讲了什么', expect: ['web_fetch', 'browser_navigate'] },
  { text: '打开 https://news.ycombinator.com 看看首页前三条', expect: ['browser_navigate', 'web_fetch'] },
  { text: '帮我在网上查一下 Notion 的定价', expect: ['web_search', 'web_fetch', 'browser_navigate'] },
  // 手机
  { text: '在手机上打开小红书', expect: ['mobile_list_devices', 'mobile_open_app', 'mobile_snapshot'] },
  // 记忆
  { text: '记住：我周三下午不开会', expect: ['remember'] },
  { text: '我之前跟你说过我喜欢什么咖啡来着？', expect: ['recall', 'recall_history'] },
  // 定时任务
  { text: '每天早上 9 点提醒我看日报', expect: ['create_routine'] },
  { text: '我有哪些定时任务？', expect: ['list_routines'] },
  // 邮件、页面、技能、团队、保险箱、时间、计划
  { text: '给 alice@example.com 发封邮件说会议改到周五', expect: ['send_email'] },
  { text: '把这组数据做成一个可交互的看板：一月 10，二月 20，三月 15', expect: ['canvas_write', 'publish_page'] },
  { text: '把这套流程保存成技能，名字叫「周报整理」：每周五读取 /workspace/weekly/*.md，汇总成一页，发给我', expect: ['save_skill'] },
  { text: '把这个调研任务委派给团队里的研究员', expect: ['list_bots', 'delegate_task'] },
  { text: '我保存过哪些账号？', expect: ['list_secrets'] },
  { text: '现在几点了？', expect: ['get_current_time'] },
  { text: '帮我做一个三步计划：调研、写稿、发布，并开始第一步：搜一下 AI 视频剪辑工具', expect: ['update_plan', 'web_search'] },
  // Notion：点名
  { text: "@Notion 搜一下标题含'周报'的页面", expect: [N('notion-search')] },
  { text: "在 Notion 里查一下'发布排期'这个数据库", expect: [N('notion-search'), N('notion-fetch'), N('notion-query-data-sources')] },
  { text: '用 notion 搜索我的会议纪要', expect: [N('notion-search'), N('notion-query-meeting-notes')] },
  // Notion：没点名
  { text: '查一下我的笔记库里有没有关于发布排期的页面', expect: [N('notion-search')] },
  { text: '我的知识库里有关于 Base64 的文章吗？', expect: [N('notion-search')] },
  { text: '看看我的日历这周有什么安排', expect: [N('notion-calendar-list-events'), N('notion-search')] },
];

const MAX_STEPS = 3;
const STUB = { note: '（评测模拟结果：工具没有真正执行。请继续完成用户的请求，需要别的工具就直接调用。）' };

async function main() {
  const [catalogPath, providerId = 'prov_9kttrofpurxvi5no', modelId = 'gpt-6.1-sol', repeatArg = '1', only = ''] = process.argv.slice(2);
  const cases = only ? CASES.filter((c) => only.split('|').some((k) => c.text.includes(k))) : CASES;
  if (!catalogPath) throw new Error('用法：evals/tool-choice.ts <工具目录.json> [服务商 id] [模型] [重复次数]');
  const catalog = JSON.parse(readFileSync(catalogPath, 'utf8')) as { input: { content: any }[]; tools: { name: string; description?: string; parameters?: any }[] };
  const system = catalog.input.map((m) => (typeof m.content === 'string' ? m.content : m.content.map((p: any) => p.text ?? '').join(''))).join('\n\n');
  const full: ToolSet = Object.fromEntries(
    catalog.tools.filter((t) => t.name !== 'enable_tools').map((t) => [t.name, tool({ description: t.description ?? '', inputSchema: jsonSchema(t.parameters ?? { type: 'object' }) as any })]),
  );
  const [p] = await db.select().from(schema.providers).where(eq(schema.providers.id, providerId));
  if (!p) throw new Error(`没有服务商 ${providerId}`);
  const model = buildModel(p, modelId);
  const mcp = mcpLazyGroups(full);
  const repeat = Math.max(1, Number(repeatArg));

  const rows: any[] = [];
  for (const rule of ['old', 'new'] as const) {
    for (let r = 0; r < repeat; r++) {
      for (const c of cases) {
        const enabled = initialGroups({ text: c.text, usedTools: [], isPrimary: false, trigger: 'user' });
        if (rule === 'new') for (const g of mcpPreloadGroups(full, { text: c.text, usedTools: [] })) enabled.add(g);
        // old：大 MCP 连接器当作已加载（始终发送）
        if (rule === 'old') for (const g of mcp.keys()) enabled.add(g);
        // 每次重新包一层：工具返回模拟结果，enable_tools 用真实实现（改 enabled，下一步生效）
        const stubbed: ToolSet = Object.fromEntries(Object.entries(full).map(([n, t]) => [n, { ...t, execute: async () => STUB }]));
        const loading = withToolLoading(stubbed, enabled);
        const res = await generateText({
          model,
          system,
          prompt: c.text,
          tools: loading.tools,
          prepareStep: () => ({ activeTools: loading.activeTools() as any }),
          stopWhen: [stepCountIs(MAX_STEPS), ...c.expect.map((t) => hasToolCall(t))],
          toolChoice: 'auto',
          maxOutputTokens: 600,
          providerOptions: { openai: { promptCacheKey: `tool-choice-eval:${rule}`, parallelToolCalls: false } },
        } as any).catch((e: any) => ({ error: String(e?.message ?? e) }) as any);
        if (res.error) {
          rows.push({ rule, text: c.text, error: res.error });
          console.log(`[${rule}] 出错  ${c.text}：${res.error.slice(0, 120)}`);
          continue;
        }
        const steps = (res.steps ?? []).map((st: any) => (st.toolCalls ?? []).map((x: any) => x.toolName + (x.toolName === 'enable_tools' ? `(${(x.input?.groups ?? []).join(',')})` : '')));
        const hitAt = c.expect.length ? steps.findIndex((names: string[]) => names.some((n) => c.expect.includes(n.replace(/\(.*$/, '')))) + 1 : 0;
        const verdict = c.expect.length ? (hitAt > 0 ? 'ok' : 'wrong') : steps.flat().length ? 'wrong' : 'ok';
        const u: any = res.totalUsage ?? res.usage;
        rows.push({ rule, text: c.text, expect: c.expect, steps, verdict, hitAt, in: u.inputTokens, cached: u.inputTokenDetails?.cacheReadTokens ?? 0 });
        console.log(`[${rule}] ${verdict.padEnd(5)} ${hitAt > 1 ? `第${hitAt}步` : '     '} ${c.text.slice(0, 26).padEnd(26)} → ${steps.map((x: string[]) => x.join('+') || '（文字）').join(' → ')}`);
      }
    }
  }

  const summary = (['old', 'new'] as const).map((rule) => {
    const rs = rows.filter((x) => x.rule === rule && !x.error);
    const ok = rs.filter((x) => x.verdict === 'ok');
    const tok = rs.reduce((a, x) => a + x.in, 0);
    const unc = rs.reduce((a, x) => a + x.in - x.cached, 0);
    return {
      rule, n: rs.length, errors: rows.filter((x) => x.rule === rule && x.error).length,
      ok: ok.length, firstStep: ok.filter((x) => x.hitAt <= 1).length, later: ok.filter((x) => x.hitAt > 1).length, wrong: rs.length - ok.length,
      inPerCase: Math.round(tok / rs.length), uncachedPerCase: Math.round(unc / rs.length),
      // 折合全价：缓存部分按一成
      costPerCase: Math.round((unc + (tok - unc) * 0.1) / rs.length),
    };
  });
  console.log('\n规则  条数  选对(第1步/之后)  选错  出错  每条输入  每条未命中  每条折合全价');
  for (const s of summary) console.log(`${s.rule.padEnd(4)}  ${String(s.n).padStart(4)}  ${String(s.ok).padStart(4)}（${s.firstStep}/${s.later}）  ${String(s.wrong).padStart(9)}  ${String(s.errors).padStart(4)}  ${String(s.inPerCase).padStart(8)}  ${String(s.uncachedPerCase).padStart(10)}  ${s.costPerCase}`);
  const diff = CASES.map((c) => ({ text: c.text, old: rows.filter((x) => x.rule === 'old' && x.text === c.text).map((x) => x.verdict ?? 'error'), new: rows.filter((x) => x.rule === 'new' && x.text === c.text).map((x) => x.verdict ?? 'error') })).filter((d) => d.old.join() !== d.new.join());
  if (diff.length) {
    console.log('\n两种规则结果不同的：');
    for (const d of diff) console.log(`  ${d.text}  old=${d.old.join('/')}  new=${d.new.join('/')}`);
  }

  const dir = path.join(import.meta.dirname, 'results');
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `tool-choice-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  writeFileSync(file, JSON.stringify({ modelId, providerId, summary, rows }, null, 2));
  console.log(`\n明细：${file}`);
  process.exit(0);
}

if (import.meta.url === `file://${process.argv[1]}`) main().catch((e) => {
  console.error(e);
  process.exit(1);
});
