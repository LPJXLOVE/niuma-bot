import { z } from 'zod';
import type { FormValues, UserFormFields } from './user-form-fields.js';
import { formDefinitionError } from './user-form-fields.js';

/**
 * Claude Code 自带的向用户提问工具（AskUserQuestion）。
 *
 * 它在本机 Agent 里运行，权限请求走 Niuma Bot 的审批桥（approve）。以前桥把它当成一次普通的「允许 / 拒绝」，
 * 点了允许就原样放行、不带答案，模型收到的是「The user did not answer the questions」。
 * 现在把它转成对话里的表单，用户提交后把答案放进 updatedInput.answers 交回（已用真实的 Claude Code 验证过协议）。
 */
export const ASK_USER_QUESTION = 'AskUserQuestion';

const questionSchema = z.object({
  question: z.string().trim().min(1).max(1000),
  header: z.string().trim().max(120).optional(),
  multiSelect: z.boolean().optional(),
  options: z.array(z.object({ label: z.string().trim().min(1).max(120), description: z.string().trim().max(1000).optional() })).min(2).max(20),
});
const inputSchema = z.object({ questions: z.array(questionSchema).min(1).max(4) });

export interface AskQuestion { fieldId: string; question: string; multi: boolean }

/** 把 AskUserQuestion 的入参转成表单。入参不对（或问题重复）时返回给模型看的错误。 */
export function formFromQuestions(input: unknown): { form: UserFormFields; questions: AskQuestion[] } | { error: string } {
  const parsed = inputSchema.safeParse(input);
  if (!parsed.success) return { error: 'AskUserQuestion 的参数不对：需要 1–4 个问题，每个问题 2 个以上选项。请改正后重试。' };
  const list = parsed.data.questions;
  if (new Set(list.map((q) => q.question)).size !== list.length) return { error: '几个问题的文字不能完全相同，请改正后重试。' };
  const questions: AskQuestion[] = [];
  const fields: UserFormFields['fields'] = list.map((q, index) => {
    const id = `q${index + 1}`;
    const multi = !!q.multiSelect;
    questions.push({ fieldId: id, question: q.question, multi });
    const base = {
      id, label: q.question, required: true, ...(q.header ? { hint: q.header } : {}),
      // Claude Code 的提问界面总带一个「其他」，让用户自己写答案
      allowOther: true,
      options: q.options.map((o) => ({ value: o.label, label: o.label, ...(o.description ? { description: o.description } : {}) })),
    };
    return multi ? { ...base, type: 'multiselect' as const } : { ...base, type: 'select' as const };
  });
  const form: UserFormFields = { title: list.length === 1 && list[0].header ? list[0].header : '需要你的选择', fields };
  const error = formDefinitionError(form);
  return error ? { error } : { form, questions };
}

/** 表单提交的值 → AskUserQuestion 的 answers（问题文字 → 选的选项；多选用「, 」连接；「其他」就是用户写的文字） */
export function answersFromValues(questions: AskQuestion[], values: FormValues): Record<string, string> {
  const answers: Record<string, string> = {};
  for (const q of questions) {
    const v = values[q.fieldId];
    const text = Array.isArray(v) ? v.join(', ') : typeof v === 'string' ? v : '';
    if (text) answers[q.question] = text;
  }
  return answers;
}
