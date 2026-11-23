type RecordValue = Record<string, unknown>;

const asRecord = (value: unknown): RecordValue | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : undefined;

export function isGrokRosterFile(name: string) {
  const match = /^([a-z2-7]+)\.blob$/i.exec(name);
  if (!match) return false;
  const alphabet = 'abcdefghijklmnopqrstuvwxyz234567';
  let bits = 0;
  let value = 0;
  let key = '';
  for (const char of match[1].toLowerCase()) {
    value = (value << 5) | alphabet.indexOf(char);
    bits += 5;
    if (bits < 8) continue;
    bits -= 8;
    key += String.fromCharCode((value >> bits) & 255);
  }
  return /^sand\.client\.slice\.account\..+\.roster\.last-roster$/.test(key);
}

export function readGrokRoster(payload: unknown) {
  const envelope = asRecord(payload);
  const rows = asRecord(envelope?.value)?.rows;
  if (envelope?.schemaVersion !== 4 || !Array.isArray(rows)) return null;
  return rows.flatMap((raw, i) => {
    const row = asRecord(raw);
    if (row?.viewerIsOwner !== true || row.isGroup !== false || row.isRemovedFromSidebar === true || typeof row.name !== 'string' || !row.name.trim()) return [];
    // 只把名称和角色字段提交给 Niuma Bot，缓存里的聊天预览留在浏览器。
    return [{
      index: i,
      name: row.name,
      template: {
        source: 'grok-bot-roster',
        name: row.name,
        title: typeof row.title === 'string' ? row.title : '',
        description: typeof row.description === 'string' ? row.description : '',
      },
    }];
  });
}
