/** iMessage 里不依赖数据库的小工具（单元测试可以直接用） */

/** 号码统一：去掉空格横线；邮箱小写 */
export const normHandle = (h: string) => (h.includes('@') ? h.trim().toLowerCase() : h.replace(/[\s()-]/g, ''));

/** 新版系统的消息正文在 attributedBody（NSAttributedString 序列化）里：取出其中的字符串 */
export function textFromAttributed(buf: Uint8Array | null): string {
  if (!buf) return '';
  const b = Buffer.from(buf);
  const i = b.indexOf('NSString');
  if (i < 0) return '';
  let p = b.indexOf(0x2b, i + 8); // '+' 之后是长度
  if (p < 0) return '';
  p++;
  let len = b[p];
  p++;
  if (len === 0x81) {
    len = b.readUInt16LE(p);
    p += 2;
  } else if (len === 0x82) {
    len = b.readUInt32LE(p);
    p += 4;
  }
  return b.subarray(p, p + len).toString('utf8');
}

