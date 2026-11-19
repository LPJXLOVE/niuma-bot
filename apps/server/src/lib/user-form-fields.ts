import { z } from 'zod';

export const USER_FORM_TOOL = 'request_user_form';

const label = z.string().trim().min(1).max(120);
const option = z.object({ value: label, label });
const fieldBase = { id: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,47}$/), label, required: z.boolean().optional() };
// 这类信息应通过保险箱或接管来提供。
const credentials = /password|passphrase|api[ _-]?key|(?:access|refresh|auth|session|bearer)[ _-]?token|private[ _-]?key|cvv|cvc|credit[ _-]?card|验证码|密码|密钥|银行卡|信用卡/i;

export const userFormSchema = z.object({
  title: label,
  description: z.string().trim().max(500).optional(),
  fields: z.array(z.discriminatedUnion('type', [
    z.object({ ...fieldBase, type: z.literal('text'), defaultValue: z.string().max(300).optional() }),
    z.object({ ...fieldBase, type: z.literal('textarea'), defaultValue: z.string().max(2000).optional() }),
    z.object({ ...fieldBase, type: z.literal('select'), options: z.array(option).min(2).max(20), defaultValue: label.optional() }),
    z.object({ ...fieldBase, type: z.literal('checkbox'), defaultValue: z.boolean().optional() }),
  ])).min(1).max(8),
});

export type UserFormFields = z.infer<typeof userFormSchema>;
export type FormValues = Record<string, string | boolean>;

export function formDefinitionError(form: UserFormFields): string | undefined {
  if ([form.title, form.description ?? '', ...form.fields.flatMap((field) => [field.id, field.label])].some((text) => credentials.test(text))) {
    return '请通过保险箱或云电脑接管获取凭据。';
  }
  if (new Set(form.fields.map((field) => field.id)).size !== form.fields.length) return '表单字段编号不能重复。';
  for (const field of form.fields) {
    if (field.type !== 'select') continue;
    const choices = new Set(field.options.map((choice) => choice.value));
    if (choices.size !== field.options.length) return `「${field.label}」的选项值不能重复。`;
    if (field.defaultValue !== undefined && !choices.has(field.defaultValue)) return `「${field.label}」的默认值不在选项中。`;
  }
}

export function validateFormValues(form: UserFormFields, values: FormValues) {
  const errors: Record<string, string> = Object.create(null);
  const normalized: FormValues = Object.create(null);
  for (const field of form.fields) {
    const value = Object.hasOwn(values, field.id) ? values[field.id] : undefined;
    if (field.type === 'checkbox') {
      if (value !== undefined && typeof value !== 'boolean') errors[field.id] = '请使用复选框。';
      else if (field.required && value !== true) errors[field.id] = '请勾选此项。';
      else if (typeof value === 'boolean') normalized[field.id] = value;
      continue;
    }
    if (value !== undefined && typeof value !== 'string') { errors[field.id] = '请填写文字。'; continue; }
    const text = value?.trim() ?? '';
    if (!text) {
      if (field.required) errors[field.id] = '请填写此项。';
      continue;
    }
    if (field.type === 'select' && !field.options.some((option) => option.value === text)) errors[field.id] = '请选择列表中的选项。';
    else if (text.length > (field.type === 'textarea' ? 2000 : 300)) errors[field.id] = '填写的内容太长。';
    else normalized[field.id] = text;
  }
  return { errors, values: normalized };
}
