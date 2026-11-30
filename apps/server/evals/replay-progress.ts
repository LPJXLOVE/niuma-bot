/**
 * 进展检测回放：把本机数据库里真实的长任务逐步喂给进展检测，看它会不会误报、该报的有没有报。
 *
 *   npm run eval:progress -w @openbot/server
 *   npm run eval:progress -w @openbot/server -- --days 30 --min-calls 20 --verbose
 *   npm run eval:progress -w @openbot/server -- --label run_xxx=stuck --label run_yyy=ok
 *
 * 真实记录里有账号、链接、文件内容，只在本机读，不进仓库；人工标注存在 data/eval/progress-labels.json（data/ 不提交）。
 * 改了 src/agent/progress.ts 的判断规则（指纹、阈值）之后跑一遍：
 *   - 标成 ok 的运行触发了提醒 = 误报；标成 stuck 的没触发 = 漏报。有任何一项，退出码为 1。
 *   - 没标注、但触发了提醒的运行列出来，请人看一眼后标注（这样标注会越积越多）。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { createProgressGuard, planGapsOf, STALL_LEVELS, PLAN_STALL_CALLS, type ToolEvent } from '../src/agent/progress.ts';
import { COMPLAINT, eventsOf } from './progress-events.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const arg = (k: string, d?: string) => {
  const i = argv.indexOf(`--${k}`);
  return i >= 0 ? argv[i + 1] : d;
};
const days = Number(arg('days', '14'));
const minCalls = Number(arg('min-calls', '30'));
const verbose = argv.includes('--verbose');
const labelsFile = path.resolve(here, '../../../data/eval/progress-labels.json');

type Label = 'ok' | 'stuck';
const labels: Record<string, { label: Label; note?: string }> = existsSync(labelsFile) ? JSON.parse(readFileSync(labelsFile, 'utf8')) : {};
// --label run_xxx=stuck：记下人工判断
const newLabels = argv.flatMap((a, i) => (argv[i - 1] === '--label' ? [a] : []));
for (const l of newLabels) {
  const [id, v] = l.split('=');
  if (!id || (v !== 'ok' && v !== 'stuck')) throw new Error(`标注格式：--label run_xxx=ok 或 =stuck，收到 ${l}`);
  labels[id] = { label: v, note: labels[id]?.note };
}
if (newLabels.length) {
  mkdirSync(path.dirname(labelsFile), { recursive: true });
  writeFileSync(labelsFile, JSON.stringify(labels, null, 1));
  console.log(`已记下 ${newLabels.length} 条标注 → ${labelsFile}`);
}

function replay(events: ToolEvent[]) {
  const guard = createProgressGuard();
  const steps: { content: any[] }[] = [];
  let maxSinceNew = 0;
  let maxAt = 0;
  let level = 0;
  let firstNudge = -1;
  for (let i = 0; i < events.length; i++) {
    steps.push({ content: [{ type: 'tool-result', ...events[i] }] });
    const c = guard.check(steps);
    if (c.sinceNew > maxSinceNew) {
      maxSinceNew = c.sinceNew;
      maxAt = i + 1;
    }
    if (c.level > 0 && firstNudge < 0) firstNudge = i + 1;
    level = Math.max(level, c.level);
  }
  return { maxSinceNew, maxAt, level, firstNudge };
}


const client = new pg.Client({ connectionString: process.env.DATABASE_URL ?? 'postgres://openbot:openbot@localhost:5433/openbot' });
await client.connect();
const runs = (
  await client.query(
    `select r.id, b.name as bot, r.status, r.created_at, r.conversation_id
       from runs r join bots b on b.id = r.bot_id
      where r.created_at > now() - ($1 || ' days')::interval
      order by r.created_at desc`,
    [String(days)],
  )
).rows;
// 标注过、但超出时间范围的也要回放
const extra = Object.keys(labels).filter((id) => !runs.some((r) => r.id === id));
if (extra.length) runs.push(...(await client.query(`select r.id, b.name as bot, r.status, r.created_at, r.conversation_id from runs r join bots b on b.id = r.bot_id where r.id = any($1)`, [extra])).rows);

// ---- 自动标注（弱信号，人工标注优先）：用户下一条消息在抱怨打转；提醒后被用户停掉 ----
const stalledRuns = new Set(
  (await client.query(`select distinct detail->>'runId' as id from audit_logs where action = 'run.stalled' and created_at > now() - ($1 || ' days')::interval`, [String(days)])).rows.map((r) => r.id),
);
async function autoLabel(r: any): Promise<string | null> {
  if (r.status === 'cancelled' && stalledRuns.has(r.id)) return '提醒后被用户停掉';
  const [last] = (await client.query('select max(seq) as seq from messages where run_id = $1', [r.id])).rows;
  if (last?.seq == null) return null;
  // 只看真人发的消息：委派结果、交接、断点续做这类系统插入的消息不算（它们常带「不要重复」之类的字眼）
  const [next] = (await client.query(`select content from messages where conversation_id = $1 and seq > $2 and role = 'user' and author_user_id is not null order by seq limit 1`, [r.conversation_id, last.seq])).rows;
  const text = typeof next?.content?.content === 'string' ? next.content.content : '';
  if (/^【/.test(text)) return null;
  return COMPLAINT.test(text) ? `用户随后说：「${text.slice(0, 30)}」` : null;
}

const hist = new Map<string, number>();
const bucket = (n: number) => (n >= STALL_LEVELS.nudge ? `≥${STALL_LEVELS.nudge}（会提醒）` : n >= 8 ? '8–11' : n >= 4 ? '4–7' : '0–3');
const planGaps: number[] = [];
const okMax: number[] = [];
const falsePos: string[] = [];
const misses: string[] = [];
const unlabeled: string[] = [];
const suspects: string[] = [];
let suspectNoTrace = 0;
let replayed = 0;
for (const r of runs) {
  const msgs = (await client.query('select content from messages where run_id = $1 order by seq', [r.id])).rows;
  const events = eventsOf(msgs);
  const lab = labels[r.id]?.label;
  const auto = lab ? null : await autoLabel(r);
  if (events.length < minCalls && !lab && !auto) continue;
  // 疑似卡住、却没有可回放的步骤（以前被停掉的任务不保存步骤）：记个数，说明数据缺口
  if (auto && events.length < 3) {
    suspectNoTrace++;
    continue;
  }
  replayed++;
  const res = replay(events);
  hist.set(bucket(res.maxSinceNew), (hist.get(bucket(res.maxSinceNew)) ?? 0) + 1);
  planGaps.push(...planGapsOf(events));
  const line = `${r.id} ${r.bot} ${r.status} 调用=${events.length} 最长无进展=${res.maxSinceNew}（第 ${res.maxAt} 次）级别=${res.level}${res.firstNudge > 0 ? ` 首次提醒在第 ${res.firstNudge} 次` : ''}`;
  if (lab === 'ok' || (!lab && !auto && res.level === 0)) okMax.push(res.maxSinceNew);
  if (lab === 'ok' && res.level > 0) falsePos.push(line);
  else if (lab === 'stuck' && res.level === 0) misses.push(line);
  else if (auto) suspects.push(`${line}\n    疑似卡住：${auto}${res.level > 0 ? '（检测触发了）' : '（检测没有触发）'}`);
  else if (!lab && res.level > 0) unlabeled.push(line);
  if (verbose) console.log(line);
}

// ---- 线上干预的效果（审计记录）：各级提醒多少次、提醒后多少次恢复、看图有没有帮助 ----
const ev = (await client.query(`select action, detail from audit_logs where action in ('run.stalled','run.stall_recovered','run.plan_stalled') and created_at > now() - ($1 || ' days')::interval`, [String(days)])).rows;
await client.end();

// ---- 内置的真实打转（审计日志重建）：每次回放都必须叫停 ----
const fixtureDir = path.resolve(here, '../test/fixtures');
const screens = JSON.parse(readFileSync(path.join(fixtureDir, 'xhs-declaration-screens.json'), 'utf8'));
const stuckRaw = JSON.parse(readFileSync(path.join(fixtureDir, 'xhs-stuck-reconstructed.json'), 'utf8'));
const stuckRes = replay(stuckRaw.events.map((e: any) => (e.output?.screen ? { ...e, output: screens[e.output.screen] } : e)));
if (stuckRes.level < 3) misses.push(`内置：2026-11-30 小红书声明面板打转（重建）最高只到第 ${stuckRes.level} 级，没有叫停`);

const pct = (xs: number[], p: number) => (xs.length ? [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor((xs.length * p) / 100))] : 0);
console.log(`\n回放 ${replayed} 段运行（最近 ${days} 天、至少 ${minCalls} 次工具调用，外加标注过的、疑似卡住的）`);
console.log('最长连续无进展次数：', Object.fromEntries([...hist.entries()].sort()));
const okTop = pct(okMax, 100);
console.log(`阈值余量：正常运行里最长连续无进展最多 ${okTop} 次，第一级提醒在 ${STALL_LEVELS.nudge} 次，余量 ${STALL_LEVELS.nudge - okTop}（P99 ${pct(okMax, 99)}）`);
console.log(`内置真实打转：第一次提醒在第 ${stuckRes.firstNudge} 次调用，最高到第 ${stuckRes.level} 级（共 ${stuckRaw.events.length} 次）`);
console.log(`计划两次推进之间的工具调用数（${planGaps.length} 段）：中位数 ${pct(planGaps, 50)}，P90 ${pct(planGaps, 90)}，P99 ${pct(planGaps, 99)}，最大 ${pct(planGaps, 100)}；超过 ${PLAN_STALL_CALLS} 的 ${planGaps.filter((g) => g > PLAN_STALL_CALLS).length} 段`);

const byLevel = [1, 2, 3].map((l) => ev.filter((e) => e.action === 'run.stalled' && Number(e.detail?.level) === l).length);
const rec = ev.filter((e) => e.action === 'run.stall_recovered');
const recWith = rec.filter((e) => e.detail?.inspected).length;
console.log(
  `线上干预（审计）：提醒 第一级 ${byLevel[0]} 次、第二级 ${byLevel[1]} 次、叫停 ${byLevel[2]} 次；提醒后恢复 ${rec.length} 次（附看图 ${recWith}、没附 ${rec.length - recWith}），恢复率 ${byLevel[0] ? Math.round((rec.length / byLevel[0]) * 100) : 0}%；计划太久没推进（影子模式，没发给 Bot）${ev.filter((e) => e.action === 'run.plan_stalled').length} 次`,
);
console.log(`标注：人工 ${Object.keys(labels).length} 条（${labelsFile}）；自动疑似卡住 ${suspects.length + suspectNoTrace} 段，其中 ${suspectNoTrace} 段没有可回放的步骤`);
if (suspects.length) console.log(`\n疑似卡住（自动判断，请确认后用 --label 标注；人工标注优先）：\n${suspects.join('\n')}`);
if (unlabeled.length) console.log(`\n触发了提醒、还没标注的（看一眼后用 --label 标注）：\n${unlabeled.join('\n')}`);
if (falsePos.length) console.log(`\n✖ 误报（标成 ok 却触发了提醒）：\n${falsePos.join('\n')}`);
if (misses.length) console.log(`\n✖ 漏报（标成 stuck 却没有触发）：\n${misses.join('\n')}`);
if (!falsePos.length && !misses.length) console.log('\n✔ 标注过的运行和内置的真实打转都没有误报、漏报');
process.exit(falsePos.length || misses.length ? 1 : 0);
