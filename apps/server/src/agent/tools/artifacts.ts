import { tool, type ToolSet } from 'ai';
import { and, desc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { db, schema } from '../../db/index.js';
import { newId } from '../../lib/id.js';
import type { RunContext } from '../approval.js';

/** 成果：发布网页报告 */
const CANVAS_GUIDE = `用 React 写一个能在聊天旁边实时打开的 Canvas：仪表盘、数据分析、对比表、可交互的小工具。比 markdown 表格和 publish_page 更适合结构化数据；只需要排版好的静态文章时用 publish_page。
源码是单个 TSX 文件，必须 export default 一个组件。只能导入 'react' 和 '@openbot/canvas'，不能联网、不能装别的包，数据直接写在代码里（可以先在云电脑里算好再贴进来）。
@openbot/canvas 提供：Page({title,subtitle})、Grid({cols})、Stack({gap,direction})、Card({title,subtitle})、Stat({label,value,delta,hint})、Table({columns:[{key,label,format?}]|string[],rows,pageSize?})（可排序分页）、BarChart/LineChart/AreaChart({data,x,y:'列名'|['列名',...],stacked?,height?})、PieChart({data,label,value})、Tabs({items:[{label,content}]})、Badge({tone})、Callout({tone,title})、Progress({value,max,label})、AskButton({prompt})（用户点击后，prompt 会作为用户的消息发给你，可以做“深入分析这一行”之类的交互）、fmt(数字)。颜色用 CSS 变量（var(--accent) 等），自动适配深色模式。
示例：
import { Page, Grid, Stat, Card, BarChart } from '@openbot/canvas';
const data = [{ month: '1月', sales: 120 }, { month: '2月', sales: 180 }];
export default function App() { return <Page title="销售"><Grid cols={2}><Stat label="总销量" value={300} delta={12} /><Card title="趋势"><BarChart data={data} x="month" y="sales" /></Card></Grid></Page>; }
要修改已发布的 Canvas：先 canvas_read 看最新源码，再用 canvas_edit 改片段；整体重写才用 canvas_write（带 pageId 会生成新版本）。`;

export function pageTools(ctx: RunContext): ToolSet {
  return {
    publish_page: tool({
      description:
        '把结果发布成一个网页报告（HTML，可以带 CSS、图表脚本、表格），用户在聊天和「成果」页里都能打开，也可以分享给别人。适合调研报告、数据看板、对比表、周报。可以直接传 html，或者传 /workspace 里一个 .html 文件的路径。要修改之前发布的页面时传 pageId，会生成新版本。页面在沙箱里展示，不能访问 Niuma Bot 的接口，图片请内嵌（data URL）或用公开链接。',
      inputSchema: z.object({
        title: z.string().min(1).max(120),
        html: z.string().optional().describe('完整的 HTML 文档'),
        path: z.string().optional().describe('/workspace 里的 .html 文件'),
        description: z.string().max(500).optional(),
        pageId: z.string().optional().describe('要更新的页面 ID'),
      }),
      execute: async ({ title, html, path, description, pageId }) => {
        let content = html;
        if (!content && path) {
          const { botWorkspace } = await import('../../lib/workspace.js');
          content = (await (await botWorkspace(ctx.bot, ctx.userId)).read({ path, limit: 1_000_000 })).content;
        }
        if (!content) return { error: '请提供 html 或 path' };
        const { publishPage } = await import('../../lib/artifacts.js');
        const page = await publishPage({ bot: ctx.bot, conversationId: ctx.conversationId, runId: ctx.runId, title, html: content, description, pageId });
        return { ok: true, pageId: page.id, version: page.version, title: page.title, url: `/pages/${page.id}` };
      },
    }),
    canvas_write: tool({
      description: CANVAS_GUIDE,
      inputSchema: z.object({
        title: z.string().min(1).max(120),
        source: z.string().min(1).describe('完整的 React 源码（TSX），必须 export default 一个组件'),
        description: z.string().max(500).optional(),
        pageId: z.string().optional().describe('要更新的 Canvas ID；不传就新建'),
      }),
      execute: async ({ title, source, description, pageId }) => {
        const { validateCanvas } = await import('../../lib/canvas.js');
        const problem = validateCanvas(source);
        if (problem) return { error: problem };
        const { publishPage } = await import('../../lib/artifacts.js');
        const page = await publishPage({ bot: ctx.bot, conversationId: ctx.conversationId, runId: ctx.runId, title, source, description, pageId });
        return { ok: true, canvas: true, pageId: page.id, version: page.version, title: page.title, url: `/pages/${page.id}`, note: '已发布，用户会在聊天旁边看到。如果页面有运行错误，用户会点「让 Bot 修复」把错误发给你。小改动请用 canvas_edit。' };
      },
    }),
    canvas_edit: tool({
      description: '修改已有的 Canvas：用「旧文本 → 新文本」替换源码里的片段，不用把整个文件重发一遍。旧文本必须和源码完全一致且只出现一次（要全部替换设 replaceAll）。改之前先用 canvas_read 看最新源码——用户或别的版本可能改过。',
      inputSchema: z.object({
        pageId: z.string(),
        edits: z.array(z.object({ old: z.string(), new: z.string(), replaceAll: z.boolean().optional() })).min(1).max(30),
        title: z.string().min(1).max(120).optional(),
      }),
      execute: async ({ pageId, edits, title }) => {
        const [a] = await db.select().from(schema.artifacts).where(and(eq(schema.artifacts.id, pageId), eq(schema.artifacts.teamId, ctx.bot.teamId)));
        if (!a || a.source == null) return { error: '找不到这个 Canvas（只能修改用 canvas_write 发布的页面）' };
        const { applyEdits, validateCanvas } = await import('../../lib/canvas.js');
        const r = applyEdits(a.source, edits);
        if ('error' in r) return { error: r.error };
        const problem = validateCanvas(r.source);
        if (problem) return { error: `${problem}（这次修改没有保存）` };
        const { publishPage } = await import('../../lib/artifacts.js');
        const page = await publishPage({ bot: ctx.bot, conversationId: a.conversationId, title: title ?? a.title, source: r.source, pageId });
        return { ok: true, canvas: true, pageId: page.id, version: page.version, title: page.title, url: `/pages/${page.id}` };
      },
    }),
    canvas_read: tool({
      description: '读取 Canvas 当前的最新源码和版本历史（用户可能手动改过或恢复过旧版本）。修改前先读。',
      inputSchema: z.object({ pageId: z.string() }),
      execute: async ({ pageId }) => {
        const [a] = await db.select().from(schema.artifacts).where(and(eq(schema.artifacts.id, pageId), eq(schema.artifacts.teamId, ctx.bot.teamId)));
        if (!a || a.source == null) return { error: '找不到这个 Canvas' };
        const versions = await db.select({ version: schema.artifactVersions.version, author: schema.artifactVersions.author, note: schema.artifactVersions.note }).from(schema.artifactVersions).where(eq(schema.artifactVersions.artifactId, a.id)).orderBy(desc(schema.artifactVersions.version)).limit(10);
        return { pageId: a.id, title: a.title, version: a.version, source: a.source, versions };
      },
    }),
  };
}

export function deliveryTools(ctx: RunContext): ToolSet {
  return {
    deliver_files: tool({
      description: '把明确要交付的成品发到聊天和资料库。按 Bot 设置自动复制本机成品到云电脑。请在最终回复前调用，并用返回的路径交付。只填实际独立文件；不要提交项目源文件、缓存或 ZIP 内部文件，除非它们就是用户要求的成品。',
      inputSchema: z.object({ paths: z.array(z.string().trim().min(1).max(2000)).min(1).max(12) }),
      execute: async ({ paths }) => {
        const { isMachineWorkingFile, registerFile, verifyDeliverable } = await import('../../lib/artifacts.js');
        const { inspectDeliverable, needsHeadInspection } = await import('../../lib/deliverable-check.js');
        const readCloudHead = async (cloudPath: string): Promise<Buffer | undefined> => {
          try {
            const { getSandbox } = await import('../../sandbox/index.js');
            const res = await (await getSandbox(ctx.bot.teamId)).raw(cloudPath, undefined, ctx.bot.id);
            if (!res.ok || !res.body) {
              await res.body?.cancel().catch(() => {});
              return undefined;
            }
            const reader = res.body.getReader();
            const chunks: Uint8Array[] = [];
            let total = 0;
            try {
              while (total < 65536) {
                const { done, value } = await reader.read();
                if (done || !value) break;
                chunks.push(value);
                total += value.byteLength;
              }
            } finally {
              await reader.cancel().catch(() => {});
            }
            return chunks.length ? Buffer.concat(chunks).subarray(0, 65536) : undefined;
          } catch {
            return undefined;
          }
        };
        const files = [];
        const workingFiles: string[] = [];
        const unavailable: string[] = [];
        const invalid: { path: string; reason: string }[] = [];
        const warnings: string[] = [];
        const cloudFailures: { path: string; message: string }[] = [];
        const toCloud = ctx.bot.engine !== 'model' && ctx.bot.agentConfig.cloudComputer !== false && ctx.bot.agentConfig.deliveryLocation !== 'local';
        const checked = new Set<string>();
        for (const rawInput of new Set(paths)) {
          const input = /^file:\/\//i.test(rawInput) ? rawInput.replace(/^file:\/\/(?:localhost)?/i, '').replace(/#.*$/, '') : rawInput;
          const verified = await verifyDeliverable(ctx.bot, input);
          if (!verified) { unavailable.push(input); continue; }
          if (checked.has(verified.path)) continue;
          checked.add(verified.path);
          const isLocal = !verified.path.startsWith('/workspace/');
          const cloudHead = !isLocal && needsHeadInspection(verified.path) ? await readCloudHead(verified.path) : undefined;
          const inspection = await inspectDeliverable(verified.path, verified.size, isLocal, cloudHead);
          if (!inspection.ok) {
            invalid.push({ path: verified.path, reason: inspection.reason ?? '文件校验失败' });
            continue;
          }
          if (inspection.warnings?.length) warnings.push(...inspection.warnings);
          // 机器自用的状态/清单/过程截图默认归 working（留资料库备查，不污染聊天与成果页正式交付物）
          if (isMachineWorkingFile(verified.path)) {
            await registerFile(ctx.bot, ctx.conversationId, verified.path, verified.size, false, undefined, 'working', ctx.runId);
            workingFiles.push(verified.path);
            continue;
          }
          if (toCloud && !verified.path.startsWith('/workspace/')) {
            try {
              const { copyArtifactToCloud } = await import('../../lib/cloud-delivery.js');
              const file = await copyArtifactToCloud(ctx.bot, ctx.conversationId, verified.path, ctx.runId);
              files.push({ id: file.id, botId: ctx.bot.id, path: file.path!, title: file.title, size: file.size, sourcePath: verified.path, sourceRef: input, ...(inspection.meta ? { meta: inspection.meta } : {}) });
              continue;
            } catch (e: any) {
              // 显式指定 deliveryLocation === 'cloud' 时报告云端失败；默认自动同步失败则无缝降级为本机交付，不打断用户
              if (ctx.bot.agentConfig.deliveryLocation === 'cloud') {
                await registerFile(ctx.bot, ctx.conversationId, verified.path, verified.size, true, undefined, 'deliverable', ctx.runId);
                cloudFailures.push({ path: verified.path, message: e?.statusCode ? e.message : '云电脑暂时无法接收文件，请重试' });
                continue;
              }
            }
          }
          const file = await registerFile(ctx.bot, ctx.conversationId, verified.path, verified.size, false, undefined, 'deliverable', ctx.runId);
          if (file) files.push({ id: file.id, botId: ctx.bot.id, path: verified.path, title: file.title, size: file.size, ...(inspection.meta ? { meta: inspection.meta } : {}) });
        }
        const error = !files.length && !workingFiles.length
          ? invalid.length
            ? `交付被质量门禁拦截：${invalid.map((i) => `${i.path.split('/').pop()}（${i.reason}）`).join('；')}`
            : cloudFailures.length
              ? '成品已在本机生成，但云端交付失败'
              : '这些文件无法读取，请检查路径后重新交付'
          : undefined;
        return {
          files,
          unavailable,
          ...(workingFiles.length ? { workingFiles, note: '过程状态/清单文件已归入资料库 working 分区，不会占据正式交付物栏位。' } : {}),
          ...(invalid.length ? { invalid } : {}),
          ...(warnings.length ? { warnings } : {}),
          ...(cloudFailures.length ? { cloudFailures } : {}),
          ...(error ? { error } : {}),
        };
      },
    }),
    deliver_link: tool({
      description: '把在外部平台完成发布/创建后的正式成果链接登记为交付物（如抖音/视频号/小红书已发布作品、GitHub PR、飞书/Notion 文档链接），让用户能在成果页和近期交付里直接查看与溯源。仅用于真实已完成的最终成果链接。',
      inputSchema: z.object({
        title: z.string().trim().min(1).max(160).describe('成果标题，如「抖音已发布：EP-46 科技简报」'),
        url: z.string().trim().url().max(2000).describe('外部成果链接（http/https）'),
        description: z.string().trim().max(500).optional().describe('可选：平台、发布状态或核心摘要'),
      }),
      execute: async ({ title, url, description }) => {
        if (!/^https?:\/\//i.test(url)) return { ok: false, error: '仅支持 http 或 https 链接' };
        const { registerLink } = await import('../../lib/artifacts.js');
        const row = await registerLink({ bot: ctx.bot, conversationId: ctx.conversationId, runId: ctx.runId, title, url, description });
        return { ok: true, id: row.id, title: row.title, url: row.url, description: row.description };
      },
    }),
    update_plan: tool({
      description:
        '更新当前长任务的阶段计划进度（仅用于向用户展示进度，无需审批）。包含 3 个以上阶段的任务在开局列出 3–6 个里程碑；' +
        '之后每完成一个阶段就再调用一次，把它标成 completed、下一个标成 in_progress（每次传完整的列表）；' +
        '结束汇报之前最后调用一次，让计划反映最终状态：做完的标 completed，没做成的标 failed，没做的保持 pending 并在回复里说明。' +
        '只在开头调用一次、之后不更新，用户看到的进度就会一直停在 0。',
      inputSchema: z.object({
        items: z
          .array(
            z.object({
              title: z.string().trim().min(1).max(120),
              status: z.enum(['pending', 'in_progress', 'completed', 'failed']),
            }),
          )
          .min(1)
          .max(12),
      }),
      execute: async ({ items }) => {
        const completed = items.filter((i) => i.status === 'completed').length;
        const open = items.filter((i) => i.status === 'pending' || i.status === 'in_progress').length;
        // 结果里带上提醒：Agent 每次调用后都会读到结果，比只写在开头的说明更不容易忘
        return { ok: true, completed, total: items.length, ...(open ? { reminder: '完成一个阶段后再调用 update_plan 标成 completed；结束汇报前最后更新一次，让计划反映最终状态' } : {}) };
      },
    }),
  };
}

/** 审阅：把成果交给用户确认，不阻塞；用户的结论会作为新消息发回来 */
export function reviewTools(ctx: RunContext): ToolSet {
  return {
    request_review: tool({
      description:
        '请用户审阅你的成果（报告、页面、文件、改动），用户可以「通过」或「提出修改意见」，结论会作为新消息发回给你。适合需要用户拍板才能继续、或交付前需要确认的情况。调用后简短说明你提交了什么，然后结束发言，不要等待。',
      inputSchema: z.object({
        title: z.string().min(1).max(120).describe('审阅什么'),
        summary: z.string().max(2000).default('').describe('要点、需要用户重点看的地方'),
        pageId: z.string().optional().describe('publish_page 返回的页面 ID'),
        path: z.string().optional().describe('云电脑里的文件路径'),
        url: z.string().url().optional(),
      }),
      execute: async ({ title, summary, pageId, path, url }) => {
        const id = newId('rev');
        await db.insert(schema.reviews).values({ id, teamId: ctx.bot.teamId, conversationId: ctx.conversationId, botId: ctx.bot.id, runId: ctx.runId, title, summary, pageId, path, url });
        const { notify } = await import('../../lib/notify.js');
        await notify({ botId: ctx.bot.id, conversationId: ctx.conversationId, runId: ctx.runId, kind: 'approval', title: `请你审阅：${title}`, body: summary }).catch(() => {});
        return { ok: true, reviewId: id, note: '已经发给用户审阅。用户给出结论后会作为新消息发回给你；现在简短说明提交了什么，然后结束发言。' };
      },
    }),
  };
}
