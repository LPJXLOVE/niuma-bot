export interface SkillSummary {
  name: string;
  description: string;
}

function cjkBigrams(text: string): string[] {
  const out = new Set<string>();
  for (const run of text.match(/[\u4e00-\u9fff]{2,}/g) ?? []) {
    for (let i = 0; i < run.length - 1; i++) out.add(run.slice(i, i + 2));
  }
  return [...out];
}

/**
 * 零 Token 成本的技能预匹配：仅在当前用户请求与某个技能名称或描述高度匹配时返回（高阈值，宁缺毋滥）。
 * 如果用户已经通过 /技能名 显式调用，则不再重复提示。
 */
export function matchSkills<T extends SkillSummary>(skills: T[], query: string, limit = 2): T[] {
  const q = query.trim();
  if (!skills.length || !q) return [];
  if (q.startsWith('【用户调用了技能 /')) return [];

  const lower = q.toLowerCase();
  const words = [...new Set(lower.split(/[\s,，、;；。！？?!:：()（）【】[\]「」"'`\/]+/).filter((w) => w.length >= 2))];
  const bigrams = cjkBigrams(lower).filter((bg) => !words.includes(bg));
  if (!words.length && !bigrams.length) return [];

  return skills
    .map((s) => {
      const nameLower = s.name.toLowerCase();
      // 用户已显式写了 /技能名 时不重复提醒
      if (lower.includes(`/${nameLower}`)) return { s, score: 0 };
      const descLower = (s.description ?? '').toLowerCase();
      let score = 0;
      if (nameLower.length >= 2 && lower.includes(nameLower)) score += 10;
      for (const w of words) {
        if (nameLower.includes(w)) score += 4;
        if (descLower.includes(w)) score += 2;
      }
      for (const bg of bigrams) {
        if (nameLower.includes(bg)) score += 3;
        if (descLower.includes(bg)) score += 1;
      }
      return { s, score };
    })
    .filter((x) => x.score >= 4)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((x) => x.s);
}

export function skillMatchHint(skills: SkillSummary[], query: string, mode: 'model' | 'external'): string {
  const hits = matchSkills(skills, query, 2);
  if (!hits.length) return '';
  const list = hits.map((s) => (s.description ? `/${s.name}（${s.description}）` : `/${s.name}`)).join('、');
  return mode === 'model'
    ? `## 建议优先加载的技能\n当前请求与以下技能高度匹配，动手前请先调用 use_skill 加载完整操作说明：${list}。`
    : `## 建议优先参考的技能\n当前请求与以下技能高度匹配，动手前请先查阅对应的 SKILL.md 完整说明：${list}。`;
}
