/**
 * 官网截图用的演示数据（非程序员场景：比价、周报、回邮件），中英文各一套。
 * 只碰 id 以 site_<lang>_ 开头的数据，和宣传片的 promo8_ 数据互不影响。
 *
 *   npx tsx website/tools/seed-site.ts init  <zh|en>          建团队、账号、Bot、群聊、私聊，打印 cookie
 *   npx tsx website/tools/seed-site.ts state <zh|en> <name>   weekly | dispatch | done | mail | sent
 *   npx tsx website/tools/seed-site.ts drop  <zh|en>
 *
 * 供应商名称与报价是演示数据，不对应真实公司。
 */
import { eq, inArray } from 'drizzle-orm';
import { db, pool, schema } from '../../apps/server/src/db/index.js';
import { createSession, hashPassword } from '../../apps/server/src/lib/auth.js';

type Lang = 'zh' | 'en';

const COPY = {
  zh: {
    team: '运营小分队',
    email: 'hi@niuma.bot',
    bots: {
      coord: { name: '运营协调者', role: '拆解需求，安排大家一起干' },
      data: { name: '数据马', role: '整理表格、算数、做周报' },
      research: { name: '资料马', role: '上网查资料、比价' },
      copy: { name: '文案牛', role: '写邮件、写文案' },
    },
    direct: '销售周报',
    tasks: { research: '查三家报价', data: '做对比表', copy: '写推荐意见' },
    researchResult: '已拿到三家含税报价',
    goal: '比较三家供应商报价，下班前给出建议',
    weeklyAsk: '每周一 9 点，把上周的销售数据整理成周报，发到运营群',
    weeklyPrompt: '整理上周的销售数据：总额、环比、卖得最好的 5 个商品，做成周报发到运营小分队',
    weeklyName: '销售周报',
    weeklySchedule: '每周一 09:00',
    weeklyReply: '好，以后每周一 09:00 我把上周的销售数据整理成周报，发到「运营小分队」。今天这份我现在就做。',
    ask: '帮我比一下这三家供应商的报价，下班前给我',
    dispatched: '已经分给大家一起做：@资料马 查三家报价，@数据马 做对比表，@文案牛 写推荐意见。做完我汇总给你。',
    table: [
      '三家报价对比好了（含税单价，按 1000 件算）：',
      '',
      '| 供应商 | 单价 | 起订量 | 交期 |',
      '|---|---|---|---|',
      '| 甲供应商 | ¥38.5 | 2000 件 | 15 天 |',
      '| 乙供应商 | ¥41.0 | 500 件 | 7 天 |',
      '| 丙供应商 | ¥36.8 | 5000 件 | 20 天 |',
    ].join('\n'),
    recommend: '推荐**乙供应商**：单价贵 6%，但交期只要 7 天、500 件就能起订，最适合这次的小批量补货。',
    mailAsk: '给客户回封邮件，说下周三能交付，发之前给我看一眼',
    mailSent: '邮件已发送给王经理，抄送了你。',
    mail: {
      to: 'wang@example.com',
      subject: '关于订单交付时间',
      body: '王经理您好：\n\n您的订单我们已安排生产，预计下周三（12 月 9 日）交付。如有变化我会第一时间告诉您。\n\n谢谢！',
      reason: '发邮件前请你确认（这是草稿）',
    },
  },
  en: {
    team: 'Ops Crew',
    email: 'hello@niuma.bot',
    bots: {
      coord: { name: 'Ops Lead', role: 'Breaks requests down and hands them out' },
      data: { name: 'Numbers', role: 'Spreadsheets, math and weekly reports' },
      research: { name: 'Scout', role: 'Looks things up and compares prices' },
      copy: { name: 'Writer', role: 'Emails and copy' },
    },
    direct: 'Weekly sales report',
    tasks: { research: 'Get 3 quotes', data: 'Build comparison', copy: 'Write recommendation' },
    researchResult: 'Got all three quotes, tax included',
    goal: 'Compare three supplier quotes and recommend one by end of day',
    weeklyAsk: 'Every Monday at 9, turn last week’s sales into a report and post it to the ops channel',
    weeklyPrompt: 'Summarize last week’s sales: total, week-over-week change, top 5 products. Post the report to Ops Crew',
    weeklyName: 'Weekly sales report',
    weeklySchedule: 'Every Monday 09:00',
    weeklyReply: 'Done. Every Monday at 09:00 I’ll turn last week’s sales into a report and post it to “Ops Crew”. I’ll do today’s right now.',
    ask: 'Compare quotes from these three suppliers and get back to me by end of day',
    dispatched: 'Split it up: @Scout gets the quotes, @Numbers builds the comparison, @Writer drafts a recommendation. I’ll bring it together for you.',
    table: [
      'Here’s the comparison (unit price incl. tax, for 1,000 units):',
      '',
      '| Supplier | Unit price | Min. order | Lead time |',
      '|---|---|---|---|',
      '| Supplier A | $5.40 | 2,000 | 15 days |',
      '| Supplier B | $5.75 | 500 | 7 days |',
      '| Supplier C | $5.15 | 5,000 | 20 days |',
    ].join('\n'),
    recommend: 'Go with **Supplier B**: 6% pricier per unit, but 7-day delivery and a 500-unit minimum fit this small restock best.',
    mailAsk: 'Email the client that we can deliver next Wednesday. Show me before it goes out',
    mailSent: 'Sent to Ms. Wang, with you on CC.',
    mail: {
      to: 'wang@example.com',
      subject: 'Your order delivery date',
      body: 'Hi Ms. Wang,\n\nYour order is in production and should be delivered next Wednesday (Dec 9). I’ll let you know right away if anything changes.\n\nThanks!',
      reason: 'Please check this draft before it’s sent',
    },
  },
} as const;

function ids(lang: Lang) {
  const p = `site_${lang}`;
  return {
    TEAM: `team_${p}`,
    USER: `usr_${p}`,
    GROUP: `conv_${p}_group`,
    DIRECT: `conv_${p}_direct`,
    B: { coord: `bot_${p}_coord`, data: `bot_${p}_data`, research: `bot_${p}_research`, copy: `bot_${p}_copy` },
    TH: { research: `conv_${p}_th_research`, data: `conv_${p}_th_data`, copy: `conv_${p}_th_copy` },
    RUN: { research: `run_${p}_research`, data: `run_${p}_data`, copy: `run_${p}_copy`, mail: `run_${p}_mail` },
    p,
  };
}

const at = (h: number, m: number, s = 0) => new Date(2026, 10, 30, h, m, s); // 周一

async function drop(lang: Lang) {
  const { USER, TEAM, GROUP, DIRECT, TH, B } = ids(lang);
  await db.delete(schema.sessions).where(eq(schema.sessions.userId, USER));
  await db.delete(schema.approvals).where(eq(schema.approvals.conversationId, GROUP));
  await db.delete(schema.fanouts).where(eq(schema.fanouts.conversationId, GROUP));
  await db.delete(schema.runs).where(inArray(schema.runs.conversationId, [GROUP, DIRECT, ...Object.values(TH)]));
  await db.delete(schema.routines).where(inArray(schema.routines.botId, Object.values(B)));
  await db.delete(schema.teams).where(eq(schema.teams.id, TEAM));
  await db.delete(schema.users).where(eq(schema.users.id, USER));
}

async function init(lang: Lang) {
  const c = COPY[lang];
  const { TEAM, USER, GROUP, DIRECT, B, TH } = ids(lang);
  await drop(lang);
  await db.insert(schema.teams).values({ id: TEAM, name: c.team });
  const email = c.email; // distinct per language and from the promo-film demo user (emails are unique)
  await db.insert(schema.users).values({ id: USER, email, passwordHash: await hashPassword('site-demo-only'), role: 'member' });
  await db.insert(schema.memberships).values({ teamId: TEAM, userId: USER, role: 'owner' });
  await db.insert(schema.bots).values([
    { id: B.coord, teamId: TEAM, name: c.bots.coord.name, avatar: 'img:bot-teal', role: c.bots.coord.role, isPrimary: true, approvalMode: 'smart' },
    { id: B.data, teamId: TEAM, name: c.bots.data.name, avatar: 'img:horse-blue', role: c.bots.data.role, approvalMode: 'smart' },
    { id: B.research, teamId: TEAM, name: c.bots.research.name, avatar: 'img:horse-purple', role: c.bots.research.role, approvalMode: 'smart' },
    { id: B.copy, teamId: TEAM, name: c.bots.copy.name, avatar: 'img:bot-orange', role: c.bots.copy.role, approvalMode: 'smart' },
  ]);
  await db.insert(schema.conversations).values([
    { id: GROUP, botId: B.coord, title: c.team, kind: 'group', members: Object.values(B), board: { goal: '', tasks: [] }, createdAt: at(9, 0), updatedAt: at(9, 0) },
    { id: DIRECT, botId: B.coord, title: c.direct, kind: 'direct', createdAt: at(9, 0), updatedAt: at(9, 0) },
  ]);
  await db.insert(schema.conversations).values([
    { id: TH.research, botId: B.research, title: c.tasks.research, kind: 'thread', parentConversationId: GROUP, createdAt: at(14, 2, 30) },
    { id: TH.data, botId: B.data, title: c.tasks.data, kind: 'thread', parentConversationId: GROUP, createdAt: at(14, 2, 30) },
    { id: TH.copy, botId: B.copy, title: c.tasks.copy, kind: 'thread', parentConversationId: GROUP, createdAt: at(14, 2, 30) },
  ]);
  const token = await createSession(USER, TEAM);
  console.log(JSON.stringify({ cookie: { name: 'ob_session', value: token }, group: GROUP, direct: DIRECT, email }));
}

function mk(lang: Lang, conv: string, pfx: string) {
  const { USER, p } = ids(lang);
  return (seq: number, role: 'user' | 'assistant' | 'tool', author: string | null, content: unknown, when: Date) => ({
    id: `msg_${p}_${pfx}${seq}`, conversationId: conv, role, authorBotId: role === 'user' ? null : author, authorUserId: role === 'user' ? USER : null,
    content: content as any, seq, createdAt: when,
  });
}
const text = (t: string) => ({ role: 'assistant', content: [{ type: 'text', text: t }] });
const user = (t: string) => ({ role: 'user', content: t });

async function weekly(lang: Lang) {
  const c = COPY[lang];
  const { DIRECT, GROUP, B, p } = ids(lang);
  const m = mk(lang, DIRECT, 'd');
  const rt = `rt_${p}_weekly`;
  await db.delete(schema.messages).where(eq(schema.messages.conversationId, DIRECT));
  await db.delete(schema.routines).where(eq(schema.routines.id, rt));
  await db.insert(schema.routines).values({ id: rt, botId: B.coord, name: c.weeklyName, triggerType: 'cron', cron: '0 9 * * 1', prompt: c.weeklyPrompt, conversationId: GROUP, createdAt: at(9, 0, 20) });
  const call = `call_${p}_rt`;
  await db.insert(schema.messages).values([
    m(1, 'user', null, user(c.weeklyAsk), at(9, 0)),
    m(2, 'assistant', B.coord, { role: 'assistant', content: [{ type: 'tool-call', toolCallId: call, toolName: 'create_routine', input: { name: c.weeklyName, trigger: 'cron', cron: '0 9 * * 1', prompt: c.weeklyPrompt, conversation: c.team } }] }, at(9, 0, 15)),
    m(3, 'tool', B.coord, { role: 'tool', content: [{ type: 'tool-result', toolCallId: call, toolName: 'create_routine', output: { type: 'json', value: { ok: true, id: rt, name: c.weeklyName, schedule: c.weeklySchedule, conversation: c.team } } }] }, at(9, 0, 20)),
    m(4, 'assistant', B.coord, text(c.weeklyReply), at(9, 0, 30)),
  ]);
  await db.update(schema.conversations).set({ updatedAt: at(9, 0, 30) }).where(eq(schema.conversations.id, DIRECT));
}

async function state(lang: Lang, name: string) {
  const c = COPY[lang];
  const { GROUP, B, TH, RUN, TEAM, p } = ids(lang);
  const order = ['dispatch', 'done', 'mail', 'sent'];
  const n = order.indexOf(name);
  if (n < 0) throw new Error(`unknown state ${name}: weekly | ${order.join(' | ')}`);
  const m = mk(lang, GROUP, 'g');
  await db.delete(schema.messages).where(eq(schema.messages.conversationId, GROUP));
  await db.delete(schema.approvals).where(eq(schema.approvals.conversationId, GROUP));
  await db.delete(schema.fanouts).where(eq(schema.fanouts.conversationId, GROUP));
  await db.delete(schema.runs).where(inArray(schema.runs.conversationId, [GROUP, ...Object.values(TH)]));

  const done = n >= 1;
  const call = `call_${p}_ask`;
  const rows = [
    m(1, 'user', null, user(c.ask), at(14, 2)),
    m(2, 'assistant', B.coord, { role: 'assistant', content: [{ type: 'tool-call', toolCallId: call, toolName: 'ask_members', input: { tasks: [
      { member: c.bots.research.name, task: c.tasks.research }, { member: c.bots.data.name, task: c.tasks.data }, { member: c.bots.copy.name, task: c.tasks.copy },
    ] } }] }, at(14, 2, 20)),
    m(3, 'tool', B.coord, { role: 'tool', content: [{ type: 'tool-result', toolCallId: call, toolName: 'ask_members', output: { type: 'json', value: { ok: true, dispatched: Object.values(TH) } } }] }, at(14, 2, 21)),
    m(4, 'assistant', B.coord, text(c.dispatched), at(14, 2, 25)),
  ];
  if (done) {
    rows.push(m(5, 'assistant', B.data, text(c.table), at(15, 10)));
    rows.push(m(6, 'assistant', B.copy, text(c.recommend), at(15, 12)));
  }
  if (n >= 2) rows.push(m(7, 'user', null, user(c.mailAsk), at(17, 52)));
  if (n >= 3) rows.push(m(8, 'assistant', B.copy, text(c.mailSent), at(17, 55, 10)));
  await db.insert(schema.messages).values(rows);

  const st = done ? 'done' : 'doing';
  await db.update(schema.conversations).set({
    board: { goal: c.goal, tasks: [
      { id: `task_${p}_1`, title: c.tasks.research, owner: B.research, status: st, result: done ? c.researchResult : undefined, updatedAt: at(14, 40).toISOString() },
      { id: `task_${p}_2`, title: c.tasks.data, owner: B.data, status: st, updatedAt: at(15, 10).toISOString() },
      { id: `task_${p}_3`, title: c.tasks.copy, owner: B.copy, status: st, updatedAt: at(15, 12).toISOString() },
    ] },
    updatedAt: n >= 3 ? at(17, 55, 10) : n >= 2 ? at(17, 53) : done ? at(15, 12) : at(14, 2, 25),
  }).where(eq(schema.conversations.id, GROUP));

  const runSt = done ? 'succeeded' : 'running';
  const fan = `fan_${p}`;
  await db.insert(schema.runs).values([
    { id: RUN.research, teamId: TEAM, conversationId: TH.research, botId: B.research, trigger: 'delegate', fanoutId: fan, parentConversationId: GROUP, parentBotId: B.coord, status: runSt, createdAt: at(14, 2, 30) },
    { id: RUN.data, teamId: TEAM, conversationId: TH.data, botId: B.data, trigger: 'delegate', fanoutId: fan, parentConversationId: GROUP, parentBotId: B.coord, status: runSt, createdAt: at(14, 2, 30) },
    { id: RUN.copy, teamId: TEAM, conversationId: TH.copy, botId: B.copy, trigger: 'delegate', fanoutId: fan, parentConversationId: GROUP, parentBotId: B.coord, status: runSt, createdAt: at(14, 2, 30) },
  ]);
  await db.insert(schema.fanouts).values({
    id: fan, conversationId: GROUP, askerBotId: B.coord, createdAt: at(14, 2, 21), completedAt: done ? at(15, 12) : null,
    tasks: [
      { botId: B.research, task: c.tasks.research, threadId: TH.research, runId: RUN.research, boardTaskId: `task_${p}_1`, status: done ? 'done' : 'running' },
      { botId: B.data, task: c.tasks.data, threadId: TH.data, runId: RUN.data, boardTaskId: `task_${p}_2`, status: done ? 'done' : 'running' },
      { botId: B.copy, task: c.tasks.copy, threadId: TH.copy, runId: RUN.copy, boardTaskId: `task_${p}_3`, status: done ? 'done' : 'running' },
    ],
  });

  if (n >= 2) {
    await db.insert(schema.runs).values({ id: RUN.mail, teamId: TEAM, conversationId: GROUP, botId: B.copy, trigger: 'group', status: n === 2 ? 'waiting_approval' : 'succeeded', createdAt: at(17, 53) });
    await db.insert(schema.approvals).values({
      id: `apr_${p}_mail`, runId: RUN.mail, conversationId: GROUP, botId: B.copy, toolName: 'send_email',
      input: { to: c.mail.to, cc: c.email, subject: c.mail.subject, body: c.mail.body },
      reason: c.mail.reason,
      status: n === 2 ? 'pending' : 'approved', createdAt: at(17, 53), decidedAt: n === 2 ? null : at(17, 55),
    });
  }
}

const [cmd, langArg, arg] = process.argv.slice(2);
const lang = (langArg === 'en' ? 'en' : langArg === 'zh' ? 'zh' : null) as Lang | null;
try {
  if (!lang) console.log('usage: init <zh|en> | state <zh|en> <weekly|dispatch|done|mail|sent> | drop <zh|en>');
  else if (cmd === 'init') await init(lang);
  else if (cmd === 'state' && arg === 'weekly') await weekly(lang);
  else if (cmd === 'state') await state(lang, arg);
  else if (cmd === 'drop') { await drop(lang); console.log('dropped'); }
  if (lang && cmd === 'state') console.log(`state ${lang} → ${arg}`);
} finally {
  await pool.end();
}
