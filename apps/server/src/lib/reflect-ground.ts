/**
 * 复盘出的记忆是不是出自用户本人的话（不依赖数据库，单元测试可以直接用）。
 *
 * 为什么需要：一次运行读过网页、命令输出之类的外部内容后，复盘写的记忆默认要用户确认，
 * 防止外部内容里的指令经由助理的转述变成长期记忆。但多数记忆其实是用户亲口说的要求，
 * 拦下它们只是误报。这里逐条核对：记忆能在用户原话里找到出处，就不必再确认。
 *
 * 不相信模型的自我声明：模型给出的引文必须逐字出现在某条用户发言里，
 * 而且记忆正文要能在那条发言里找到：大部分字词对得上（覆盖率），并且没有一整段对不上的文字（最长空隙）。
 * 意译只会留下零散的几个字对不上；在用户原话后面夹带一句指令，会留下一整段对不上的文字。
 * 剩下的风险：不超过 MAX_GAP 个字的夹带挡不住。这条路径上复盘模型本来就看不到工具结果，
 * 外部内容要先经助理转述才进得来，所以接受这个余量；改得太多的意译会落回「待确认」，是安全的一侧。
 * 只认用户发言（不认助理发言），助理转述的外部内容拿不到这个通道。
 */

const norm = (s: string) => s.replace(/[\s，。,.!！？?：:；;“”"'、（）()【】\[\]「」《》<>…—\-_/`*#]/g, '').toLowerCase();

/** 记忆正文里描述归属的套话，不算内容 */
const FRAMING = /^(用户|我们|老板|团队)?(本人)?(明确)?(要求|希望|偏好|喜欢|习惯|规定|约定|指定|说过|表示|强调|提醒|不希望|不喜欢|不接受)?/;

const bigrams = (s: string) => {
  const out: string[] = [];
  for (let i = 0; i < s.length - 1; i++) out.push(s.slice(i, i + 2));
  return out;
};

/** 引文最短多少个字（标点空白不算）：太短的引文（「好的」「可以」）什么都能对上 */
export const MIN_EVIDENCE = 6;
/** 记忆正文里至少多少比例的二字组要出现在被引用的那条用户发言里 */
export const MIN_COVERAGE = 0.6;
/** 记忆正文里最多允许连续几个字在那条用户发言里找不到 */
export const MAX_GAP = 5;

function bodyCoveredBy(body: string, source: string): boolean {
  const grams = bigrams(body);
  if (!grams.length) return false;
  // 每个字只要所在的某个二字组出现在用户发言里，就算对得上
  const covered = new Array<boolean>(body.length).fill(false);
  let hit = 0;
  grams.forEach((g, i) => {
    if (source.includes(g)) {
      hit++;
      covered[i] = covered[i + 1] = true;
    }
  });
  if (hit / grams.length < MIN_COVERAGE) return false;
  let gap = 0;
  for (const c of covered) {
    gap = c ? 0 : gap + 1;
    if (gap > MAX_GAP) return false;
  }
  return true;
}

/**
 * @param content 记忆正文
 * @param evidence 模型给出的用户原话摘抄
 * @param userTexts 这次复盘里用户本人说的话（已经去掉定时任务带进来的外部数据、其他 Bot 交回的结果）
 */
export function groundedInUser(content: string, evidence: unknown, userTexts: string[]): boolean {
  if (typeof evidence !== 'string') return false;
  const ev = norm(evidence);
  if (ev.length < MIN_EVIDENCE) return false;
  const source = userTexts.map(norm).find((u) => u.includes(ev));
  if (!source) return false;
  const body = norm(content).replace(FRAMING, '');
  return bodyCoveredBy(body, source);
}

/**
 * remember / update_memory 工具专用：无需模型手抄 evidence，直接核对记忆正文是否出自某条用户原话。
 * 只要某条用户发言能以 >=60% 二元组覆盖率且最大连续空隙 <=5 字覆盖记忆正文（至少 6 字），即判定为用户亲口提出，
 * 即使本轮读过网页/邮件也自动放行，消除误报；外部网页注入的内容因不在用户发言里，仍会被拦截进待确认。
 */
export function isGroundedInUserUtterances(content: string, userTexts: string[]): boolean {
  const body = norm(content).replace(FRAMING, '');
  if (body.length < MIN_EVIDENCE) return false;
  return userTexts.map(norm).some((source) => source.length >= MIN_EVIDENCE && bodyCoveredBy(body, source));
}
