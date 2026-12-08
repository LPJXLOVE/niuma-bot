/**
 * 把 Bot 的技能同步成本机 Agent 原生的技能文件夹：
 * Claude Code → .claude/skills，Codex / Antigravity → .agents/skills，DeepSeek Harness → .dsh/skills。
 * 每个文件夹里放 SKILL.md、附带文件和 .openbot-managed 标记；只会清理带标记的文件夹。
 */
import { createHash } from 'node:crypto';
import { mkdir, readdir, rm, stat, writeFile, readFile } from 'node:fs/promises';
import path from 'node:path';
import { listFiles, skillDir } from './skill-files.js';
import { getAcpPreset } from '../agent/adapters/acp-presets.js';

const MARK = '.openbot-managed';

export const nativeSkillsDir = (cwd: string, engine: string) => {
  const presetDir = getAcpPreset(engine)?.skillsDir;
  const root = presetDir ?? (engine === 'codex' || engine === 'antigravity' ? '.agents' : '.claude');
  return path.join(cwd, root, 'skills');
};

export function skillSlug(name: string) {
  return /^[a-z0-9-]{1,64}$/.test(name) ? name : `skill-${createHash('sha1').update(name).digest('hex').slice(0, 8)}`;
}

export interface NativeSkill { id: string; name: string; description: string; content: string }

export async function syncNativeSkills(cwd: string, engine: string, skills: NativeSkill[], filesRoot: (id: string) => string = skillDir) {
  const root = nativeSkillsDir(cwd, engine);
  const want = new Map(skills.map((s) => [skillSlug(s.name), s]));
  const existing = await readdir(root).catch(() => [] as string[]);
  const managed = async (d: string) => !!(await stat(path.join(root, d, MARK)).catch(() => null));
  for (const d of existing) {
    if (!want.has(d) && (await managed(d))) await rm(path.join(root, d), { recursive: true, force: true });
  }
  for (const [slug, s] of want) {
    const dir = path.join(root, slug);
    const exists = existing.includes(slug);
    if (exists && !(await managed(slug))) continue; // 用户自己的文件夹，不碰
    const desc = `${s.description || s.name}（Niuma Bot 技能「${s.name}」，用户输入 /${s.name} 时会附上全文）`.replace(/\s+/g, ' ');
    const md = `---\nname: ${slug}\ndescription: ${JSON.stringify(desc)}\n---\n\n${s.content}\n`;
    const files = await listFiles(filesRoot(s.id));
    // 内容没变就不重写，避免每次运行都动文件
    const sig = createHash('sha1').update(md).update(JSON.stringify(files)).digest('hex');
    if (exists && (await readFile(path.join(dir, MARK), 'utf8').catch(() => '')) === sig) continue;
    await rm(dir, { recursive: true, force: true });
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'SKILL.md'), md);
    for (const f of files) {
      const dest = path.join(dir, ...f.path.split('/'));
      await mkdir(path.dirname(dest), { recursive: true });
      await writeFile(dest, await readFile(path.join(filesRoot(s.id), ...f.path.split('/'))));
    }
    await writeFile(path.join(dir, MARK), sig);
  }
}
