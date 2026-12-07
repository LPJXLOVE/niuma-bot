/**
 * Bot 之间交接文件：委派时带过去的、子任务交回来的。
 *
 * 文件可能在两个地方：团队的云电脑（/workspace/…），或本机 Agent（Codex / Claude Code）的工作目录。
 * - 模型 Bot 只读得到云电脑；
 * - 本机 Agent 读得到本机（团队里其他本机 Agent 的目录也行），云电脑上的要先取回来。
 * 对方读不到时，系统复制一份到它读得到的地方，返回新路径。
 */
import { mkdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { schema } from '../db/index.js';
import { getSandbox, sandboxCall } from '../sandbox/index.js';
import { agentRoot, teamAgentRoots } from './bot-files.js';
import { isOthersPrivate, privateDirOf } from './bot-dir.js';

type Bot = typeof schema.bots.$inferSelect;
export interface Handed { from: string; to: string; copied: boolean; error?: string }

const MAX = 50 * 1024 * 1024;
const local = (b: Bot) => b.engine !== 'model';
const safe = (s: string) => s.replace(/[^\w一-龥.-]+/g, '_').slice(0, 40) || 'bot';

/** 这个路径在哪：云电脑 / 本机（返回绝对路径）；不认识的返回 null */
async function locate(giver: Bot, p: string): Promise<{ where: 'cloud' | 'host'; path: string; private?: boolean } | null> {
  if (p.startsWith('/workspace/') || (!local(giver) && !path.isAbsolute(p))) {
    const norm = path.posix.normalize(p.startsWith('/workspace/') ? p : `/workspace/${p}`);
    // 自己的私有目录里的文件：别的 Bot 读不到，交接时要复制到共享区（见下面）
    return { where: 'cloud', path: norm, private: norm === privateDirOf(giver.id) || norm.startsWith(`${privateDirOf(giver.id)}/`) };
  }
  const abs = path.resolve(agentRoot(giver), p);
  const real = await realpath(abs).catch(() => null);
  if (!real) return null;
  // 只交接团队里本机 Agent 工作目录中的文件（不让 Bot 借交接读别的地方）
  for (const r of await teamAgentRoots(giver.teamId)) {
    const root = await realpath(r.root).catch(() => r.root);
    if (real === root || real.startsWith(root + path.sep)) return { where: 'host', path: real };
  }
  return null;
}

/** 本机 Agent 读不读得到这个本机文件：自己的目录、团队其他本机 Agent 的目录（Codex 能读；Claude Code 用 --add-dir） */
const hostReadable = (receiver: Bot) => local(receiver);

export async function handoffFiles(giver: Bot, receiver: Bot, paths: string[], tag: string): Promise<Handed[]> {
  const out: Handed[] = [];
  for (const p of [...new Set(paths)].slice(0, 20)) {
    try {
      // 别的 Bot 的私有目录、浏览器登录状态：不能借交接读出来（服务端读文件用的是系统权限）
      const asked = path.posix.normalize(p.startsWith('/') ? p : `/workspace/${p}`);
      if (!local(giver) && isOthersPrivate(giver.id, asked)) { out.push({ from: p, to: p, copied: false, error: '不能交接别的 Bot 的私有文件' }); continue; }
      const src = await locate(giver, p);
      if (!src) { out.push({ from: p, to: p, copied: false, error: '找不到这个文件，或它不在团队 Bot 的工作目录里' }); continue; }
      const name = path.basename(src.path);
      if (src.where === 'cloud') {
        // 模型 Bot：共享区里的文件对方直接能读；在自己私有目录里的，复制到共享区的 handoff 目录
        if (!local(receiver) && !src.private) { out.push({ from: p, to: src.path, copied: false }); continue; }
        // 以交出文件的 Bot 的身份读：它自己读得到的才交接得出去（符号链接指向别处也一样）
        const res = await (await getSandbox(receiver.teamId)).raw(src.path, undefined, giver.id);
        if (!res.ok) { out.push({ from: p, to: p, copied: false, error: '云电脑上没有这个文件' }); continue; }
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.length > MAX) { out.push({ from: p, to: p, copied: false, error: '文件超过 50 MB' }); continue; }
        if (!local(receiver)) {
          // 私有文件 → 投递到接收方自己的私有收件箱（物理隔离，第三方 Bot 不可见）
          const dest = `${privateDirOf(receiver.id)}/inbox/${safe(tag)}/${name}`;
          await sandboxCall(receiver.teamId, '/fs/write', { as: receiver.id, path: dest, content: buf.toString('base64'), encoding: 'base64' }, 120_000);
          out.push({ from: p, to: dest, copied: true });
          continue;
        }
        const dest = path.join(agentRoot(receiver), 'handoff', safe(tag), name);
        await mkdir(path.dirname(dest), { recursive: true });
        await writeFile(dest, buf);
        out.push({ from: p, to: dest, copied: true });
      } else {
        if (hostReadable(receiver)) { out.push({ from: p, to: src.path, copied: false }); continue; }
        // 模型 Bot：传到云电脑
        const st = await stat(src.path);
        if (!st.isFile()) { out.push({ from: p, to: p, copied: false, error: '不是文件' }); continue; }
        if (st.size > MAX) { out.push({ from: p, to: p, copied: false, error: '文件超过 50 MB' }); continue; }
        const dest = `${privateDirOf(receiver.id)}/inbox/${safe(tag)}/${name}`;
        const body = { as: receiver.id, path: dest, content: (await readFile(src.path)).toString('base64'), encoding: 'base64' };
        // 云电脑刚好在启动、一时没起来：再试一次
        await sandboxCall(receiver.teamId, '/fs/write', body, 120_000).catch((e) => (/启动超时/.test(String(e?.message)) ? sandboxCall(receiver.teamId, '/fs/write', body, 120_000) : Promise.reject(e)));
        out.push({ from: p, to: dest, copied: true });
      }
    } catch (e: any) {
      out.push({ from: p, to: p, copied: false, error: String(e?.message ?? e).slice(0, 200) });
    }
  }
  return out;
}

/** 写进任务说明 / 结果里的文件清单 */
export function handedList(items: Handed[]) {
  return items.map((h) => (h.error ? `- ${h.from}（没能交接：${h.error}）` : `- ${h.to}${h.copied ? `（${h.from} 的副本）` : ''}`)).join('\n');
}

