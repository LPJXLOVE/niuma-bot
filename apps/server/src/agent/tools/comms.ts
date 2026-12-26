import { tool, type ToolSet } from 'ai';
import { z } from 'zod';
import { audit } from '../../lib/audit.js';
import type { RunContext } from '../approval.js';

/** 图片生成：按 Bot 配置的图片模型生成或编辑图片 */
export function imageTools(ctx: RunContext): ToolSet {
  return {
    generate_image: tool({
      description:
        '按文字描述生成一张图片（插画、海报、封面、示意图、头像、产品图…），保存到 /workspace/images 并显示在对话里。描述要具体：主体、风格、构图、色调、画面里的文字（尽量用短文字）。需要改动已有图片或保持风格一致时，用 referenceImages 传入工作区里的图片路径（服务商要支持图片编辑）。图片被安全策略拦截时换一个描述，不要原样重试。生成要花钱，一次只生成需要的张数。生成失败或结果不对时如实告诉用户，不要自己改用别的在线图片服务或网站（会把提示词发给第三方，也绕过团队的计费和每日上限）。',
      inputSchema: z.object({
        description: z.string().min(2).max(4000).describe('要生成的图片的详细描述'),
        aspectRatio: z.enum(['1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3']).optional().describe('宽高比，默认 1:1；封面用 16:9 或 3:4，手机竖屏用 9:16'),
        referenceImages: z.array(z.string()).max(4).optional().describe('参考图在云电脑工作区里的路径'),
        name: z.string().max(60).optional().describe('文件名（不含扩展名），默认取描述开头'),
      }),
      execute: async ({ description, aspectRatio, referenceImages, name }) => {
        const { assertImageQuota, generateImage, imagesLast24h, recordImage, resolveImageTarget } = await import('../../lib/image-gen.js');
        const { registerFile } = await import('../../lib/artifacts.js');
        try {
          const target = await resolveImageTarget(ctx.bot);
          if (!target) return { error: '这个 Bot 还没有选图片模型（或选的服务商已被删除）。告诉用户到 Bot 设置里选「图片模型」。' };
          await assertImageQuota(ctx.bot.teamId);
          // 先确定存到哪里、参考图读不读得到，再花钱生成（没有云电脑时存本机工作目录）
          const { botWorkspace } = await import('../../lib/workspace.js');
          const ws = await botWorkspace(ctx.bot, ctx.userId);
          const reference: { data: Buffer; mime: string; name: string }[] = [];
          for (const path of referenceImages ?? []) {
            const data = await ws.readBytes(path);
            if (!data) return { error: `读不到参考图 ${path}（要写工作区里的路径）` };
            if (data.length > 12_000_000) return { error: `参考图 ${path} 太大（上限 12MB）` };
            reference.push({ data, mime: /\.jpe?g$/i.test(path) ? 'image/jpeg' : /\.webp$/i.test(path) ? 'image/webp' : 'image/png', name: path.split('/').pop() || 'ref.png' });
          }
          const img = await generateImage(target, { prompt: description, aspectRatio, reference });
          const slug = (name || description).replace(/[\s/\\:*?"<>|]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'image';
          const dest = ws.at(`images/${slug}-${Date.now().toString(36)}.${img.ext}`);
          const written = await ws.write({ path: dest, content: img.bytes.toString('base64'), encoding: 'base64' });
          const path = ws.kind === 'cloud' ? dest : written.path;
          await registerFile(ctx.bot, ctx.conversationId, path, img.bytes.length, false, undefined, 'deliverable');
          await recordImage(ctx.bot.teamId, { botId: ctx.bot.id, runId: ctx.runId, model: img.model, costUsd: img.costUsd });
          await audit({ teamId: ctx.bot.teamId, actor: { type: 'bot', id: ctx.bot.id, name: ctx.bot.name }, action: 'image.generate', target: { type: 'bot', id: ctx.bot.id }, summary: `生成图片「${description.slice(0, 40)}」（${img.model}）`, detail: { runId: ctx.runId } }).catch(() => {});
          return { ok: true, path, size: img.bytes.length, model: img.model, last24h: await imagesLast24h(ctx.bot.teamId), note: '图片已保存并显示在对话里。需要发给用户时可以用 deliver_files，或者在回复里写出这个路径。如果图片有问题，如实告诉用户；不要改用别的在线图片服务。' };
        } catch (e: any) {
          return { error: `${e.message}（如实告诉用户这个错误；不要改用别的在线图片服务或网站生成）` };
        }
      },
    }),
  };
}

/** 邮件：用团队邮箱发信（每封都先弹审批卡片，相当于草稿） */
export function emailTools(ctx: RunContext): ToolSet {
  return {
    send_email: tool({
      description:
        '用团队的邮箱发一封邮件（发件人是你的专属地址）。发出前用户会看到草稿并确认。回复这个对话里收到的邮件时设 reply=true，收件人和主题可以不填（自动接上原邮件）。正文用纯文本，写清楚、礼貌、简短。',
      inputSchema: z.object({
        to: z.string().optional().describe('收件人，多个用逗号分隔；reply=true 时可不填'),
        cc: z.string().optional(),
        subject: z.string().optional().describe('主题；reply=true 时可不填'),
        body: z.string().min(1).describe('正文（纯文本）'),
        reply: z.boolean().optional().describe('回复这个对话里收到的邮件'),
      }),
      execute: async (input) => {
        if (!input.reply && !input.to) return { error: '请填写收件人，或者设 reply=true 回复收到的邮件' };
        const { sendBotEmail } = await import('../../lib/bot-email.js');
        try {
          const r = await sendBotEmail(ctx.bot, ctx.conversationId, input);
          await audit({ teamId: ctx.bot.teamId, actor: { type: 'bot', id: ctx.bot.id, name: ctx.bot.name }, action: 'email.send', target: { type: 'conversation', id: ctx.conversationId }, summary: `发邮件给 ${r.to}：${r.subject}`, detail: { runId: ctx.runId, to: r.to, subject: r.subject } });
          return { sent: true, ...r };
        } catch (e: any) {
          return { error: `发送失败：${e?.message ?? e}` };
        }
      },
    }),
  };
}
