/**
 * 主 Bot（Chief of Staff）受控修改团队成员设定的核心逻辑与硬护栏。
 *
 * 最小权限边界：
 * 1. 仅限团队主 Bot（isPrimary）在用户 1v1 单聊（trigger === 'user' && conv.kind !== 'group'）中调用；
 * 2. 若本轮运行已接触外部不可信内容（taintedBy），直接拒绝修改，防止间接提示词注入；
 * 3. 严格白名单字段：仅允许修改 name / avatar / role（业务管理面），绝不触碰审批策略、沙箱、cwd、MCP、enabledTools、isPrimary 或删除 Bot；
 * 4. 完整写入审计日志，并广播 bots-changed 实时同步前端。
 */
import { and, desc, eq, notInArray } from 'drizzle-orm';
import { db, schema } from '../db/index.js';
import { audit } from './audit.js';
import { taintedBy } from './auto-review.js';
import { publishTeam } from './notify.js';

/** 判断某单聊最近一次非回流/非内联触发是否来自用户当面指令 */
async function isUserOriginatedConversation(conversationId: string): Promise<boolean> {
  const [latest] = await db
    .select({ trigger: schema.runs.trigger })
    .from(schema.runs)
    .where(
      and(
        eq(schema.runs.conversationId, conversationId),
        notInArray(schema.runs.trigger, ['callback', 'cloud', 'reflect']),
      ),
    )
    .orderBy(desc(schema.runs.createdAt))
    .limit(1);
  return latest?.trigger === 'user';
}

export interface BotUpdateActor {
  botId: string;
  botName: string;
  teamId: string;
  isPrimary: boolean;
  trigger?: string;
  conversationId: string;
  runId: string;
}

export interface UpdateBotInput {
  /** 目标成员 ID 或团队内唯一的名称 */
  target: string;
  name?: string;
  avatar?: string;
  role?: string;
}

export async function updateBotByPrimary(
  actor: BotUpdateActor,
  input: UpdateBotInput,
): Promise<
  | { ok: true; bot: { id: string; name: string; avatar: string; roleLen: number }; changed: string[] }
  | { ok: false; error: string }
> {
  if (!actor.isPrimary) {
    return { ok: false, error: '只有团队主 Bot（Chief of Staff）可以修改其他成员设定' };
  }
  if (actor.trigger !== 'user') {
    const allowedCallback =
      actor.trigger === 'callback' && (await isUserOriginatedConversation(actor.conversationId));
    if (!allowedCallback) {
      return { ok: false, error: '成员设定只能在用户当面对话（或由用户当面发起的委派回流）时修改，定时任务/邮件/后台触发不允许修改' };
    }
  }

  const [conv] = await db
    .select({ kind: schema.conversations.kind })
    .from(schema.conversations)
    .where(eq(schema.conversations.id, actor.conversationId))
    .limit(1);
  if (conv?.kind === 'group') {
    return { ok: false, error: '群聊中不能直接修改成员设定，请在主 Bot 单聊中当面确认后修改' };
  }

  const taint = await taintedBy(actor.runId).catch(() => null);
  if (taint) {
    return { ok: false, error: `本轮已读取外部内容（${taint}），出于安全边界禁止修改团队成员设定；请新开一轮直接由用户下达修改指令` };
  }

  const key = input.target?.trim();
  if (!key) return { ok: false, error: '请指定要修改的成员 ID 或名称' };

  const teamBots = await db
    .select({
      id: schema.bots.id,
      name: schema.bots.name,
      avatar: schema.bots.avatar,
      role: schema.bots.role,
    })
    .from(schema.bots)
    .where(eq(schema.bots.teamId, actor.teamId));

  let target = teamBots.find((b) => b.id === key);
  if (!target) {
    const named = teamBots.filter((b) => b.name === key);
    if (named.length > 1) {
      return { ok: false, error: `团队里有多个同名成员「${key}」，请改用成员 ID（先用 list_bots 查看）` };
    }
    target = named[0];
  }
  if (!target) {
    return { ok: false, error: `找不到团队成员「${key}」，请先调用 list_bots 查看当前成员` };
  }

  // 严格字段白名单：只允许修改 name / avatar / role
  const patch: Partial<{ name: string; avatar: string; role: string }> = {};
  const changed: string[] = [];

  if (input.name !== undefined) {
    const nextName = input.name.trim();
    if (!nextName) return { ok: false, error: '成员名称不能为空' };
    if (nextName.length > 60) return { ok: false, error: '成员名称最多 60 字' };
    if (nextName !== target.name) {
      patch.name = nextName;
      changed.push('名称');
    }
  }
  if (input.avatar !== undefined) {
    const nextAvatar = input.avatar.trim();
    if (!nextAvatar) return { ok: false, error: '头像不能为空' };
    if (nextAvatar.length > 16) return { ok: false, error: '头像最多 16 字符（建议使用单个 emoji）' };
    if (nextAvatar !== target.avatar) {
      patch.avatar = nextAvatar;
      changed.push('头像');
    }
  }
  if (input.role !== undefined) {
    const nextRole = input.role.trim();
    if (nextRole.length > 16_000) return { ok: false, error: '岗位职责过长（最多 16000 字符）' };
    if (nextRole !== (target.role ?? '').trim()) {
      patch.role = nextRole;
      changed.push('岗位职责');
    }
  }

  if (!changed.length) {
    return {
      ok: true,
      bot: { id: target.id, name: target.name, avatar: target.avatar, roleLen: (target.role ?? '').length },
      changed: [],
    };
  }

  await db
    .update(schema.bots)
    .set(patch)
    .where(and(eq(schema.bots.id, target.id), eq(schema.bots.teamId, actor.teamId)));

  const nextName = patch.name ?? target.name;
  const nextAvatar = patch.avatar ?? target.avatar;
  const nextRole = patch.role ?? target.role ?? '';

  await audit({
    teamId: actor.teamId,
    actor: { type: 'bot', id: actor.botId, name: actor.botName },
    action: 'bot.update',
    target: { type: 'bot', id: target.id },
    summary: `主 Bot 修改「${nextName}」的${changed.join('、')}`,
    detail: {
      runId: actor.runId,
      conversationId: actor.conversationId,
      changed,
      before: { name: target.name, avatar: target.avatar, roleLen: (target.role ?? '').length },
      after: { name: nextName, avatar: nextAvatar, roleLen: nextRole.length },
    },
  });

  await publishTeam(actor.teamId, { type: 'bots-changed' }).catch(() => {});

  return {
    ok: true,
    bot: { id: target.id, name: nextName, avatar: nextAvatar, roleLen: nextRole.length },
    changed,
  };
}
