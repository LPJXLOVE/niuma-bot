import assert from 'node:assert/strict';
import { it } from 'node:test';
import { chat, lastText, lastToolOutput, mockBot, newTeam, sleep, waitRun, type Client } from './helpers.js';

const definition = {
  title: '确认视频规格',
  fields: [
    // 单选默认允许填「其他」（4702658 起）；这里要测「不在选项里会被拒绝」，所以显式关掉
    { id: 'ratio', type: 'select', label: '视频比例', required: true, defaultValue: '9:16', allowOther: false, options: [{ value: '9:16', label: '竖屏' }, { value: '16:9', label: '横屏' }] },
    { id: 'duration', type: 'text', label: '目标时长', required: true },
  ],
};
const prompt = `调用工具 request_user_form ${JSON.stringify(definition)}`;

async function pendingForm(c: Client, id: string) {
  for (let attempt = 0; attempt < 60; attempt++) {
    const detail = await c.ok('GET', `/api/conversations/${id}`);
    if (detail.userForms?.[0]?.status === 'pending') {
      assert.equal(detail.activeRun.status, 'waiting_approval');
      assert.deepEqual(detail.pendingApprovals, []);
      return detail.userForms[0];
    }
    await sleep(150);
  }
  assert.fail('没有收到等待填写的表单');
}

it('视频表单跟随同一个任务，校验失败可重试，并发提交只接受一次', async () => {
  const { c } = await newTeam('聊天表单');
  const bot = await mockBot(c, { name: '视频剪辑', approvalMode: 'ask' });
  const run = await chat(c, bot.id, prompt);
  const form = await pendingForm(c, run.conversationId);
  assert.equal(form.runId, run.runId);
  assert.deepEqual(form.fields, definition.fields);
  assert.ok(Date.parse(form.createdAt) > 0);
  assert.ok(Date.parse(form.expiresAt) > Date.parse(form.createdAt));

  // /api/inbox 将待填表单归入独立 forms 区块，绝不混入 approvals；模型 Bot 也会发通知
  const inbox = await c.ok<any>('GET', '/api/inbox');
  assert.equal(inbox.approvals.length, 0);
  assert.equal(inbox.forms.length, 1);
  assert.equal(inbox.forms[0].id, form.id);
  assert.equal(inbox.counts.forms, 1);
  const notifs = await c.ok<any[]>('GET', '/api/notifications');
  assert.ok(notifs.some((n) => n.conversationId === run.conversationId && /确认视频规格/.test(n.title)), '云端模型弹表单也应发送通知');

  const { c: other } = await newTeam('其他团队的表单');
  const submit = `/api/user-forms/${form.id}/submit`;
  assert.equal((await other.post(submit, { values: {} })).status, 404);
  assert.equal((await c.post(`/api/approvals/${form.id}`, { decision: 'approve' })).status, 400);

  const invalid = await c.post(submit, { values: { ratio: '4:3', duration: '  ' } });
  assert.equal(invalid.status, 422);
  assert.deepEqual(Object.keys(invalid.json.fields).sort(), ['duration', 'ratio']);
  assert.equal((await pendingForm(c, run.conversationId)).id, form.id);

  const [first, second] = await Promise.all([
    c.ok('POST', submit, { values: { ratio: '9:16', duration: '30 秒' } }),
    c.ok('POST', submit, { values: { ratio: '16:9', duration: '60 秒' } }),
  ]);
  assert.equal(first.status, 'approved');
  assert.deepEqual(second.values, first.values);

  const finished = await waitRun(c, run.conversationId);
  assert.equal(finished.userForms.length, 1);
  assert.deepEqual(finished.userForms[0].values, first.values);
  assert.deepEqual(lastToolOutput(finished).values, first.values);
  assert.match(lastText(finished), /工具执行完毕/);
  assert.equal(finished.messages.filter((m: any) => m.role === 'user').length, 1);

  await c.ok('POST', `/api/conversations/${run.conversationId}/regenerate`);
  const secondForm = await pendingForm(c, run.conversationId);
  assert.notEqual(secondForm.id, form.id);
  const current = await c.ok('GET', `/api/conversations/${run.conversationId}`);
  await c.ok('POST', `/api/runs/${current.activeRun.id}/cancel`);
  const cancelled = await waitRun(c, run.conversationId);
  assert.deepEqual(cancelled.userForms.map((item: any) => item.status), ['denied']);
  assert.equal((await c.post(`/api/user-forms/${cancelled.userForms[0].id}/submit`, { values: first.values })).status, 409);

  // 跳过（dismiss）待填表单：不强停整次运行，Bot 收到跳过说明后正常收尾，且收件箱归零
  const skipRun = await chat(c, bot.id, prompt);
  const skipForm = await pendingForm(c, skipRun.conversationId);
  const dismissed = await c.ok<any>('POST', `/api/user-forms/${skipForm.id}/dismiss`, { reason: '按默认参数直接跑' });
  assert.equal(dismissed.status, 'denied');
  const skipFinished = await waitRun(c, skipRun.conversationId);
  assert.equal(lastToolOutput(skipFinished).skipped, true);
  assert.match(lastToolOutput(skipFinished).note, /跳过/);
  const inboxAfter = await c.ok<any>('GET', '/api/inbox');
  assert.equal(inboxAfter.forms.length, 0);
});

it('单选默认接受「其他」（不在选项里的文字）；allowOther: false 时只接受选项', async () => {
  const { validateFormValues } = await import('../src/lib/user-form-fields.js');
  const field = { id: 'ratio', type: 'select' as const, label: '视频比例', required: true, options: [{ value: '9:16', label: '竖屏' }, { value: '16:9', label: '横屏' }] };
  const open = validateFormValues({ title: '规格', fields: [field] }, { ratio: ' 4:3 ' });
  assert.deepEqual(Object.keys(open.errors), []);
  assert.equal(open.values.ratio, '4:3');
  const strict = validateFormValues({ title: '规格', fields: [{ ...field, allowOther: false }] }, { ratio: '4:3' });
  assert.deepEqual(Object.keys(strict.errors), ['ratio']);
});
