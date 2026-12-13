import { tool, type ToolSet } from 'ai';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { db, schema } from '../../db/index.js';
import { audit } from '../../lib/audit.js';
import { newId } from '../../lib/id.js';
import { listFiles, readSkillFile, skillDir } from '../../lib/skill-files.js';
import { lintMessage, lintSkill } from '../../lib/skill-lint.js';
import { recordHistory } from '../../lib/skills.js';
import type { RunContext } from '../approval.js';

export function skillTools(ctx: RunContext, skillNames: string[]): ToolSet {
  if (!skillNames.length) return {};
  const copied = new Set<string>();
  return {
    use_skill: tool({
      description: '加载一个技能的完整操作说明。当任务与某个技能匹配时，先调用它再按说明执行。',
      inputSchema: z.object({ name: z.enum(skillNames as [string, ...string[]]) }),
      execute: async ({ name }) => {
        const [s] = await db.select().from(schema.skills).where(and(eq(schema.skills.botId, ctx.bot.id), eq(schema.skills.name, name)));
        if (!s) return { error: '技能不存在' };
        const files = await listFiles(skillDir(s.id));
        if (!files.length) return { name: s.name, instructions: s.content };
        // 附带文件放进工作区（每次运行只放一次）：有云电脑放云电脑，没有时放本机工作目录
        const { botWorkspace } = await import('../../lib/workspace.js');
        const ws = await botWorkspace(ctx.bot, ctx.userId);
        const dir = ws.at(`skills/${s.name}`);
        let note = ws.kind === 'cloud'
          ? `这个技能附带 ${files.length} 个文件，放在云电脑 ${dir}/ 下，可以用工具读取或运行。`
          : `这个技能附带 ${files.length} 个文件，放在 ${dir}/ 下，可以用 read_file 读取（现在没有云电脑，脚本不能运行）。`;
        if (!copied.has(s.id)) {
          try {
            for (const f of files) {
              const data = await readSkillFile(skillDir(s.id), f.path);
              if (data) await ws.write({ path: `${dir}/${f.path}`, content: data.toString('base64'), encoding: 'base64' });
            }
            copied.add(s.id);
          } catch (e: any) {
            note = `这个技能附带 ${files.length} 个文件，但复制到工作区失败了（${e?.message ?? e}）。`;
          }
        }
        return { name: s.name, instructions: s.content, files, note };
      },
    }),
  };
}

/** 在对话里保存技能：用户说「把刚才的流程存成技能」时用 */
export function skillSaveTools(ctx: RunContext): ToolSet {
  return {
    save_skill: tool({
      description:
        '把一套可复用的做事流程保存成技能（同名会覆盖更新）。用户让你“记住这个流程 / 存成技能 / 以后都这么做”时使用。content 用 Markdown 写清楚：什么时候用、需要什么输入和权限、按顺序的步骤、怎么检查结果、返回什么、哪些步骤要先征求同意、出错或缺数据时怎么办。',
      inputSchema: z.object({
        name: z.string().min(1).max(40).describe('简短的名字，例如“周报汇总”'),
        description: z.string().min(1).max(200).describe('一句话说明什么时候用'),
        content: z.string().min(20),
      }),
      execute: async ({ name: raw, description, content }) => {
        // 和设置页的规则一致：用于 /名字 调用，只能有字母、数字、下划线、短横线或中文
        const name = raw.trim().replace(/[^a-zA-Z0-9_\-一-龥]+/g, '-').replace(/^-+|-+$/g, '');
        if (!name) return { error: '技能名只能包含字母、数字、下划线、短横线或中文' };
        const [old] = await db.select().from(schema.skills).where(and(eq(schema.skills.botId, ctx.bot.id), eq(schema.skills.name, name.trim())));
        if (old) {
          await recordHistory(old.id, old, { content, description }, ctx.bot.name);
          await db.update(schema.skills).set({ description, content }).where(eq(schema.skills.id, old.id));
        }
        else await db.insert(schema.skills).values({ id: newId('skill'), botId: ctx.bot.id, name: name.trim(), description, content });
        await audit({ teamId: ctx.bot.teamId, actor: { type: 'bot', id: ctx.bot.id, name: ctx.bot.name }, action: old ? 'skill.update' : 'skill.create', target: { type: 'skill', id: old?.id ?? name }, summary: `${old ? '更新' : '保存'}技能「${name}」`, detail: { runId: ctx.runId } });
        // 要求确认、却没写怎么算确认：告诉 Bot，让它补上再存一次（只提示，已经保存了）
        const check = lintMessage(lintSkill(content));
        return { ok: true, updated: !!old, note: `技能「${name}」已${old ? '更新' : '保存'}，以后可以用 /${name.trim()} 调用`, ...(check ? { check: `${check}\n可以补上后用 save_skill 再保存一次（同名会覆盖）。` } : {}) };
      },
    }),
  };
}

/** 在对话里安装技能：写进技能库，设置页才看得到、管得了 */
export function skillInstallTools(ctx: RunContext): ToolSet {
  return {
    install_skill: tool({
      description:
        '安装一个技能到你的技能库（设置页「技能」里能看到、可管理）。用户让你“安装 xxx 技能 / skill”时必须用它，不要自己跑 `npx skills add`、git clone 或手动复制文件——那样装的技能不会出现在设置里。来源二选一：url = GitHub 链接（仓库、文件夹 tree 链接或 SKILL.md blob 链接，一个链接装一个技能，例如 https://github.com/owner/repo/tree/main/skills/技能名）；path = 云电脑里已有的技能目录（里面要有 SKILL.md）。同名技能默认覆盖更新。装好后下一次运行开始可以用 use_skill 加载或用 /名字 调用。',
      inputSchema: z.object({
        url: z.string().url().optional().describe('GitHub 链接'),
        path: z.string().optional().describe('云电脑里的技能目录，如 /workspace/.agents/skills/remotion-best-practices'),
        name: z.string().max(40).optional().describe('技能名，不填就用 SKILL.md 里的名字'),
        overwrite: z.boolean().default(true),
      }),
      execute: async ({ url, path, name, overwrite }) => {
        try {
          const { installSkill } = await import('../../lib/skill-install.js');
          const r = await installSkill(ctx.bot, { url, path }, { name, overwrite, by: ctx.bot.name });
          await audit({ teamId: ctx.bot.teamId, actor: { type: 'bot', id: ctx.bot.id, name: ctx.bot.name }, action: r.created ? 'skill.create' : 'skill.update', target: { type: 'skill', id: r.skill.id }, summary: `安装技能「${r.skill.name}」`, detail: { runId: ctx.runId } });
          return { ok: true, name: r.skill.name, created: r.created, files: r.files, warnings: r.warnings, note: `技能「${r.skill.name}」已安装到技能库${r.files ? `（附带 ${r.files} 个文件，使用时会放进云电脑 /workspace/skills/${r.skill.name}/）` : ''}。从下一次运行开始可以用 use_skill 加载，或用 /${r.skill.name} 调用；本次运行里请直接读它的 SKILL.md 内容使用。` };
        } catch (e: any) {
          return { error: e?.message ?? String(e) };
        }
      },
    }),
  };
}
