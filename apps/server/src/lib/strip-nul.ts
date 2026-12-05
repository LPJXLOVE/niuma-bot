/**
 * 去掉字符串里的 NUL（\u0000）。Postgres 的 jsonb 存不了它，整条 INSERT 会被拒绝。
 *
 * 真实案例（2026-12-05）：模型在命令里 `head -c` 直接读了 video.mp4 的文件头，终端输出带着 NUL 字节；
 * 运行结束时整批消息一起写库，被 Postgres 以「\u0000 cannot be converted to text」拒绝，
 * 这次运行的 134 条记录一条都没存下来，运行还被记成失败。
 *
 * 只处理字符串；数组和普通对象递归；其他（Buffer、Uint8Array、Date 等）原样返回。
 * 没有 NUL 时返回原引用，不多拷贝。
 */
export function stripNul<T>(value: T): T {
  return walk(value) as T;
}

function walk(v: unknown): unknown {
  if (typeof v === 'string') return v.includes('\u0000') ? v.replaceAll('\u0000', '') : v;
  if (Array.isArray(v)) {
    let changed = false;
    const out = v.map((x) => {
      const y = walk(x);
      if (y !== x) changed = true;
      return y;
    });
    return changed ? out : v;
  }
  if (v && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype) {
    let changed = false;
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      const y = walk(x);
      if (y !== x) changed = true;
      out[k.includes('\u0000') ? k.replaceAll('\u0000', '') : k] = y;
      if (k.includes('\u0000')) changed = true;
    }
    return changed ? out : v;
  }
  return v;
}
