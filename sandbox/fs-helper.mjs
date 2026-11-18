// 以某个 Bot 的 uid 运行（见 run-as）：从 stdin 读一个 JSON {op, args}，执行文件操作，把结果写到 stdout。
import { OPS } from './fs-ops.mjs';

// 共享区里新建的文件和目录要组可写（组 bots 是所有 Bot 共用的），否则别的 Bot 写不进去
process.umask(0o002);

let raw = '';
for await (const chunk of process.stdin) raw += chunk;
try {
  const { op, args } = JSON.parse(raw);
  if (!OPS[op]) throw new Error(`未知操作 ${op}`);
  process.stdout.write(JSON.stringify({ ok: await OPS[op](args ?? {}) }));
} catch (e) {
  process.stdout.write(JSON.stringify({ error: e?.message ?? String(e), code: e?.code }));
}
