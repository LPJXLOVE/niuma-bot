/**
 * 技能检查：凡是要求「确认 / 核对 / 确保……」的地方，都要写明
 *   1. 看到什么才算确认（判定标准：以什么为准、哪里显示什么）；
 *   2. 确认不了怎么办（最多查几次、停下来问用户）。
 * 缺了判定标准，看到什么都觉得不够，Bot 就会原地反复核对（2026-11-30 小红书 AI 声明面板，
 * 「必须确认设置生效」让 Bot 开关同一个面板 20 多轮）。
 *
 * 用确定性规则：每次保存都能跑、不花钱、结果说得清；只提示，不拦截保存。
 * 规则在真实技能上校准过（见 test/93-skill-lint.test.ts），误报宁可少。
 */

export interface SkillLintWarning {
  /** 要求确认的那句话（截短） */
  excerpt: string;
  /** 所在小节标题 */
  section: string;
  missing: Array<'evidence' | 'fallback'>;
}

/**
 * 「要求确认某件事」，而且结果词是含糊的：生效、成功、正确、无误、到位、设置好……
 * 这类词没说清在哪里看到什么，最容易让 Bot 反复核对。
 * 具体的核对（「核对昵称和抖音号」「无缺字、无遮挡」）本身就是可观察的标准，不算。
 * 排除：已确认的（形容词）、无法确认……时（这是兜底规则本身）、……的（修饰语）。
 */
const VERIFY =
  /(?<![已经被未]|无法|不能|没法|没有)(?:确认|核对|核验|核实|验证|确保|检查)[^。；;\n]{0,16}?(?:生效|成功|设置好|已设置|正确|无误|到位|没问题)(?!的)|\b(?:verify|confirm|ensure|make sure)\b[^.\n]{0,40}\b(?:works?|succeeded|successful(?:ly)?|correct(?:ly)?|took effect|takes effect|applied|is set)\b/i;

/** 不是要求：否定句（「不把检查通过等同于……」） */
const NOT_A_REQUIREMENT = /^(?:不|别|不要|不能|勿)把/;

/** 判定标准：以……为准、看到 / 显示 / 出现……、凭证、对勾、字样…… */
const EVIDENCE =
  /以[^。；;\n]{1,40}?为准|看到|看见|显示|出现|字样|对勾|勾选状态|截图|凭证|读数|返回(?:值|结果)?|状态(?:为|是|变成)|标记为|链接|编号|\bID\b|列表里|页面上|退出码|exit code|shows?|displays?|appears?|returns?/i;

/** 确认不了怎么办：上限、停下来、问用户、否则…… */
const FALLBACK =
  /(?:确认|看|找|核对|判断|看清)(?:不了|不到|不清)|无法(?:确认|判断|核实|看清)|不能确认|没法确认|看不清|最多|仍(?:然)?(?:无法|不能|没有|确认不了)|否则|停下|暂停|问用户|请用户|告诉用户|向用户(?:说明|报告|确认)|request_human_takeover|不能绕过|失败(?:就|时|则)|不通过(?:就|时|则)|if (?:not|you can't|unable)|otherwise|ask the user|stop/i;

interface Section {
  title: string;
  body: string;
}

function sectionsOf(content: string): Section[] {
  const out: Section[] = [];
  let cur: Section = { title: '（开头）', body: '' };
  for (const line of content.split('\n')) {
    const h = line.match(/^#{1,6}\s+(.+)/);
    if (h) {
      if (cur.body.trim()) out.push(cur);
      cur = { title: h[1].trim(), body: '' };
    } else cur.body += `${line}\n`;
  }
  if (cur.body.trim()) out.push(cur);
  return out;
}

/** 一段里按句号、分号、换行切成句子 */
const sentencesOf = (body: string) => body.split(/(?<=[。；;！!？?])|\n/).map((s) => s.trim()).filter(Boolean);

/**
 * 检查一份技能。判定标准、兜底写在同一句或同一小节里都算写了
 * （技能常常把「怎么确认」集中写在一节里，逐句要求会误报）。
 */
export function lintSkill(content: string): SkillLintWarning[] {
  const warnings: SkillLintWarning[] = [];
  for (const sec of sectionsOf(content)) {
    const secEvidence = EVIDENCE.test(sec.body);
    const secFallback = FALLBACK.test(sec.body);
    for (const s of sentencesOf(sec.body)) {
      const clause = s.replace(/^[-*\d.、\s]+/, '');
      if (!VERIFY.test(clause) || NOT_A_REQUIREMENT.test(clause)) continue;
      const missing: SkillLintWarning['missing'] = [];
      if (!EVIDENCE.test(s) && !secEvidence) missing.push('evidence');
      if (!FALLBACK.test(s) && !secFallback) missing.push('fallback');
      if (missing.length) warnings.push({ excerpt: s.replace(/^[-*\d.、\s]+/, '').slice(0, 80), section: sec.title, missing });
    }
  }
  return warnings;
}

/** 给人和 Bot 看的说明 */
export function lintMessage(warnings: SkillLintWarning[]): string {
  if (!warnings.length) return '';
  const what = { evidence: '看到什么才算确认', fallback: '确认不了怎么办' } as const;
  const lines = warnings.slice(0, 8).map((w) => `- 「${w.section}」里「${w.excerpt}」：没写${w.missing.map((m) => what[m]).join('、也没写')}`);
  return [
    `这份技能里有 ${warnings.length} 处要求确认，但没写清怎么算确认：`,
    ...lines,
    ...(warnings.length > 8 ? [`- ……还有 ${warnings.length - 8} 处`] : []),
    '建议补上：以哪里显示什么为准（判定标准），以及最多查几次、确认不了就停下来问用户。不写的话，执行时容易原地反复核对。',
  ].join('\n');
}
