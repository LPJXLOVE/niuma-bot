import { z } from 'zod';
import { getEngineCapabilities } from '../agent/adapters/types.js';
import type { FormValues, UserFormFields } from './user-form-fields.js';
import { formDefinitionError } from './user-form-fields.js';

/**
 * 向用户提问：统一的问题格式 + 每个引擎一个很薄的翻译。
 *
 * 各引擎提问的格式不同，内容其实是一回事（标题、问题、带说明的选项、单选或多选、能不能自己写），
 * 所以统一格式就用表单字段（lib/user-form-fields.ts）：
 *
 *   引擎原生的提问 --适配器.normalize--> 统一的问题 --buildForm--> 对话里的表单
 *   用户提交的值 --answersFromValues--> 答案 --describeAnswers--> 按引擎要的方式交回
 *
 * 新增一个引擎要回答三件事：它的提问长什么样（写一个 normalize）、答案怎么交回去（审批接口返回 answers 和 text，
 * 由桥或钩子决定怎么用）、在 ENGINE_CAPABILITIES 里声明 question。编排层和网页都不用动。
 *
 * 目前接了两个：
 * - Claude Code 的 AskUserQuestion：审批桥（approve）收到权限请求，答案放进 updatedInput.answers。
 * - Antigravity 的 ask_question：PreToolUse 钩子收到调用，拒绝它并把答案写在拒绝理由里（实测模型能拿到并据此继续）。
 * Codex、DeepSeek Harness、通用 ACP 没有原生提问工具：通过 MCP 桥提供 request_user_form（见 cloud-tools.ts）。
 */

/** 统一的问题 */
export interface NormalizedQuestion {
  question: string;
  header?: string;
  multi: boolean;
  /** 没有选项就是自由文字回答 */
  options: { label: string; description?: string }[];
}

export interface AskQuestion { fieldId: string; question: string; multi: boolean }

export interface QuestionAdapter {
  /** 引擎里这个提问工具的名字 */
  tool: string;
  /** 引擎原生的入参 → 统一的问题；入参不对时返回给模型看的错误 */
  normalize(input: unknown): NormalizedQuestion[] | { error: string };
}

const text = (max: number) => z.string().trim().max(max);

// ---------- Claude Code：AskUserQuestion ----------
const claudeSchema = z.object({
  questions: z.array(z.object({
    question: text(1000).min(1),
    header: text(120).optional(),
    multiSelect: z.boolean().optional(),
    options: z.array(z.object({ label: text(120).min(1), description: text(1000).optional() })).min(2).max(20),
  })).min(1).max(4),
});

const claude: QuestionAdapter = {
  tool: 'AskUserQuestion',
  normalize(input) {
    const parsed = claudeSchema.safeParse(input);
    if (!parsed.success) return { error: 'AskUserQuestion 的参数不对：需要 1–4 个问题，每个问题 2 个以上选项。请改正后重试。' };
    return parsed.data.questions.map((q) => ({ question: q.question, header: q.header, multi: !!q.multiSelect, options: q.options.map((o) => ({ label: o.label, description: o.description || undefined })) }));
  },
};

// ---------- Antigravity：ask_question ----------
// 实测的入参：{ questions: [{ question, options: ['红色', '蓝色'], is_multi_select: false }] }。选项是字符串，也兼容 { label, description }
const agyOption = z.union([text(120).min(1).transform((label) => ({ label, description: undefined as string | undefined })), z.object({ label: text(120).min(1), description: text(1000).optional() })]);
const agySchema = z.object({
  questions: z.array(z.object({
    question: text(1000).min(1),
    header: text(120).optional(),
    options: z.array(agyOption).max(20).optional(),
    is_multi_select: z.boolean().optional(),
    isMultiSelect: z.boolean().optional(),
    multiSelect: z.boolean().optional(),
  })).min(1).max(4),
});

const antigravity: QuestionAdapter = {
  tool: 'ask_question',
  normalize(input) {
    const parsed = agySchema.safeParse(input);
    if (!parsed.success) return { error: 'ask_question 的参数不对：需要 1–4 个问题。请改正后重试。' };
    return parsed.data.questions.map((q) => {
      const options = (q.options ?? []).map((o) => ({ label: o.label, description: o.description || undefined }));
      // 只有一个选项没法选：当作自由文字
      return { question: q.question, header: q.header, multi: !!(q.is_multi_select ?? q.isMultiSelect ?? q.multiSelect), options: options.length >= 2 ? options : [] };
    });
  },
};

export const QUESTION_ADAPTERS: QuestionAdapter[] = [claude, antigravity];
export const questionAdapterFor = (tool: string) => QUESTION_ADAPTERS.find((a) => a.tool === tool);

/** 统一的问题 → 对话里的表单 */
export function buildForm(list: NormalizedQuestion[]): { form: UserFormFields; questions: AskQuestion[] } | { error: string } {
  if (new Set(list.map((q) => q.question)).size !== list.length) return { error: '几个问题的文字不能完全相同，请改正后重试。' };
  const questions: AskQuestion[] = [];
  const fields: UserFormFields['fields'] = list.map((q, index) => {
    const id = `q${index + 1}`;
    questions.push({ fieldId: id, question: q.question, multi: q.multi });
    const base = { id, label: q.question, required: true, ...(q.header ? { hint: q.header } : {}) };
    if (!q.options.length) return { ...base, type: 'textarea' as const };
    const withOptions = {
      ...base,
      // 提问界面总带一个「其他」，让用户自己写答案
      allowOther: true,
      options: q.options.map((o) => ({ value: o.label, label: o.label, ...(o.description ? { description: o.description } : {}) })),
    };
    return q.multi ? { ...withOptions, type: 'multiselect' as const } : { ...withOptions, type: 'select' as const };
  });
  const form: UserFormFields = { title: list.length === 1 && list[0].header ? list[0].header : '需要你的选择', fields };
  const error = formDefinitionError(form);
  return error ? { error } : { form, questions };
}

/** 某个引擎的原生提问 → 表单 */
export function formFromQuestions(tool: string, input: unknown) {
  const adapter = questionAdapterFor(tool);
  if (!adapter) return { error: `没有适配 ${tool}` };
  const list = adapter.normalize(input);
  return 'error' in list ? list : buildForm(list);
}

/** 表单提交的值 → 答案（问题文字 → 选的选项；多选用「, 」连接；「其他」就是用户写的文字） */
export function answersFromValues(questions: AskQuestion[], values: FormValues): Record<string, string> {
  const answers: Record<string, string> = {};
  for (const q of questions) {
    const v = values[q.fieldId];
    const t = Array.isArray(v) ? v.join(', ') : typeof v === 'string' ? v : '';
    if (t) answers[q.question] = t;
  }
  return answers;
}

/** 答案写成一段话：给只能通过文字拿到结果的引擎（Antigravity 的钩子把它放进拒绝理由里） */
export function describeAnswers(answers: Record<string, string>): string {
  const lines = Object.entries(answers).map(([q, a]) => `「${q}」→ ${a}`);
  return `用户已经回答了你的提问：${lines.join('；')}。`;
}

/** 声明了原生提问工具的引擎都必须有适配器，反过来也一样（测试用） */
export function declaredNativeTools(engines: readonly string[]): string[] {
  return engines.flatMap((e) => { const q = getEngineCapabilities(e).question; return q.via === 'native' && q.tool ? [q.tool] : []; });
}
