import { execFile } from 'node:child_process';
import { open } from 'node:fs/promises';
import nodePath from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface DeliverableMeta {
  width?: number;
  height?: number;
  durationSec?: number;
  hasVideo?: boolean;
  hasAudio?: boolean;
  summary?: string;
}

export interface DeliverableInspection {
  ok: boolean;
  reason?: string;
  warnings?: string[];
  meta?: DeliverableMeta;
}

const VIDEO_EXTS = new Set(['.mp4', '.mov', '.webm', '.mkv', '.m4v', '.avi']);
const AUDIO_EXTS = new Set(['.mp3', '.wav', '.m4a', '.ogg', '.aac', '.flac']);
const ZIP_EXTS = new Set(['.zip', '.docx', '.xlsx', '.pptx', '.epub']);
const HEAD_CHECK_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.pdf', ...ZIP_EXTS]);

export function needsHeadInspection(filePath: string): boolean {
  return HEAD_CHECK_EXTS.has(nodePath.extname(filePath).toLowerCase());
}

async function readHead(filePath: string, maxBytes = 65536): Promise<Buffer> {
  const fh = await open(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(maxBytes);
    const { bytesRead } = await fh.read(buf, 0, maxBytes, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}

function parseJpegSize(buf: Buffer): { width: number; height: number } | undefined {
  let i = 2;
  while (i + 9 < buf.length) {
    if (buf[i] !== 0xff) {
      i += 1;
      continue;
    }
    while (i < buf.length && buf[i] === 0xff) i += 1;
    if (i >= buf.length) break;
    const marker = buf[i];
    i += 1;
    if (marker === 0xd9 || marker === 0xda) break;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (i + 2 > buf.length) break;
    const len = buf.readUInt16BE(i);
    if (len < 2 || i + len > buf.length) break;
    // SOF0..SOF3, SOF5..SOF7, SOF9..SOF11, SOF13..SOF15
    if (
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf)
    ) {
      if (i + 7 <= buf.length) {
        return { height: buf.readUInt16BE(i + 3), width: buf.readUInt16BE(i + 5) };
      }
      break;
    }
    i += len;
  }
  return undefined;
}

function formatDuration(sec: number): string {
  const rounded = Math.round(sec);
  if (rounded < 60) return `${sec < 10 ? sec.toFixed(1).replace(/\.0$/, '') : rounded}s`;
  const m = Math.floor(rounded / 60);
  const s = rounded % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function buildSummary(meta: DeliverableMeta): string | undefined {
  const parts: string[] = [];
  if (meta.width && meta.height) parts.push(`${meta.width}×${meta.height}`);
  if (typeof meta.durationSec === 'number' && meta.durationSec > 0) parts.push(formatDuration(meta.durationSec));
  if (meta.hasVideo && meta.hasAudio === false) parts.push('静音');
  return parts.length ? parts.join(' · ') : undefined;
}

async function probeAv(filePath: string, isVideo: boolean): Promise<DeliverableInspection> {
  try {
    const { stdout } = await execFileAsync(
      'ffprobe',
      ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', filePath],
      { timeout: 5000, maxBuffer: 1024 * 1024 },
    );
    const parsed = JSON.parse(stdout || '{}');
    const streams: any[] = Array.isArray(parsed.streams) ? parsed.streams : [];
    const videoStream = streams.find((s) => s.codec_type === 'video' && s.disposition?.attached_pic !== 1);
    const audioStream = streams.find((s) => s.codec_type === 'audio');
    const rawDur = Number(parsed.format?.duration ?? videoStream?.duration ?? audioStream?.duration);
    const durationSec = Number.isFinite(rawDur) && rawDur > 0 ? Math.round(rawDur * 10) / 10 : 0;

    if (isVideo && !videoStream) {
      return { ok: false, reason: '视频文件不包含有效视频轨，请检查导出命令后重新生成' };
    }
    if (!isVideo && !audioStream) {
      return { ok: false, reason: '音频文件不包含有效音轨，请检查导出命令后重新生成' };
    }
    if (durationSec <= 0) {
      return { ok: false, reason: '音视频时长为 0 秒，请检查渲染结果后重新生成' };
    }

    const meta: DeliverableMeta = {
      width: Number(videoStream?.width) || undefined,
      height: Number(videoStream?.height) || undefined,
      durationSec,
      hasVideo: Boolean(videoStream),
      hasAudio: Boolean(audioStream),
    };
    meta.summary = buildSummary(meta);

    const warnings: string[] = [];
    if (isVideo && !audioStream) {
      warnings.push(`${nodePath.basename(filePath)} 不含音轨（静音），如任务需要配音或背景音乐请补充`);
    }
    return { ok: true, meta, ...(warnings.length ? { warnings } : {}) };
  } catch (err: any) {
    // ffprobe 未安装或超时：降级放行，不阻塞正常交付
    if (err?.code === 'ENOENT' || err?.killed || err?.signal === 'SIGTERM') {
      return { ok: true };
    }
    return { ok: false, reason: '音视频文件已损坏或无法解码，请检查导出结果后重新生成' };
  }
}

function inspectHeadBuffer(ext: string, head: Buffer): DeliverableInspection | null {
  if (ext === '.png') {
    const pngSig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    if (head.length < 24 || !head.subarray(0, 8).equals(pngSig)) {
      return { ok: false, reason: '不是有效的 PNG 图片（文件头校验失败，可能保存了错误页面或损坏文件）' };
    }
    const meta: DeliverableMeta = { width: head.readUInt32BE(16), height: head.readUInt32BE(20) };
    meta.summary = buildSummary(meta);
    return { ok: true, meta };
  }

  if (ext === '.jpg' || ext === '.jpeg') {
    if (head.length < 3 || head[0] !== 0xff || head[1] !== 0xd8 || head[2] !== 0xff) {
      return { ok: false, reason: '不是有效的 JPEG 图片（文件头校验失败）' };
    }
    const dims = parseJpegSize(head);
    const meta: DeliverableMeta | undefined = dims ? { ...dims } : undefined;
    if (meta) meta.summary = buildSummary(meta);
    return { ok: true, ...(meta ? { meta } : {}) };
  }

  if (ext === '.webp') {
    if (head.length < 12 || head.subarray(0, 4).toString('ascii') !== 'RIFF' || head.subarray(8, 12).toString('ascii') !== 'WEBP') {
      return { ok: false, reason: '不是有效的 WebP 图片（文件头校验失败）' };
    }
    return { ok: true };
  }

  if (ext === '.gif') {
    const sig = head.subarray(0, 6).toString('ascii');
    if (head.length < 10 || (sig !== 'GIF87a' && sig !== 'GIF89a')) {
      return { ok: false, reason: '不是有效的 GIF 图片（文件头校验失败）' };
    }
    const meta: DeliverableMeta = { width: head.readUInt16LE(6), height: head.readUInt16LE(8) };
    meta.summary = buildSummary(meta);
    return { ok: true, meta };
  }

  if (ext === '.pdf') {
    if (head.length < 5 || !head.subarray(0, 5).toString('ascii').startsWith('%PDF-')) {
      return { ok: false, reason: '不是有效的 PDF 文件（文件头校验失败）' };
    }
    return { ok: true };
  }

  if (ZIP_EXTS.has(ext)) {
    const isZip = head.length >= 4 && head[0] === 0x50 && head[1] === 0x4b && (head[2] === 0x03 || head[2] === 0x05 || head[2] === 0x07);
    if (!isZip) {
      return { ok: false, reason: `不是有效的 ${ext.slice(1).toUpperCase()} 文件（文件头校验失败）` };
    }
    return { ok: true };
  }

  return null;
}

/**
 * 交付前客观质量门禁（零 Token 成本）：
 * 1. 拦截 0 字节空文件
 * 2. 校验常见图片 / PDF / Office / ZIP 文件头魔数（本机与云电脑均生效），防止把 HTML 报错页或损坏文件当成品交付
 * 3. 对本机音视频用 ffprobe 校验可解码性与时长，并提取分辨率/时长/音轨元数据
 */
export async function inspectDeliverable(filePath: string, size?: number, isLocal = true, headBytes?: Buffer): Promise<DeliverableInspection> {
  if (size === 0) {
    return { ok: false, reason: '文件为空（0 字节），请确认生成成功后再交付' };
  }
  const ext = nodePath.extname(filePath).toLowerCase();
  if (!isLocal) {
    if (headBytes && HEAD_CHECK_EXTS.has(ext)) {
      return inspectHeadBuffer(ext, headBytes) ?? { ok: true };
    }
    return { ok: true };
  }

  try {
    if (HEAD_CHECK_EXTS.has(ext)) {
      const head = headBytes ?? await readHead(filePath, ext === '.jpg' || ext === '.jpeg' ? 65536 : 32);
      return inspectHeadBuffer(ext, head) ?? { ok: true };
    }

    if (VIDEO_EXTS.has(ext)) {
      return probeAv(filePath, true);
    }

    if (AUDIO_EXTS.has(ext)) {
      return probeAv(filePath, false);
    }
  } catch {
    return { ok: true };
  }
  return { ok: true };
}
