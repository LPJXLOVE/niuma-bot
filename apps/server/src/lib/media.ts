import path from 'node:path';

export const MIME: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', avif: 'image/avif',
  mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', m4v: 'video/mp4',
  mp3: 'audio/mpeg', wav: 'audio/wav', m4a: 'audio/mp4', ogg: 'audio/ogg', flac: 'audio/flac',
  pdf: 'application/pdf', txt: 'text/plain; charset=utf-8', md: 'text/plain; charset=utf-8', json: 'application/json', csv: 'text/csv; charset=utf-8',
};

export const mimeOf = (file: string) => MIME[path.extname(file).slice(1).toLowerCase()] ?? 'application/octet-stream';

/** 用户附件：存到消息里的引用，运行时再换成真实内容 */
export interface Attachment {
  id: string;
  name: string;
  mediaType: string;
  size: number;
}
export const UPLOAD_SCHEME = 'openbot-upload://';
export const uploadRef = (a: Pick<Attachment, 'id' | 'name'>) => `${UPLOAD_SCHEME}${a.id}/${encodeURIComponent(a.name)}`;
export function parseUploadRef(ref: string): { id: string; name: string } | null {
  if (!ref.startsWith(UPLOAD_SCHEME)) return null;
  const [id, name] = ref.slice(UPLOAD_SCHEME.length).split('/');
  return id && name ? { id, name: decodeURIComponent(name) } : null;
}
