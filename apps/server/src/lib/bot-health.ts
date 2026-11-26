/**
 * 确定性配置健康检查与运行时防呆：
 * 1. 切换引擎时清洗明显跨引擎残留的 model 配置（如 claude-code 配了 gpt-*）；
 * 2. 运行前为引用了已删除 bot_xxx 的记忆自动附注失效提示，防止盲调 delegate_task 报错；
 * 3. /api/inbox 轻量配置漂移巡检（模型引擎错配、缺失技能引用、悬空 Bot ID 引用）。
 */
import { and, eq, inArray } from 'drizzle-orm';
import { db, schema } from '../db/index.js';
import type { MemoryRow } from './memory.js';

export interface HealthAlert {
  kind: 'connector' | 'bot_config';
  title: string;
  detail: string;
  href: string;
}

const BOT_ID_RE = /\bbot_[a-z0-9]{12,24}\b/g;

/** 明显属于某个引擎家族的模型名模式，用于检测跨引擎配置残留 */
const NON_CLAUDE_MODEL_RE = /^(?:gpt-|o1\b|o3\b|o4\b|chatgpt-|gemini-|deepseek-)/i;
const NON_CODEX_MODEL_RE = /^(?:claude-|opus\b|sonnet\b|haiku\b|gemini-|deepseek-)/i;

/** 判断 agentConfig.model 是否与指定本机引擎明显冲突 */
export function isModelIncompatibleWithEngine(engine: string, model: string | null | undefined): boolean {
  const m = model?.trim();
  if (!m) return false;
  if (engine === 'claude-code') return NON_CLAUDE_MODEL_RE.test(m);
  if (engine === 'codex') return NON_CODEX_MODEL_RE.test(m);
  return false;
}

/** 切换引擎或保存配置时清洗不兼容的模型字段 */
export function sanitizeAgentModelForEngine(engine: string, model: string | null | undefined): string | undefined {
  const m = model?.trim();
  if (!m) return undefined;
  return isModelIncompatibleWithEngine(engine, m) ? undefined : m;
}

/** 从文本中提取显式引用的 `/技能名`（仅匹配明确作为斜杠技能提及的中文/技能词，避免误伤文件路径和 URL） */
export function extractReferencedSkillNames(text: string): string[] {
  if (!text) return [];
  const found = new Set<string>();
  // 匹配形式：
  // 1) 「/科技短视频出片 技能」或「可用 /科技短视频出片」或「按 ... /科技短视频出片」
  // 2) 独立的中文斜杠命令（不含子路径斜杠，前后非字母数字/点/斜杠）
  const re = /(?:^|[\s（(「『与和及、，,])\/([\u4e00-\u9fa5][\u4e00-\u9fa5A-Za-z0-9_-]{1,31})(?=$|[\s）)」』、，,。；;])/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const name = m[1].trim();
    if (name && !/^(?:技能|目录|文件|路径|草稿|正文|封面|测试|本地|云端)$/.test(name)) {
      found.add(name);
    }
  }
  return [...found];
}

/** 提取文本中提到的所有 bot_xxx ID */
export function extractBotIds(text: string): string[] {
  if (!text) return [];
  return [...new Set(text.match(BOT_ID_RE) ?? [])];
}

/** 为包含已删除 Bot ID 的记忆附注失效提示（纯视图转换，不修改数据库） */
export function annotateStaleBotReferences(memories: MemoryRow[], activeBotIds: Set<string>): MemoryRow[] {
  if (!memories.length) return memories;
  return memories.map((m) => {
    const stale = extractBotIds(m.content).filter((id) => !activeBotIds.has(id));
    if (!stale.length) return m;
    return {
      ...m,
      content: `${m.content}\n（⚠️ 系统提示：以上提及的 ${stale.join('、')} 已不在当前团队，委派前请先调用 list_bots 选择现役成员）`,
    };
  });
}

/** 轻量巡检团队内所有 Bot 的确定性配置漂移（无问题时返回空数组） */
export async function collectBotHealthAlerts(teamId: string): Promise<HealthAlert[]> {
  const bots = await db
    .select({
      id: schema.bots.id,
      name: schema.bots.name,
      engine: schema.bots.engine,
      role: schema.bots.role,
      agentConfig: schema.bots.agentConfig,
    })
    .from(schema.bots)
    .where(eq(schema.bots.teamId, teamId));

  if (!bots.length) return [];
  const botIds = bots.map((b) => b.id);
  const activeSet = new Set(botIds);

  const [skillRows, routineRows, memRows] = await Promise.all([
    db.select({ botId: schema.skills.botId, name: schema.skills.name }).from(schema.skills).where(inArray(schema.skills.botId, botIds)),
    db
      .select({ botId: schema.routines.botId, name: schema.routines.name, prompt: schema.routines.prompt })
      .from(schema.routines)
      .where(and(inArray(schema.routines.botId, botIds), eq(schema.routines.enabled, true))),
    db
      .select({ botId: schema.memories.botId, content: schema.memories.content })
      .from(schema.memories)
      .where(and(inArray(schema.memories.botId, botIds), eq(schema.memories.trust, 'trusted'))),
  ]);

  const skillsByBot = new Map<string, Set<string>>();
  for (const s of skillRows) {
    const set = skillsByBot.get(s.botId) ?? new Set<string>();
    set.add(s.name.toLowerCase());
    skillsByBot.set(s.botId, set);
  }
  const routinesByBot = new Map<string, { name: string; prompt: string }[]>();
  for (const r of routineRows) {
    const arr = routinesByBot.get(r.botId) ?? [];
    arr.push({ name: r.name, prompt: r.prompt });
    routinesByBot.set(r.botId, arr);
  }
  const memsByBot = new Map<string, string[]>();
  for (const m of memRows) {
    const arr = memsByBot.get(m.botId) ?? [];
    arr.push(m.content);
    memsByBot.set(m.botId, arr);
  }

  const alerts: HealthAlert[] = [];

  for (const bot of bots) {
    const href = `/b/${bot.id}/settings`;

    // 1. 跨引擎模型错配
    const cfgModel = bot.agentConfig?.model?.trim();
    if (isModelIncompatibleWithEngine(bot.engine, cfgModel)) {
      alerts.push({
        kind: 'bot_config',
        title: `Bot「${bot.name}」的模型与引擎不匹配`,
        detail: `当前引擎为 ${bot.engine}，但模型填着 ${cfgModel}，建议清空或改回兼容模型`,
        href,
      });
    }

    // 2. 缺失的斜杠技能引用
    const installed = skillsByBot.get(bot.id) ?? new Set<string>();
    const refTexts = [bot.role ?? '', ...(routinesByBot.get(bot.id) ?? []).map((r) => r.prompt)];
    const missingSkills = [...new Set(refTexts.flatMap(extractReferencedSkillNames))].filter((n) => !installed.has(n.toLowerCase()));
    if (missingSkills.length) {
      alerts.push({
        kind: 'bot_config',
        title: `Bot「${bot.name}」引用了未安装的技能`,
        detail: `配置或定时任务中提到 /${missingSkills.slice(0, 3).join('、/')}，但该 Bot 尚未安装`,
        href,
      });
    }

    // 3. 悬空 Bot ID 引用（角色或记忆指向已删除成员）
    const staleRefs = new Set<string>();
    for (const id of extractBotIds(bot.role ?? '')) if (!activeSet.has(id)) staleRefs.add(id);
    for (const txt of memsByBot.get(bot.id) ?? []) {
      for (const id of extractBotIds(txt)) if (!activeSet.has(id)) staleRefs.add(id);
    }
    if (staleRefs.size) {
      const list = [...staleRefs].slice(0, 3).join('、');
      alerts.push({
        kind: 'bot_config',
        title: `Bot「${bot.name}」引用了已删除的成员`,
        detail: `角色或记忆中仍包含 ${list}（运行前已自动提示换人，建议清理旧引用）`,
        href,
      });
    }
  }

  return alerts.slice(0, 10);
}

/**
 * 从失败/中断的子任务消息和 artifacts 中汇总中断前已落盘的文件与最后实质汇报，
 * 避免子进程（例如退出码 143 / Worker 重启）其实已做好成片，父 Bot 却只看到“进程中断”而盲目停摆。
 */
export function buildDelegationFailureSummary(
  error: string,
  opts: { artifactPaths?: string[]; tailMessages?: Array<{ role: string; content: unknown }> },
): string {
  const baseErr = error.trim() || '未知错误';
  const files = new Set<string>();
  for (const p of opts.artifactPaths ?? []) {
    if (p?.trim()) files.add(p.trim());
  }

  let lastSubstantive = '';
  const msgs = opts.tailMessages ?? [];
  for (const m of msgs) {
    if (m.role !== 'assistant') continue;
    const raw = (m.content as any)?.content ?? m.content;
    if (typeof raw === 'string') {
      const s = raw.trim();
      if (s && !s.startsWith('⚠️ 任务')) lastSubstantive = s;
    } else if (Array.isArray(raw)) {
      const texts: string[] = [];
      for (const p of raw) {
        if (p?.type === 'text' && typeof p.text === 'string' && p.text.trim()) {
          texts.push(p.text.trim());
        } else if (p?.type === 'tool-call' && p.input && typeof p.input === 'object') {
          const inp = p.input as any;
          if (p.toolName === 'edit_files' && Array.isArray(inp.changes)) {
            for (const c of inp.changes) if (c?.kind !== 'delete' && c?.path) files.add(String(c.path));
          } else if (['Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'write_file', 'cloud_write_file'].includes(p.toolName)) {
            const fp = inp.file_path ?? inp.path;
            if (fp) files.add(String(fp));
          } else if (p.toolName === 'deliver_files' && Array.isArray(inp.files)) {
            for (const f of inp.files) {
              const fp = typeof f === 'string' ? f : f?.path;
              if (fp) files.add(String(fp));
            }
          }
        }
      }
      const joined = texts.join('\n').trim();
      if (joined && !joined.startsWith('⚠️ 任务')) lastSubstantive = joined;
    }
  }

  const fileList = [...files].slice(0, 12);
  if (!fileList.length && !lastSubstantive) return baseErr;

  const lines = [baseErr, '', '【系统自动核查 · 中断前遗留线索】'];
  if (fileList.length) {
    lines.push(`- 已发现产出文件（${files.size} 个${files.size > fileList.length ? `，展示前 ${fileList.length} 个` : ''}）：`);
    for (const fp of fileList) lines.push(`  - ${fp}`);
  }
  if (lastSubstantive) {
    const snippet = lastSubstantive.replace(/\s+/g, ' ').slice(0, 420);
    lines.push(`- 中断前最后实质汇报：${snippet}${lastSubstantive.length > 420 ? '…' : ''}`);
  }
  lines.push('⚠️ 指示：子进程虽异常退出，但上述产物可能已完成或接近完成。请先核验这些文件是否齐备；若核心交付物与 QA 已就绪，请直接承接后续步骤，勿盲目报失败停摆或从头重做。');
  return lines.join('\n');
}
