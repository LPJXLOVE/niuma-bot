import { and, eq } from 'drizzle-orm';
import { db, schema } from '../db/index.js';
import { audit } from './audit.js';
import { newId } from './id.js';
import { cleanMemory, looksSensitive, MEMORY_CONTENT_ERROR } from './memory.js';

const MAX_TEAM_MEMORIES = 50;

export interface TeamMemoryActor {
  botId: string;
  botName: string;
  teamId: string;
  isPrimary: boolean;
  trigger?: string;
  conversationId: string;
  runId: string;
}

async function assertAllowed(actor: TeamMemoryActor): Promise<string | null> {
  if (!actor.isPrimary) return '只有团队主 Bot 可以维护全团队共享记忆';
  if (actor.trigger !== 'user') return '团队记忆只能在用户当面对话时修改（定时任务、委派或后台触发不允许修改）';
  const [conv] = await db
    .select({ kind: schema.conversations.kind })
    .from(schema.conversations)
    .where(eq(schema.conversations.id, actor.conversationId))
    .limit(1);
  if (conv?.kind === 'group') {
    return '群聊中不能直接修改全团队记忆：产线共享目录与 SOP 请用 board_update(project) 维护；全团队通用规则请在主 Bot 单聊中当面确认后修改。';
  }
  return null;
}

export async function saveTeamMemoryForBot(
  actor: TeamMemoryActor,
  input: { id?: string; content: string; title?: string; type?: 'user' | 'feedback' | 'project' | 'reference' },
): Promise<{ ok: true; id: string; updated?: boolean; note?: string } | { ok: false; error: string }> {
  const denied = await assertAllowed(actor);
  if (denied) return { ok: false, error: denied };

  const m = cleanMemory({ content: input.content, title: input.title, kind: input.type });
  if (!m) return { ok: false, error: MEMORY_CONTENT_ERROR };
  if (looksSensitive(m.content)) {
    return { ok: false, error: '看起来包含密码或密钥，不能写进团队记忆。请让用户把它存进凭据保险箱。' };
  }

  const existing = await db.select().from(schema.teamMemories).where(eq(schema.teamMemories.teamId, actor.teamId));

  // 1. 按 id 精确更新
  if (input.id) {
    const target = existing.find((x) => x.id === input.id);
    if (!target) return { ok: false, error: '要更新的团队记忆不存在，请先 recall 确认 ID' };
    await db
      .update(schema.teamMemories)
      .set({ content: m.content, title: m.title, kind: m.kind, embedding: null, updatedAt: new Date() })
      .where(and(eq(schema.teamMemories.id, target.id), eq(schema.teamMemories.teamId, actor.teamId)));
    await audit({
      teamId: actor.teamId,
      actor: { type: 'bot', id: actor.botId, name: actor.botName },
      action: 'team_memory.update',
      target: { type: 'team_memory', id: target.id },
      summary: `主 Bot 更新团队记忆「${m.title || m.content.slice(0, 30)}」`,
      detail: { runId: actor.runId, conversationId: actor.conversationId },
    });
    return { ok: true, id: target.id, updated: true };
  }

  // 2. 同内容去重 / 同标题覆盖更新
  const sameContent = existing.find((x) => x.content === m.content);
  if (sameContent) return { ok: true, id: sameContent.id, note: '团队记忆里已经记过了' };
  if (m.title) {
    const sameTitle = existing.find((x) => x.title && x.title === m.title);
    if (sameTitle) {
      await db
        .update(schema.teamMemories)
        .set({ content: m.content, kind: m.kind, embedding: null, updatedAt: new Date() })
        .where(and(eq(schema.teamMemories.id, sameTitle.id), eq(schema.teamMemories.teamId, actor.teamId)));
      await audit({
        teamId: actor.teamId,
        actor: { type: 'bot', id: actor.botId, name: actor.botName },
        action: 'team_memory.update',
        target: { type: 'team_memory', id: sameTitle.id },
        summary: `主 Bot 更新团队记忆「${m.title}」`,
        detail: { runId: actor.runId, conversationId: actor.conversationId },
      });
      return { ok: true, id: sameTitle.id, updated: true };
    }
  }

  if (existing.length >= MAX_TEAM_MEMORIES) {
    return { ok: false, error: `团队记忆已达上限（${MAX_TEAM_MEMORIES} 条），请先用 delete_team_memory 删除过时条目。` };
  }

  const id = newId('tmem');
  await db.insert(schema.teamMemories).values({ id, teamId: actor.teamId, content: m.content, title: m.title, kind: m.kind });
  await audit({
    teamId: actor.teamId,
    actor: { type: 'bot', id: actor.botId, name: actor.botName },
    action: 'team_memory.create',
    target: { type: 'team_memory', id },
    summary: `主 Bot 新增团队记忆「${m.title || m.content.slice(0, 30)}」`,
    detail: { runId: actor.runId, conversationId: actor.conversationId },
  });
  return { ok: true, id };
}

export async function deleteTeamMemoryForBot(
  actor: TeamMemoryActor,
  id: string,
): Promise<{ ok: true; note?: string } | { ok: false; error: string }> {
  const denied = await assertAllowed(actor);
  if (denied) return { ok: false, error: denied };

  const [row] = await db
    .select()
    .from(schema.teamMemories)
    .where(and(eq(schema.teamMemories.id, id), eq(schema.teamMemories.teamId, actor.teamId)))
    .limit(1);
  if (!row) return { ok: true, note: '该团队记忆不存在或已删除' };

  await db.delete(schema.teamMemories).where(and(eq(schema.teamMemories.id, id), eq(schema.teamMemories.teamId, actor.teamId)));
  await (await import('./memory-context-store.js')).purgeMemoryContextReferences(id);
  await audit({
    teamId: actor.teamId,
    actor: { type: 'bot', id: actor.botId, name: actor.botName },
    action: 'team_memory.delete',
    target: { type: 'team_memory', id },
    summary: `主 Bot 删除团队记忆「${row.title || row.content.slice(0, 30)}」`,
    detail: { runId: actor.runId, conversationId: actor.conversationId },
  });
  return { ok: true };
}
