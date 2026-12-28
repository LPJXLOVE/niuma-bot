import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { and, eq } from 'drizzle-orm';
import { db, schema } from '../db/index.js';
import { getSandbox, type Sandbox } from '../sandbox/index.js';
import { pruneSupersededLocalArtifact, registerFile, verifyDeliverable } from './artifacts.js';

type Bot = typeof schema.bots.$inferSelect;
export const MAX_CLOUD_TRANSFER = 50 * 1024 * 1024;

function deliveryError(message: string, statusCode = 422) {
  return Object.assign(new Error(message), { statusCode });
}

async function readSource(filePath: string) {
  const handle = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await handle.stat();
    if (!before.isFile()) throw deliveryError('只能上传普通文件');
    if (before.size > MAX_CLOUD_TRANSFER) throw deliveryError('文件超过 50 MB，无法上传到云电脑', 413);
    const content = Buffer.alloc(before.size);
    let offset = 0;
    while (offset < content.length) {
      const { bytesRead } = await handle.read(content, offset, content.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    const after = await handle.stat();
    if (offset !== before.size || before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) {
      throw deliveryError('文件还在写入，请等生成完成后重试', 409);
    }
    return content;
  } finally {
    await handle.close();
  }
}

async function matchesCopy(sandbox: Sandbox, target: string, size: number, expectedHash: string) {
  const response = await sandbox.raw(target);
  if (!response.ok || response.headers.get('content-length') !== String(size) || !response.body) {
    await response.body?.cancel().catch(() => {});
    return false;
  }
  const hash = createHash('sha256');
  const reader = response.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return hash.digest('hex') === expectedHash;
      hash.update(value);
    }
  } finally {
    reader.releaseLock();
  }
}

/** 把明确交付的本机文件复制进原对话的云端目录。同内容的重试使用同一路径。 */
export async function copyArtifactToCloud(bot: Bot, conversationId: string, sourcePath: string, runId?: string | null) {
  if (bot.engine === 'model' || bot.agentConfig.cloudComputer === false) throw deliveryError('此 Bot 未启用本机产物的云电脑交付', 409);
  if (sourcePath.startsWith('/workspace/')) throw deliveryError('文件已经是云电脑路径');
  const source = await verifyDeliverable(bot, sourcePath);
  if (!source) throw deliveryError('本机文件已移动、删除或无法读取', 404);
  const content = await readSource(source.path);
  const hash = createHash('sha256').update(content).digest('hex');
  const digest = createHash('sha256').update(source.path).update('\0').update(content).digest('hex').slice(0, 24);
  const target = `/workspace/deliveries/${conversationId}/${bot.id}/${digest}/${path.basename(source.path)}`;
  const sandbox = await getSandbox(bot.teamId);
  if (!(await matchesCopy(sandbox, target, content.length, hash))) {
    await sandbox.call('/fs/write', { path: target, content: content.toString('base64'), encoding: 'base64' }, 300_000);
    if (!(await matchesCopy(sandbox, target, content.length, hash))) throw deliveryError('写入后无法验证云端文件，请重试', 502);
  }
  const file = await registerFile(bot, conversationId, target, content.length, true, source.path, 'deliverable', runId);
  await pruneSupersededLocalArtifact(bot.teamId, bot.id, conversationId, source.path).catch(() => {});
  if (file) return file;
  const [existing] = await db.select().from(schema.artifacts).where(and(
    eq(schema.artifacts.teamId, bot.teamId), eq(schema.artifacts.botId, bot.id), eq(schema.artifacts.path, target),
  ));
  if (!existing) throw deliveryError('云端文件已生成，但未能登记，请重试', 502);
  return existing;
}
