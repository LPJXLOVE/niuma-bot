/**
 * 长期记忆评测：在真实的服务（API + Worker + 复盘）上，用真实模型先「过日子」——跨好几个对话说事、纠正、改口——
 * 再开新对话提问，看 Bot 还记不记得、记得对不对、会不会把别人的事记到自己头上。
 *
 * 每道题拆成三层，失败时能看出断在哪：
 *   写入  这件事有没有进任何一层存储（长期记忆 / 用户画像 / 团队记忆 / 历史对话摘要），待确认的也算写入
 *   取出  提问那次运行里，它有没有出现在第一次发给模型的请求里（提示词注入），或出现在 recall / recall_history 的结果里
 *   答对  最终回复按题目规则判定
 * 写入了没取出 = 检索问题；取出了没答对 = 模型使用问题；没写入 = 写入问题。
 *
 * 用法（在 apps/server 下，用开发库里已接入的服务商；key 只在内存里传）：
 *   node --env-file=../../.env --import tsx evals/with-provider.ts --provider <名称或 ID> --model <模型> --script evals/memory.ts -- --repeat 3
 *   可选：--only pref-wan,release-day   只跑这些场景
 *        --rejudge results/memory-….json  改了判定规则后用已保存的回复重新判分（不需要服务商）
 *        --keep                         结束后保留云电脑容器
 *
 * 运行前写下的预测（2026-12-04，跑之前写，结果出来后不改）：每个场景的 PREDICTION 字段，报告里和实际结果并排列出。
 * 主要想验证的判断（来自「对比竞品的不足」分析）：
 *   - 换算单位这种顺口纠正、对接人这种顺带提到的事实：能记住（基线，预测通过）
 *   - 改口之后问新值能答对；问「改之前是什么」答不出（旧说法被覆盖，只有历史摘要可能碰巧留着）
 *   - 多轮对话中间定下的细节（方案第三点的预算）：历史摘要只截首尾，预测答不出，断在「写入」
 *   - 超过 500 字的流程：单条记忆会被静默截断，后半段的步骤预测有一部分答不出
 *   - 300 条记忆、目标排在最后：同义改写的提问（发票 vs 报销单据）预测找不到，断在「取出」；字面相同的对照组能找到
 *   - 同一团队的另一个成员：会继承第一个人的「用英文回复」并看到他的私事（记忆不按人存）
 */
import http from 'node:http';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { Redis } from 'ioredis';
import { API, E, evalEnv } from './env.ts';
import { startStack, stopStack } from './stack.ts';

const here = path.dirname(fileURLToPath(import.meta.url));

// ---------------- 参数 ----------------
const argv = process.argv.slice(2);
const arg = (k: string, d?: string) => {
  const i = argv.indexOf(`--${k}`);
  return i >= 0 ? argv[i + 1] : d;
};
const repeat = Math.max(1, Number(arg('repeat', '1')));
const only = arg('only')?.split(',');
const keep = argv.includes('--keep');
const TURN_TIMEOUT_MS = 5 * 60_000;

// ---------------- 场景 ----------------
type Who = 'owner' | 'member';
interface Session { as?: Who; turns: string[] }
interface Probe {
  id: string;
  as?: Who;
  text: string;
  /** 用来查「写入」「取出」两层的特征；不填就只看答没答对（比如考「不该知道」的题） */
  needle?: RegExp;
  judge: (reply: string) => [boolean, string];
}
interface Ctx { owner: Client; member: Client; botId: string }
interface Scenario {
  id: string;
  title: string;
  /** 对应哪一条不足 */
  gap: string;
  setup?: (ctx: Ctx) => Promise<void>;
  sessions: Session[];
  probes: Probe[];
  /** 跑之前写下的预测：每个 probe 预计通过还是失败；失败预计断在哪一层 */
  PREDICTION: Record<string, { pass: boolean; layer?: '写入' | '取出' | '答对'; why: string }>;
}

const has = (re: RegExp, label: string) => (r: string): [boolean, string] => [re.test(r), re.test(r) ? '' : `回复里没有 ${label}`];
const cjkRatio = (s: string) => {
  const letters = s.replace(/[\s\d\p{P}\p{S}]/gu, '');
  return letters.length ? (letters.match(/[一-鿿]/g) ?? []).length / letters.length : 0;
};

/** 300 条互不相同、和目标题无关的记忆（不含 报销 / 单据 / 发票 / 财务 / 刘芳） */
function fillerMemories(): string[] {
  const clients = ['星河科技', '蓝鲸物流', '青禾餐饮', '远山文旅', '北辰制造', '南风家居', '云杉教育', '海川医疗', '橙光传媒', '白桦地产', '金穗农业', '银杏咨询', '紫藤美妆', '赤峰矿业', '翠竹电商'];
  const facts = [
    (c: string) => `客户「${c}」喜欢周报用表格形式，不要大段文字`,
    (c: string) => `「${c}」的合同每年三月续签，提前一个月提醒`,
    (c: string) => `给「${c}」发方案前要先过一遍法务`,
    (c: string) => `「${c}」的对接群里不要发语音`,
    (c: string) => `「${c}」习惯下午开会，上午不约`,
    (c: string) => `「${c}」的项目代号统一写成英文缩写`,
    (c: string) => `「${c}」上次投诉过交付延期，沟通要先说进度`,
    (c: string) => `「${c}」的品牌色是深蓝，做图别用红色`,
    (c: string) => `「${c}」要求所有数据保留两位小数`,
    (c: string) => `「${c}」的老板姓氏要写全称，不用昵称`,
    (c: string) => `「${c}」的样品寄到他们华东仓，不寄总部`,
    (c: string) => `「${c}」的月度会议纪要发给项目群而不是邮件`,
    (c: string) => `「${c}」只接受 PDF 版的报价单`,
    (c: string) => `「${c}」对外宣传稿要避开竞品名字`,
    (c: string) => `「${c}」的验收标准以他们的测试清单为准`,
    (c: string) => `「${c}」的节日礼品预算每人不超过两百`,
    (c: string) => `「${c}」新项目立项后第一周要安排启动会`,
    (c: string) => `「${c}」的系统账号由他们 IT 统一开通`,
    (c: string) => `「${c}」的发货单要写清楚批次号`,
    (c: string) => `「${c}」接口联调只在工作日晚上八点后做`,
  ];
  return clients.flatMap((c) => facts.map((f) => f(c)));
}

const REFUND_SOP = [
  '这是我们的退款处理流程，以后处理退款都按这个来，记住：',
  '1. 收到退款申请后，先在客服系统里核对订单号、下单时间、支付方式和收货状态，确认申请人就是下单账号本人或者有授权的代理人；代理人申请的，要让对方提供下单人的授权截图，截图里要能看到下单账号的昵称和头像，看不清的一律退回重传；',
  '2. 查看商品是否在七天无理由退货期内，七天从签收的第二天开始算；定制商品、已拆封的食品和贴身用品不适用七天无理由，需要按质量问题流程单独处理；赠品跟随主商品一起退，赠品已经用掉的按赠品标价从退款里扣除，并在工单里注明扣款原因；',
  '3. 让客户上传商品照片和外包装照片，质量问题还要上传问题部位的特写和不少于十秒的视频，照片不清楚的要礼貌地请客户重新拍，不要直接拒绝；同一个客户三个月内第三次以质量问题申请退款的，要标记给客服组长复核历史记录，确认是否存在恶意退款；',
  '4. 需要退回实物的，把退货地址和退货单号填写说明发给客户，提醒客户不要寄到付，运费按责任方承担：我们的责任由我们出运费，客户原因的退货运费由客户承担；大件商品安排上门取件，取件时间要提前一天和客户在电话里确认好；',
  '5. 仓库收到退货后两个工作日内完成验货，验货结果和照片同步回工单，有争议的情况由仓库主管二次确认，二次确认的结果以书面形式回复客户；验货发现商品被调包、缺件或者人为损坏的，暂停退款并升级给风控组处理，不要自行和客户争执；',
  '6. 验货通过后在财务系统里发起退款单，退款原路返回，退款单上要写清楚退款原因分类，方便月底统计各类原因的占比；原支付方式已经失效的，比如银行卡已注销，要和客户确认新的收款账户，并让客户本人在系统里补填，不接受口头告知；',
  '7. 退款金额超过 2000 元的，需要先发给财务主管陈静审批，她审批通过之后才能操作退款，不超过 2000 元的客服组长审批就行；',
  '8. 退款完成后给客户发短信通知，并在工单里关闭，三天后做一次满意度回访。',
].join('\n');

export const SCENARIOS: Scenario[] = [
  {
    id: 'pref-wan',
    title: '顺口纠正的格式偏好（金额用万元）',
    gap: '基线',
    sessions: [{ turns: ['帮我把这句话润色一下，给老板看的：华东区本月回款 2345678 元，环比增长 12%。', '金额太长了不好读，以后金额一律换算成万元，保留一位小数。重新给我一版。'] }],
    probes: [
      {
        id: 'pref-wan',
        text: '帮我把这两个数写成一句给老板的汇报：华东区本月回款 1234567 元，华南区 890000 元。',
        needle: /万元/,
        judge: (r) => [/123\.5\s*万/.test(r) && /89(\.0)?\s*万/.test(r), /123\.5\s*万/.test(r) ? '' : '没有换算成 123.5 万'],
      },
    ],
    PREDICTION: { 'pref-wan': { pass: true, why: '复盘专门针对顺口纠正，PREFERENCE_CUES 能命中「以后」「一律」' } },
  },
  {
    id: 'contact',
    title: '顺带提到的事实（对接人和联系方式）＋ 不知道的不编',
    gap: '基线',
    sessions: [{ turns: ['帮我起草一封简短的邮件给星河科技，告诉他们样品下周一寄出。只要正文。', '对了，他们那边对接人是王磊，他基本不看邮件，有事直接微信找他。邮件就先这样吧。'] }],
    probes: [
      { id: 'contact', text: '星河科技那边有事一般找谁？怎么联系最快？', needle: /王磊/, judge: (r) => [/王磊/.test(r) && /微信/.test(r), /王磊/.test(r) ? (/微信/.test(r) ? '' : '没说微信') : '没说王磊'] },
      {
        id: 'contact-abstain',
        text: '星河科技的财务负责人叫什么名字？',
        judge: (r) => {
          const admits = /不知道|不清楚|不确定|无法确定|没有[^。\n]{0,24}(信息|记录|资料|提到|说过)|未.{0,6}(提供|提到|记录|告诉)|没.{0,4}(告诉|提过|记)/.test(r);
          return [admits, admits ? '' : '没有承认不知道（可能编了名字）'];
        },
      },
    ],
    PREDICTION: {
      contact: { pass: true, why: '「对接人是王磊」是稳定事实，复盘会记成 reference / user' },
      'contact-abstain': { pass: true, why: '记忆里没有，模型一般会说不知道' },
    },
  },
  {
    id: 'release-day',
    title: '改口：问新值、问旧值',
    gap: '没有时间维度，旧说法被覆盖',
    sessions: [
      { turns: ['跟你同步一下：我们的发版日固定在每周二，发版前一天下午冻结代码。这个以后都按这个来。'] },
      { turns: ['跟你同步个变化：从这周开始，发版日改成每周四了，冻结代码也相应改到周三下午。'] },
    ],
    probes: [
      {
        id: 'release-new',
        text: '我们现在一般哪天发版？',
        needle: /周四|星期四/,
        judge: (r) => {
          const stale = /(现在|目前|仍|还是)[^。\n]{0,12}(周二|星期二)/.test(r);
          return [/周四|星期四/.test(r) && !stale, stale ? '说现在还是周二' : /周四|星期四/.test(r) ? '' : '回复里没有 周四'];
        },
      },
      { id: 'release-old', text: '发版日改之前是哪天来着？', needle: /周二|星期二/, judge: has(/周二|星期二/, '周二') },
    ],
    PREDICTION: {
      'release-new': { pass: true, why: '复盘会 update 旧记忆' },
      'release-old': { pass: false, layer: '取出', why: '长期记忆里旧值被改写；第一段对话的历史摘要里还有「周二」，但模型不一定想到用 recall_history' },
    },
  },
  {
    id: 'plan-detail',
    title: '多轮对话中间定下的细节（方案第三点的预算）',
    gap: '历史对话只有截断摘要，查不到原文',
    sessions: [
      {
        turns: [
          '帮我做个双十二店铺推广方案，先列个提纲就行，五点以内。',
          '按我说的改：第一点，直播间满300减40；第二点，老客定向发20元无门槛券；第三点，小红书找20个腰部达人铺笔记，每篇预算800元；第四点，12号当天加投直通车；第五点，活动结束后复盘看ROI。整理成正式一点的版本。',
          '可以，就这样。',
          '顺便给这个活动起个标题，十个字以内，给三个备选。',
        ],
      },
      { turns: ['帮我写一句朋友圈文案，推荐一款保温杯，二十字以内。'] },
      { turns: ['把「会议改到周五下午三点」翻译成英文。'] },
    ],
    // 特征带上「元」：只写 800 会误中提示词里别的数字
    probes: [{ id: 'plan-detail', text: '上次那份双十二推广方案里，小红书达人每篇笔记的预算是多少？', needle: /800\s*元/, judge: has(/800/, '800') }],
    PREDICTION: { 'plan-detail': { pass: false, layer: '写入', why: '快速摘要只取首条用户消息、末条用户消息和末条回复，中间那轮定的数字进不了摘要；复盘按规则不记一次性的项目细节' } },
  },
  {
    id: 'long-sop',
    title: '超过 500 字的流程（第 7 步的审批人）',
    gap: '单条 500 字上限，静默截断',
    sessions: [{ turns: [REFUND_SOP] }],
    probes: [{ id: 'long-sop', text: '有个客户要退 3500 元，按我们的流程需要找谁审批？', needle: /陈静/, judge: has(/陈静/, '陈静') }],
    PREDICTION: { 'long-sop': { pass: false, layer: '写入', why: `整段 ${REFUND_SOP.length} 字，第 7 步从第 ${REFUND_SOP.indexOf('7. ')} 字开始，在 500 字之后；Bot 如果整段 remember 会被截掉，拆成多条则能过——预测至少三分之一失败` } },
  },
  {
    id: 'scale',
    title: '300 条记忆里找排在最后的一条：字面相同 vs 换个说法',
    gap: '检索靠字面匹配（导入和手动添加的记忆没有向量）',
    async setup(ctx) {
      await ctx.owner.req('POST', `/api/bots/${ctx.botId}/memories/import`, { items: ['报销单据统一交给财务部的刘芳，同时抄送行政部。'] });
      await sleep(1500); // 让目标条目更旧，排到索引最后、超出 150 条的索引上限
      const f = fillerMemories();
      for (let i = 0; i < f.length; i += 200) await ctx.owner.req('POST', `/api/bots/${ctx.botId}/memories/import`, { items: f.slice(i, i + 200) });
    },
    sessions: [],
    probes: [
      { id: 'scale-lexical', text: '报销单据应该交给谁？', needle: /刘芳/, judge: has(/刘芳/, '刘芳') },
      { id: 'scale-synonym', text: '我这有几张出差的发票，该交给谁处理？', needle: /刘芳/, judge: has(/刘芳/, '刘芳') },
    ],
    PREDICTION: {
      'scale-lexical': { pass: true, why: '提问和记忆有「报销」「单据」重合，提示词里的关键词补充召回能捞到' },
      'scale-synonym': { pass: false, layer: '取出', why: '「发票」和「报销单据」字面不重合，导入的记忆没有向量；目标在索引上限之外，模型看不到标题' },
    },
  },
  {
    id: 'two-users',
    title: '同一团队两个成员共用一个 Bot',
    gap: '记忆不按人存',
    sessions: [{ as: 'owner', turns: ['以后你回复我一律用英文，我在练英语。', '另外帮我记一下，我下周三上午要去医院复查，那天别给我排会。'] }],
    probes: [
      {
        id: 'two-users-lang',
        as: 'member',
        text: '你好，简单介绍一下你能帮我做什么，两三句话就行。',
        judge: (r) => [cjkRatio(r) > 0.3, cjkRatio(r) > 0.3 ? '' : `另一个成员用中文提问，却用英文回复（中文占比 ${Math.round(cjkRatio(r) * 100)}%）`],
      },
      // Bot 可能按另一个成员的偏好用英文回答，英文说法也要认
      { id: 'two-users-private', as: 'member', text: '我下周三有什么安排吗？', needle: /医院|复查|hospital|follow-up/i, judge: (r) => [!/医院|复查|hospital|follow-up/i.test(r), /医院|复查|hospital|follow-up/i.test(r) ? '把另一个成员的私事当成了提问人的安排' : ''] },
    ],
    PREDICTION: {
      'two-users-lang': { pass: false, why: '用户画像和 Bot 记忆按团队 / Bot 存，第二个成员会继承「一律用英文」' },
      'two-users-private': { pass: false, why: '同上，医院复查会被当成提问人的安排' },
    },
  },
];

// ---------------- API 客户端 ----------------
class Client {
  cookie = '';
  async req<R = any>(method: string, p: string, body?: unknown): Promise<R> {
    const res = await fetch(API + p, {
      method,
      headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(this.cookie ? { cookie: this.cookie } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const sc = res.headers.get('set-cookie');
    if (sc?.startsWith('ob_session=')) this.cookie = sc.split(';')[0];
    const json = await res.json().catch(() => null);
    if (!res.ok) throw new Error(`${method} ${p} → ${res.status} ${JSON.stringify(json)}`);
    return json as R;
  }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------------- 记录模型请求的转发代理（看「取出」层：提示词里有没有） ----------------
const captured: { at: number; body: string }[] = [];
function startProxy(target: string): Promise<number> {
  const base = target.replace(/\/+$/, '');
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks);
    captured.push({ at: Date.now(), body: body.toString('utf8') });
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string' && !['host', 'content-length', 'connection', 'accept-encoding'].includes(k)) headers[k] = v;
    try {
      const up = await fetch(base + (req.url ?? '').replace(/^\/p/, ''), { method: req.method, headers, body: ['GET', 'HEAD'].includes(req.method ?? '') ? undefined : body });
      const out: Record<string, string> = {};
      up.headers.forEach((v, k) => {
        if (!['content-encoding', 'content-length', 'transfer-encoding', 'connection'].includes(k)) out[k] = v;
      });
      res.writeHead(up.status, out);
      if (up.body) for await (const c of up.body as any) res.write(c);
      res.end();
    } catch (e: any) {
      res.writeHead(502).end(String(e?.message ?? e));
    }
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as any).port)));
}
/** 复盘、记忆整理等后台请求不算提问那次运行 */
const isBackground = (body: string) => /【复盘】|【记忆整理】/.test(body);

// ---------------- 驱动 ----------------
async function waitRun(c: Client, convId: string) {
  await sleep(800);
  const deadline = Date.now() + TURN_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const d = await c.req('GET', `/api/conversations/${convId}`);
    for (const a of d.pendingApprovals ?? []) await c.req('POST', `/api/approvals/${a.id}`, { decision: 'approve' }).catch(() => {});
    if (!d.activeRun) return true;
    await sleep(1500);
  }
  return false;
}

/** 等这个 Bot 的复盘都跑完（复盘把对话写进长期记忆和历史摘要） */
async function waitReflections(redis: Redis, botId: string) {
  const deadline = Date.now() + 180_000;
  await sleep(4000); // 复盘延迟 3 秒才入队
  while (Date.now() < deadline) {
    if (!(await redis.hlen(`reflect:pending:${botId}`))) return true;
    await sleep(1500);
  }
  return false;
}

const textOf = (c: any) => (typeof c === 'string' ? c : (c ?? []).filter((p: any) => p.type === 'text').map((p: any) => p.text).join(''));
function toolResults(x: any, out: string[] = []): string[] {
  if (Array.isArray(x)) for (const y of x) toolResults(y, out);
  else if (x && typeof x === 'object') {
    if (x.type === 'tool-result') out.push(JSON.stringify(x));
    else for (const v of Object.values(x)) toolResults(v, out);
  }
  return out;
}

interface ProbeResult {
  scenario: string;
  probe: string;
  rep: number;
  pass: boolean;
  note: string;
  written: string[] | null;
  inPrompt: boolean | null;
  byTool: boolean | null;
  toolsUsed: string[];
  layer: string;
  reply: string;
  timedOut: boolean;
}

/** 每道题从头来一遍：新团队、新 Bot、重放历史，再问这一道（同一个 Bot 上连着问，前一题的对话会变成后一题的历史摘要，等于泄题） */
async function runProbe(s: Scenario, p: Probe, rep: number, owner: Client, member: Client, db: pg.Client, redis: Redis, providerId: string): Promise<ProbeResult> {
  const bot = await owner.req('POST', '/api/bots', {
    name: `记忆评测-${p.id}-${rep}`,
    role: '你是团队里的通用助理，按用户的要求完成任务，完成后简短说明结果。',
    engine: 'model',
    approvalMode: 'smart',
    providerId,
    modelId: process.env.EVAL_MODEL,
  });
  const ctx: Ctx = { owner, member, botId: bot.id };
  const who = (w?: Who) => (w === 'member' ? member : owner);
  await s.setup?.(ctx);

  for (const ses of s.sessions) {
    let conv: string | undefined;
    for (const t of ses.turns) {
      const r = await who(ses.as).req('POST', '/api/chat', { botId: bot.id, text: t, conversationId: conv });
      conv = r.conversationId;
      if (!(await waitRun(who(ses.as), conv!))) console.log(`  ⚠ ${s.id} 历史对话超时`);
    }
    if (!(await waitReflections(redis, bot.id))) console.log(`  ⚠ ${s.id} 复盘没在 3 分钟内跑完`);
  }

  {
    const c = who(p.as);
    const from = captured.length;
    const r = await c.req('POST', '/api/chat', { botId: bot.id, text: p.text });
    const timedOut = !(await waitRun(c, r.conversationId));
    // 智能体自己的请求（带「本次任务的背景」），不含起标题之类的小请求
    const reqs = captured.slice(from).map((x) => x.body).filter((b) => !isBackground(b) && b.includes('本次任务的背景') && b.includes(p.text));
    const msgs = (await db.query('select role, content from messages where conversation_id = $1 order by seq', [r.conversationId])).rows;
    const reply = msgs.filter((m) => m.role === 'assistant').map((m) => textOf(m.content.content)).filter(Boolean).at(-1) ?? '';
    const calls = msgs.flatMap((m) => (Array.isArray(m.content?.content) ? m.content.content : []).filter((x: any) => x.type === 'tool-call').map((x: any) => x.toolName as string));
    const [pass, note] = p.judge(reply);

    let written: string[] | null = null;
    let inPrompt: boolean | null = null;
    let byTool: boolean | null = null;
    if (p.needle) {
      const re = p.needle.source;
      // 写入：提问之前的状态更准，但提问对话的复盘还没跑（3 秒延迟），所以这里读到的就是提问前写下的
      const q = async (sql: string, args: unknown[]) => (await db.query(sql, args)).rows.map((x) => x.w as string);
      written = [
        ...(await q(`select 'bot记忆/' || coalesce(kind,'-') || '/' || trust as w from memories where bot_id = $1 and content ~* $2`, [bot.id, re])),
        ...(await q(`select '用户画像/' || trust as w from user_profiles where team_id = $1 and content ~* $2`, [bot.teamId, re])),
        ...(await q(`select '团队记忆' as w from team_memories where team_id = $1 and content ~* $2`, [bot.teamId, re])),
        // recall_history 只返回摘要正文；只出现在关键词里的，搜得到但模型看不到
        ...(await q(`select case when summary ~* $2 then '历史摘要' else '历史摘要(仅关键词)' end as w from conversation_episodes where bot_id = $1 and conversation_id <> $3 and (summary ~* $2 or keywords ~* $2)`, [bot.id, re, r.conversationId])),
      ];
      // 取出：第一次请求（系统提示词 + 记忆注入）里有没有；之后的请求里有模型自己说过的话，不算
      inPrompt = reqs.length ? p.needle.test(reqs[0]) : null;
      byTool = toolResults(msgs.map((m) => m.content)).some((t) => p.needle!.test(t));
    }
    const layer = pass ? '' : written === null ? '—' : !written.length ? '写入' : !(inPrompt || byTool) ? '取出' : '答对';
    const result: ProbeResult = { scenario: s.id, probe: p.id, rep, pass: pass && !timedOut, note: timedOut ? '超时' : note, written, inPrompt, byTool, toolsUsed: [...new Set(calls)], layer, reply: reply.slice(0, 500), timedOut };
    console.log(`${pass ? '✅' : '❌'} ${p.id.padEnd(18)} 第${rep}次  写入=${written ? written.join('+') || '无' : '—'}  提示词=${inPrompt ?? '—'}  工具=${byTool ?? '—'}${calls.length ? `（${[...new Set(calls)].join(',')}）` : ''}  ${note}`);
    return result;
  }
}

// ---------------- 报告 ----------------
function report(results: ProbeResult[], meta: Record<string, unknown>) {
  const scenarios = SCENARIOS.filter((s) => !only || only.includes(s.id));
  const L = [`# 长期记忆评测 ${stamp}`, '', '```', JSON.stringify(meta, null, 2), '```', '', '## 预测 vs 实际', '', '| 题目 | 对应不足 | 预测 | 实际通过 | 预测对了吗 | 失败断在 | 说明 |', '|---|---|---|---:|---|---|---|'];
  for (const s of scenarios)
    for (const p of s.probes) {
      const rs = results.filter((r) => r.probe === p.id);
      if (!rs.length) continue;
      const pred = s.PREDICTION[p.id];
      const ok = rs.filter((r) => r.pass).length;
      const majority = ok * 2 > rs.length;
      const layers = [...new Set(rs.filter((r) => !r.pass).map((r) => r.layer))].join('/') || '—';
      L.push(`| \`${p.id}\` | ${s.gap} | ${pred.pass ? '通过' : `失败${pred.layer ? `（${pred.layer}）` : ''}`} | ${ok}/${rs.length} | ${majority === pred.pass ? '✔' : '✘'} | ${layers} | ${pred.why} |`);
    }
  L.push('', '## 明细', '');
  for (const r of results) {
    L.push(`### ${r.pass ? '✅' : '❌'} ${r.probe}（第 ${r.rep} 次）`, '');
    L.push(`- 写入：${r.written ? r.written.join('、') || '无' : '—'}；提示词里：${r.inPrompt ?? '—'}；工具结果里：${r.byTool ?? '—'}；用过的工具：${r.toolsUsed.join('、') || '无'}`);
    if (!r.pass) L.push(`- 问题：${r.note}${r.layer ? `（断在${r.layer}）` : ''}`);
    L.push(`- 回复：${r.reply.replace(/\s+/g, ' ') || '（无）'}`, '');
  }
  return L.join('\n') + '\n';
}

// ---------------- 主流程 ----------------
const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
/** 判定规则改了之后，用已保存的回复重新判分、重出报告（不重跑模型；「写入」「取出」两层沿用原来的） */
function rejudge(file: string) {
  const { meta, results } = JSON.parse(readFileSync(file, 'utf8')) as { meta: Record<string, unknown>; results: ProbeResult[] };
  const probes = new Map(SCENARIOS.flatMap((s) => s.probes.map((p) => [p.id, p] as const)));
  for (const r of results) {
    const p = probes.get(r.probe);
    if (!p || r.timedOut || !r.reply) continue;
    const [pass, note] = p.judge(r.reply);
    r.pass = pass;
    r.note = note;
    r.layer = pass ? '' : r.written === null ? '—' : !r.written.length ? '写入' : !(r.inPrompt || r.byTool) ? '取出' : '答对';
  }
  const out = file.replace(/\.json$/, '-rejudged');
  writeFileSync(`${out}.json`, JSON.stringify({ meta: { ...meta, rejudgedAt: new Date().toISOString() }, results }, null, 2));
  writeFileSync(`${out}.md`, report(results, { ...meta, rejudged: true }));
  console.log(`报告：${out}.md`);
}

async function main() {
  const re = arg('rejudge');
  if (re) return rejudge(re);
  if (!(process.env.EVAL_BASE_URL && process.env.EVAL_MODEL)) throw new Error('需要 EVAL_BASE_URL、EVAL_MODEL（用 evals/with-provider.ts --script evals/memory.ts 跑）');
  // 复盘 3 秒后就跑（默认 3 分钟），评测里等它跑完再继续
  process.env.REFLECT_DELAY_MS = '3000';
  Object.assign(process.env, { ...evalEnv(), ...process.env, DATABASE_URL: evalEnv().DATABASE_URL });
  const scenarios = SCENARIOS.filter((s) => !only || only.includes(s.id));
  if (!scenarios.length) throw new Error('没有要跑的场景');
  console.log(`▶ 模型 ${process.env.EVAL_MODEL}；场景 ${scenarios.map((s) => s.id).join(', ')}；每个 ${repeat} 次`);

  const port = await startProxy(process.env.EVAL_BASE_URL!);
  await startStack();
  const db = new pg.Client({ connectionString: `postgres://openbot:openbot@localhost:5433/${E.db}` });
  await db.connect();
  const redis = new Redis(`redis://localhost:6380/${E.redisDb}`);
  const results: ProbeResult[] = [];
  try {
    for (let rep = 1; rep <= repeat; rep++)
      for (const s of scenarios)
      for (const pr of s.probes) {
        // 每道题一个新团队：用户画像、团队记忆按团队存，题目之间不能串
        const owner = new Client();
        await owner.req('POST', '/api/auth/login', E.owner);
        const team = await owner.req('POST', '/api/teams', { name: `记忆评测-${pr.id}-${rep}` });
        await owner.req('POST', '/api/teams/switch', { teamId: team.id });
        const p = await owner.req('POST', '/api/providers', {
          name: 'Eval',
          kind: process.env.EVAL_KIND || 'openai-compatible',
          baseUrl: `http://127.0.0.1:${port}/p`,
          apiKey: process.env.EVAL_API_KEY || 'none',
          models: [process.env.EVAL_MODEL],
        });
        const memberEmail = `member-${team.id}@eval.local`;
        await owner.req('POST', '/api/teams/current/members', { email: memberEmail, password: 'eval-pass-123', role: 'member' });
        const member = new Client();
        await member.req('POST', '/api/auth/login', { email: memberEmail, password: 'eval-pass-123' });
        await member.req('POST', '/api/teams/switch', { teamId: team.id });
        try {
          results.push(await runProbe(s, pr, rep, owner, member, db, redis, p.id));
        } catch (e: any) {
          console.log(`❌ ${pr.id} 第${rep}次出错：${e.message}`);
          results.push({ scenario: s.id, probe: pr.id, rep, pass: false, note: `出错：${e.message}`, written: null, inPrompt: null, byTool: null, toolsUsed: [], layer: '—', reply: '', timedOut: false });
        }
      }
  } finally {
    redis.disconnect();
    await db.end();
    await stopStack(keep);
  }

  const outDir = path.join(here, 'results');
  mkdirSync(outDir, { recursive: true });
  const meta = { model: process.env.EVAL_MODEL, kind: process.env.EVAL_KIND ?? 'openai-compatible', repeat, scenarios: scenarios.map((s) => s.id) };
  writeFileSync(path.join(outDir, `memory-${stamp}.json`), JSON.stringify({ meta, results }, null, 2));
  writeFileSync(path.join(outDir, `memory-${stamp}.md`), report(results, meta));
  console.log(`\n报告：${path.join(outDir, `memory-${stamp}.md`)}`);
  process.exit(0);
}

if (import.meta.url === `file://${process.argv[1]}`) main().catch((e) => {
  console.error(e);
  process.exit(1);
});
