import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import { config } from '../config.js';
import { tenant } from './tenant.js';

const unavailable = () => Object.assign(
  new Error('找不到当前 Grok Bot 账号的本地名单。请在这台 Mac 上打开 Grok Bot，等 Bot 列表加载后再试。'),
  { statusCode: 404 },
);
const loopback = new Set(['localhost', '127.0.0.1', '[::1]']);
const sockets = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

export function requireLocalRosterAccess(req: FastifyRequest) {
  const { userId, teamRole } = tenant(req);
  const webHost = URL.parse(config.webOrigin)?.hostname ?? '';
  const apiHostname = URL.parse(`http://${req.headers.host}`)?.hostname ?? '';
  if (process.platform !== 'darwin' || !loopback.has(config.apiHost) || !loopback.has(webHost) ||
      !loopback.has(apiHostname) || !sockets.has(req.raw.socket.remoteAddress ?? '') ||
      req.headers.origin !== config.webOrigin || !userId || teamRole !== 'owner') {
    throw Object.assign(new Error('请用团队所有者账号，在运行 Niuma Bot 的 Mac 上通过 localhost 打开页面，或选择模板文件导入。'), { statusCode: 403 });
  }
}

const accountSlot = z.object({ schemaVersion: z.literal(1), value: z.string().min(1).max(180) });
const rosterFile = z.object({ schemaVersion: z.literal(4), value: z.object({ rows: z.array(z.unknown()) }) });
const rosterRow = z.object({
  id: z.string().min(1).max(128),
  name: z.string().trim().min(1).max(2000),
  title: z.string().nullish(),
  description: z.string().nullish(),
  viewerIsOwner: z.literal(true),
  isGroup: z.literal(false),
  isRemovedFromSidebar: z.boolean().optional(),
});

function cacheFilename(key: string) {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz234567';
  let bits = 0;
  let value = 0;
  let name = '';
  for (const byte of Buffer.from(key, 'utf8')) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      name += alphabet[(value >> bits) & 31];
    }
  }
  if (bits) name += alphabet[(value << (5 - bits)) & 31];
  return name + '.blob';
}

async function readCache(key: string, maxBytes: number) {
  const path = join(homedir(), 'Library', 'Application Support', 'Grok Bot', 'sand-client-persistence', cacheFilename(key));
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await file.stat();
      if (!info.isFile() || info.size > maxBytes) throw unavailable();
      const buffer = Buffer.alloc(info.size + 1);
      const { bytesRead } = await file.read(buffer);
      if (bytesRead !== info.size) throw unavailable();
      return JSON.parse(buffer.toString('utf8', 0, bytesRead)) as unknown;
    } finally {
      await file.close();
    }
  } catch {
    throw unavailable();
  }
}

export async function readLocalGrokBots() {
  const slot = accountSlot.safeParse(await readCache('sand.client.slice.client-meta.account-slot', 4096));
  if (!slot.success) throw unavailable();
  const key = `sand.client.slice.account.${encodeURIComponent(slot.data.value)}.roster.last-roster`;
  const roster = rosterFile.safeParse(await readCache(key, 4 * 1024 * 1024));
  if (!roster.success) throw unavailable();
  return roster.data.value.rows.flatMap((raw) => {
    const row = rosterRow.safeParse(raw);
    if (!row.success || row.data.isRemovedFromSidebar) return [];
    const { id, name, title, description } = row.data;
    return [{ id, name, title, description }];
  });
}
