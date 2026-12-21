import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { chat, Client, mockBot, newTeam, sleep, waitRun } from './helpers.js';

const text = (m: any) => {
  const c = m.content.content;
  if (typeof c === 'string') return c;
  return c.filter((p: any) => p.type === 'text').map((p: any) => p.text).join('') || JSON.stringify(c);
};
async function until(c: Client, id: string, ok: (d: any) => boolean, ms = 30_000) {
  const end = Date.now() + ms;
  let d: any;
  while (Date.now() < end) {
    d = await c.ok<any>('GET', `/api/conversations/${id}`);
    if (ok(d)) return d;
    await sleep(300);
  }
  return d;
}
const toolOut = (d: any, name: string) => {
  for (const m of d.messages) if (m.role === 'tool') for (const p of m.content.content) if (p.toolName === name) return p.output.value;
  return null;
};

describe('Bot 协作：交接文件、防兜圈子、在原对话里批准', () => {
  it('委派时带文件：本机 Agent 目录里的文件交给模型 Bot，复制到云电脑，任务里写新路径', async () => {
    const { defaultAgentCwd } = await import('../src/lib/paths.js');
    const { mkdirSync, writeFileSync, rmSync } = await import('node:fs');
    const path = (await import('node:path')).default;
    const { c } = await newTeam('交接文件');
    // 主管先建：团队里第一个 Bot 是主 Bot，默认带团队协作工具
    const boss = (await mockBot(c, { approvalMode: 'auto' })).id;
    const worker = (await mockBot(c, { approvalMode: 'auto', name: '读者' })).id;
    const codex = await c.ok<any>('POST', '/api/bots', { name: '写手', engine: 'codex' });
    const dir = defaultAgentCwd(codex.id);
    mkdirSync(path.join(dir, 'out'), { recursive: true });
    const file = path.join(dir, 'out', 'draft.md');
    writeFileSync(file, '# 交接测试\n内容 42\n');
    // 先把这个团队的云电脑启动起来（全量跑测试时 Docker 忙，第一次启动可能较慢）
    for (const end = Date.now() + 180_000; Date.now() < end; ) {
      if ((await c.req('GET', '/api/workspace/files?path=/workspace')).status === 200) break;
      await sleep(2000);
    }
    try {
      const r = await chat(c, boss, `调用工具 delegate_task ${JSON.stringify({ botId: worker, task: '看看这份稿子', files: [file] })}`);
      const d = await until(c, r.conversationId, (x) => !!toolOut(x, 'delegate_task'), 120_000);
      const child = toolOut(d, 'delegate_task');
      assert.ok(child, JSON.stringify(d.messages.map((m: any) => [m.role, JSON.stringify(m.content.content).slice(0, 200)])));
      const cd = await waitRun(c, child.conversationId);
      const task = text(cd.messages[0]);
      const copied = task.match(/(\/workspace\/(?:handoff|\.bots\/[^/\s]+\/inbox)\/\S+?draft\.md)/)?.[1];
      assert.ok(copied, task);
      assert.match(task, /的副本/);
      // 副本内容一致，在接收方的对话里能打开
      const { API } = await import('./env.js');
      const res = await fetch(`${API}/api/bots/${worker}/media?path=${encodeURIComponent(copied!)}`, { headers: { cookie: c.cookie } });
      assert.equal(res.status, 200);
      assert.match(await res.text(), /内容 42/);
      // 团队外的路径交接不了
      const bad = await chat(c, boss, `调用工具 delegate_task ${JSON.stringify({ botId: worker, task: 'x', files: ['/etc/hosts'] })}`);
      const bd = await until(c, bad.conversationId, (x) => !!toolOut(x, 'delegate_task'));
      const bchild = toolOut(bd, 'delegate_task');
      const bcd = await waitRun(c, bchild.conversationId);
      assert.match(text(bcd.messages[0]), /没能交接/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('不能派回给上游', async () => {
    const { c } = await newTeam('防兜圈子');
    const a = (await mockBot(c, { approvalMode: 'auto', name: '甲' })).id;
    const b = (await mockBot(c, { approvalMode: 'auto', name: '乙' })).id;
    // 甲派给乙，乙的任务里又让它派回给甲
    const r = await chat(c, a, `委派给 ${b}：委派给 ${a}：再派回去`);
    const d = await until(c, r.conversationId, (x) => !!toolOut(x, 'delegate_task'));
    const child = toolOut(d, 'delegate_task');
    const cd = await waitRun(c, child.conversationId);
    assert.match(JSON.stringify(toolOut(cd, 'delegate_task')), /上游，不能再派回去|不能用 delegate_task 反向派活给它/);
  });

  it('子任务在等批准：原对话里看得到要批准什么，直接批准后继续', async () => {
    const { c } = await newTeam('原对话批准');
    const boss = (await mockBot(c, { approvalMode: 'auto' })).id;
    const worker = (await mockBot(c, { approvalMode: 'ask' })).id;
    // 「命令」写成转义：主 Bot 这句话里不出现这两个字（模拟模型看到就会自己去执行）
    const r = await chat(c, boss, `调用工具 delegate_task {"botId":"${worker}","task":"运行\\u547d\\u4ee4"}`);
    const d = await until(c, r.conversationId, (x) => !!toolOut(x, 'delegate_task'));
    const child = toolOut(d, 'delegate_task');
    let brief: any;
    for (let i = 0; i < 60; i++) {
      brief = await c.ok<any>('GET', `/api/runs/${child.runId}/brief`);
      if (brief.waitingApproval) break;
      await sleep(300);
    }
    assert.ok(brief.waitingApproval, JSON.stringify(brief));
    assert.ok(brief.waitingApproval.input, '要批准的具体内容');
    await c.ok('POST', `/api/approvals/${brief.waitingApproval.id}`, { decision: 'approve' });
    const cd = await waitRun(c, child.conversationId);
    assert.ok(!cd.activeRun);
    const done = await c.ok<any>('GET', `/api/runs/${child.runId}/brief`);
    assert.equal(done.status, 'succeeded');
    assert.ok('usage' in done);
  });
});
