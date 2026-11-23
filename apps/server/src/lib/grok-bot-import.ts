import { z } from 'zod';
import { checkCron } from './cron.js';
import { TEMPLATE_FORMAT, templateSchema, type BotTemplate } from './templates.js';

const text = z.string().trim().nullish();
const namedBot = z.object({ name: z.string().trim().min(1), description: text, title: text });
const rosterBot = namedBot.extend({
  source: z.enum(['grok-bot-roster', 'grok-bot-public']),
});
const templateContents = z.object({
  memory: z.array(z.unknown()).nullish(),
  skills: z.array(z.unknown()).nullish(),
  routines: z.array(z.unknown()).nullish(),
  plugins: z.array(z.unknown()).nullish(),
});
const sharedView = namedBot.extend({
  ...templateContents.shape,
  shareId: z.string().trim().min(1),
  body: text,
});
const recipe = templateContents.extend({
  profile: namedBot.extend({ description: z.string().min(1) }),
  memory: z.array(z.unknown()),
  skills: z.array(z.unknown()),
  routines: z.array(z.unknown()),
  plugins: z.array(z.unknown()),
});
const source = z.union([recipe, rosterBot, sharedView, z.object({ view: sharedView, instructions: text })]);
const skillSchema = z.object({
  name: z.string().trim().min(1),
  description: text,
  content: z.string().refine((value) => value.trim().length > 0),
});
const pluginSchema = z.object({ name: z.string().trim().min(1).max(100) });
const memorySchema = z.object({ content: z.string().trim().min(1).max(4000) });
const routineSchema = z.object({ name: z.string().trim().min(1), description: text, content: text, cron: text, timezone: text });
const positive = (n: number, label: string) => n > 0 ? [`${n} 个${label}`] : [];

export function adaptGrokBot(payload: unknown): { template: BotTemplate; notes: string[] } | null {
  const parsed = source.safeParse(payload);
  if (!parsed.success) return null;
  const input = parsed.data;
  const bot = 'profile' in input ? { ...input, ...input.profile } : 'view' in input ? input.view : input;
  const role = ('instructions' in input ? input.instructions : null) ?? bot.description ?? ('body' in bot ? bot.body : null) ?? '';
  const notes: string[] = [];
  const skills: BotTemplate['skills'] = [];
  const routines: BotTemplate['routines'] = [];
  const memories: string[] = [];

  if ('source' in bot) {
    notes.push(bot.source === 'grok-bot-public'
      ? '已导入公开名称和简介，简介已填入角色说明。完整角色指令、技能、记忆和定时任务请通过模板文件导入。'
      : '已从 Grok Bot 本地名单迁移名称和角色说明。该名单没有技能、记忆或定时任务。');
  } else {
    const usedNames = new Set<string>();
    for (const raw of bot.skills ?? []) {
      const skill = skillSchema.safeParse(raw);
      if (!skill.success || skills.length >= 50) continue;
      const name = skill.data.name.replace(/[^a-zA-Z0-9_一-龥-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'skill';
      let uniqueName = name;
      for (let i = 2; usedNames.has(uniqueName); i++) uniqueName = `${name}-${i}`;
      usedNames.add(uniqueName);
      skills.push({ name: uniqueName, description: skill.data.description ?? '', content: skill.data.content });
    }
    for (const raw of bot.memory ?? []) {
      const memory = memorySchema.safeParse(raw);
      if (memory.success && memories.length < 200) memories.push(memory.data.content);
    }
    let drafts = 0;
    for (const raw of bot.routines ?? []) {
      const routine = routineSchema.safeParse(raw);
      if (!routine.success || routines.length >= 20) continue;
      const { name, description, content, cron, timezone } = routine.data;
      const prompt = [...new Set([description, content].filter(Boolean))].join('\n\n');
      if (!prompt) continue;
      let schedule = '';
      if (cron && timezone) {
        try {
          checkCron(cron, timezone);
          schedule = cron;
        } catch {
          // 保留任务说明，待用户在 Niuma Bot 中设定时间。
        }
      }
      if (!schedule) drafts++;
      routines.push({ name, prompt, triggerType: 'cron', cron: schedule, timezone: schedule && timezone ? timezone : 'Asia/Shanghai' });
    }
    if (drafts) notes.push(`${drafts} 个定时任务已保留说明，请在「定时任务」里设置触发方式和时间后再运行。`);
    const skipped = [
      ...positive((bot.skills?.length ?? 0) - skills.length, '技能'),
      ...positive((bot.memory?.length ?? 0) - memories.length, '记忆'),
      ...positive((bot.routines?.length ?? 0) - routines.length, '定时任务'),
    ];
    if (skipped.length) notes.push(`以下内容缺少有效数据或超过导入上限，已跳过：${skipped.join('、')}。`);
    if (bot.plugins?.length) {
      const pluginNames = bot.plugins.flatMap((raw) => {
        const plugin = pluginSchema.safeParse(raw);
        return plugin.success ? [plugin.data.name] : [];
      });
      const listed = pluginNames.length ? `（${pluginNames.slice(0, 10).join('、')}${pluginNames.length > 10 ? '等' : ''}）` : '';
      notes.push(`${bot.plugins.length} 个 Grok Bot 插件${listed}需在 Niuma Bot 里重新连接。`);
    }
    notes.push('请检查已导入的角色、技能和记忆，并重新配置所需的模型和密钥。');
  }
  if (bot.name.length > 60 || role.length > 20000) notes.push('名称或角色说明超过 Niuma Bot 长度上限，已截短。');

  const template = templateSchema.parse({
    format: TEMPLATE_FORMAT,
    version: 1,
    name: bot.name.slice(0, 60),
    summary: bot.title?.slice(0, 300),
    role: role.slice(0, 20000),
    approvalMode: 'ask',
    skills,
    routines,
    memories,
  });
  return { template, notes };
}
