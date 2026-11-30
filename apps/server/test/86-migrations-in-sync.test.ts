// 改了 src/db/schema.ts 就必须生成迁移（npm run db:generate）。
// 测试库和开发库都用 db:push 直接按 schema 建表，漏了迁移它们照样能跑；
// 但桌面版和服务器部署是跑迁移的，漏掉的表在那里不存在（mobile_devices 就这样让「云电脑与设备」页报了 500）。
// 做法：把现有迁移复制到临时目录，对着它再生成一次，应该什么都不生成。不需要数据库。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const serverDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('schema.ts 的改动都有对应的迁移文件', () => {
  // 用真实路径：macOS 的临时目录 /var 是 /private/var 的软链接，算相对路径时两边要一致
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'niuma-migrations-')));
  try {
    fs.cpSync(path.join(serverDir, 'drizzle'), path.join(tmp, 'drizzle'), { recursive: true });
    // drizzle-kit 会给路径加上 ./ 前缀，绝对路径会被弄坏，而且出错时退出码仍是 0：所以在临时目录里用相对路径运行
    fs.writeFileSync(path.join(tmp, 'drizzle.config.json'), JSON.stringify({ dialect: 'postgresql', schema: path.relative(tmp, path.join(serverDir, 'src/db/schema.ts')), out: 'drizzle' }));
    const before = new Set(fs.readdirSync(path.join(tmp, 'drizzle')));
    // bin.cjs 不在 drizzle-kit 的 exports 里：找到包的入口，bin.cjs 和它在同一个目录
    const bin = path.join(path.dirname(createRequire(path.join(serverDir, 'package.json')).resolve('drizzle-kit')), 'bin.cjs');
    const r = spawnSync(process.execPath, [bin, 'generate', '--config', 'drizzle.config.json'], { cwd: tmp, encoding: 'utf8' });
    const log = `${r.stdout}\n${r.stderr}`;
    const added = fs.readdirSync(path.join(tmp, 'drizzle')).filter((f) => !before.has(f));
    assert.deepEqual(added, [], `schema.ts 有改动没有生成迁移，请执行 npm run db:generate -w @openbot/server。\n${log.slice(-1500)}`);
    // 什么都没生成也可能是 drizzle-kit 自己出错了：必须明确看到「没有改动」
    assert.match(log, /No schema changes/, `drizzle-kit 没有正常完成检查：\n${log.slice(-1500)}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
