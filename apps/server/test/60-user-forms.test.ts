import assert from 'node:assert/strict';
import { it } from 'node:test';
import { chat, lastText, lastToolOutput, mockBot, newTeam, sleep, waitRun, type Client } from './helpers.js';

const definition = {
  title: '确认视频规格',
  fields: [
    { id: 'ratio', type: 'select', label: '视频比例', required: true, defaultValue: '9:16', options: [{ value: '9:16', label: '竖屏' }, { value: '16:9', label: '横屏' }] },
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
  assert.notEqual((await pendingForm(c, run.conversationId)).id, form.id);
  const current = await c.ok('GET', `/api/conversations/${run.conversationId}`);
  await c.ok('POST', `/api/runs/${current.activeRun.id}/cancel`);
  const cancelled = await waitRun(c, run.conversationId);
  assert.deepEqual(cancelled.userForms.map((item: any) => item.status), ['denied']);
  assert.equal((await c.post(`/api/user-forms/${cancelled.userForms[0].id}/submit`, { values: first.values })).status, 409);
});
