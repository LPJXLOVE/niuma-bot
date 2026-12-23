/**
 * 确定性动作配方提取与 L3 自愈脚本编译建议（Script Compilation & Self-Healing）。
 *
 * 当高频网页流程（如多平台发布）在历史轨迹里反复消耗大量 browser_run 步数时：
 * - 从成功执行的 browser_navigate / browser_run 中确定性提取「按域名分组的稳定步骤配方」
 * - 产出带「失败自愈协议」的 L3 技能建议（优先跑确定性脚本/配方 → 某步选择器失效时输出定位现场 → LLM 仅接管失败步骤并热修复）
 */
import type { ExecutionProfile, TraceMessage } from './run-telemetry.js';

export interface RecipeStep {
  action: string;
  url?: string;
  targetText?: string;
  expectText?: string[];
  expectUrl?: string;
  expectGone?: string;
}

export interface DomainRecipe {
  domain: string;
  entryUrls: string[];
  steps: RecipeStep[];
}

function hostOf(url: unknown): string | null {
  if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) return null;
  try {
    const h = new URL(url).hostname.toLowerCase();
    return h && h !== 'localhost' && h !== '127.0.0.1' ? h : null;
  } catch {
    return null;
  }
}

/** 从真实执行轨迹中提取成功的网页操作配方（按域名分组） */
export function extractSuccessfulRecipes(messages: TraceMessage[]): DomainRecipe[] {
  const sorted = [...messages].sort((a, b) => a.seq - b.seq);
  const byDomain = new Map<string, { entryUrls: Set<string>; steps: RecipeStep[] }>();
  let currentDomain: string | null = null;

  const ensure = (d: string) => {
    let entry = byDomain.get(d);
    if (!entry) {
      entry = { entryUrls: new Set<string>(), steps: [] };
      byDomain.set(d, entry);
    }
    return entry;
  };

  for (let i = 0; i < sorted.length; i++) {
    const m = sorted[i];
    if (m.role !== 'assistant') continue;
    const parts = Array.isArray(m.content?.content) ? m.content.content : [];
    const tcs = parts.filter((p: any) => p && typeof p === 'object' && p.type === 'tool-call');
    if (!tcs.length) continue;

    const resultsById = new Map<string, any>();
    const nextMsg = sorted[i + 1];
    if (nextMsg?.role === 'tool' && Array.isArray(nextMsg.content?.content)) {
      for (const p of nextMsg.content.content) {
        if (p?.type === 'tool-result' && p.toolCallId) resultsById.set(String(p.toolCallId), p.output?.value ?? p.output);
      }
    }

    for (const tc of tcs) {
      const name = String(tc.toolName ?? '');
      const inp = tc.input ?? {};
      const out = tc.toolCallId ? resultsById.get(String(tc.toolCallId)) : undefined;

      if (name === 'browser_navigate') {
        const h = hostOf(inp.url) ?? hostOf(out?.url);
        if (h && !out?.error) {
          currentDomain = h;
          const e = ensure(h);
          if (typeof inp.url === 'string') e.entryUrls.add(inp.url.split('?')[0]);
        }
        continue;
      }

      if (name === 'browser_run') {
        if (out?.run?.ok !== true) continue;
        const outHost = hostOf(out?.url);
        const steps = Array.isArray(inp.steps) ? inp.steps : [];
        for (const st of steps) {
          const stepHost = hostOf(st?.url) ?? outHost ?? currentDomain;
          if (!stepHost) continue;
          currentDomain = stepHost;
          const e = ensure(stepHost);
          if (st?.action === 'navigate' && typeof st.url === 'string') {
            e.entryUrls.add(st.url.split('?')[0]);
          }
          if (st?.action === 'wait' && !st?.expect) continue;
          const rec: RecipeStep = { action: String(st?.action ?? 'unknown') };
          if (typeof st?.url === 'string') rec.url = st.url.split('?')[0];
          const targetText = st?.target?.text ?? st?.target?.label ?? st?.target?.placeholder;
          if (typeof targetText === 'string' && targetText.trim()) rec.targetText = targetText.trim().slice(0, 60);
          if (st?.expect?.text) {
            rec.expectText = (Array.isArray(st.expect.text) ? st.expect.text : [st.expect.text]).map(String).slice(0, 4);
          }
          if (typeof st?.expect?.url === 'string') rec.expectUrl = st.expect.url;
          if (typeof st?.expect?.gone === 'string') rec.expectGone = st.expect.gone;
          if (e.steps.length < 18) e.steps.push(rec);
        }
      }
    }
  }

  return [...byDomain.entries()]
    .filter(([, v]) => v.steps.length >= 3)
    .map(([domain, v]) => ({
      domain,
      entryUrls: [...v.entryUrls].slice(0, 4),
      steps: v.steps,
    }))
    .sort((a, b) => b.steps.length - a.steps.length);
}

/** 判断本次任务是否值得建议编译为确定性自愈脚本（L3） */
export function shouldSuggestScriptCompilation(profile: ExecutionProfile, recipes: DomainRecipe[]): boolean {
  if (!recipes.length) return false;
  const br = profile.byTool.find((t) => t.toolName === 'browser_run');
  const browserHeavy = Boolean(br && br.calls >= 8 && br.totalSec >= 120);
  const hasSubstantialRecipe = recipes.some((r) => r.steps.length >= 4);
  return browserHeavy && hasSubstantialRecipe;
}

/** 生成带「失败自愈协议」的 L3 确定性脚本技能建议内容 */
export function buildSelfHealingSkillDraft(opts: {
  botName: string;
  profile: ExecutionProfile;
  recipes: DomainRecipe[];
}): { title: string; reason: string; name: string; description: string; content: string } {
  const topDomains = opts.recipes.slice(0, 3).map((r) => r.domain);
  const title = `编译「${opts.botName}」确定性网页自愈脚本`;
  const reason = `本次任务在 ${topDomains.join('、')} 上耗时 ${opts.profile.totalDurationSec}s（${opts.profile.totalSteps} 步），已提取出 ${opts.recipes.length} 个站点的成功操作配方，适合固化为确定性 Playwright 脚本并开启失败自愈。`;
  const name = `${opts.botName.replace(/[^a-zA-Z0-9_\-一-龥]+/g, '-').slice(0, 20)}-自愈脚本`;
  const description = `针对 ${topDomains.join(' / ')} 的确定性操作配方与失败自愈协议（优先脚本执行，异常时单步接管并热修复）`;

  const recipeSections = opts.recipes.slice(0, 3).map((r) => {
    const urls = r.entryUrls.length ? `直达入口：${r.entryUrls.join('、')}\n` : '';
    const stepLines = r.steps
      .slice(0, 12)
      .map((s, idx) => {
        const parts = [`${idx + 1}. \`${s.action}\``];
        if (s.url) parts.push(`url=${s.url}`);
        if (s.targetText) parts.push(`target="${s.targetText}"`);
        if (s.expectText?.length) parts.push(`expect=[${s.expectText.join(' / ')}]`);
        if (s.expectUrl) parts.push(`expectUrl="${s.expectUrl}"`);
        if (s.expectGone) parts.push(`expectGone="${s.expectGone}"`);
        return parts.join(' ');
      })
      .join('\n');
    return `### ${r.domain}\n${urls}${stepLines}`;
  });

  const content = [
    `# ${name}`,
    '',
    '## 执行与失败自愈协议（L3）',
    '1. **优先确定性执行**：按下方已验证的直达入口与步骤配方合并执行（或编译为复用云电脑已登录态的 Playwright 脚本运行），避免大模型逐点击探索。',
    '2. **单步异常自愈**：若某一步因页面改版/弹窗/选择器失效报错，立刻停止该步重试，输出失败步骤编号、当前 URL 与快照，仅由模型接管完成当前卡点步骤，随后恢复后续配方。',
    '3. **自动回写更新**：任务结束后由工艺复盘自动更新失效标志词与选择器，避免下次重复报错。',
    '',
    '## 已提取的实测成功配方',
    ...recipeSections,
  ].join('\n');

  return { title, reason, name, description, content };
}
