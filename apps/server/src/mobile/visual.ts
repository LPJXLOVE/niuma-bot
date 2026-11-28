import sharp from 'sharp';
import type { MobileElement } from './types.js';

const MAX_LONG_SIDE = 960;
const JPEG_QUALITY = 76;

const PALETTE = ['#ef4444', '#2563eb', '#059669', '#d97706', '#7c3aed', '#db2777'];

function escapeSvg(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/**
 * 压缩截图并叠加 Set-of-Marks 编号框（[1][2][3]...）：
 * - 按屏幕逻辑坐标自动等比映射到实际像素尺寸（兼容 Android px 与 iOS pt）
 * - 缩放到长边 ≤ 960px + JPEG 压缩，体积可从 ~300KB 降到 ~40KB，显著提速并节省多模态 Token
 */
export async function annotateAndCompressScreenshot(
  rawPng: Buffer,
  logicalWidth: number,
  logicalHeight: number,
  elements: MobileElement[],
): Promise<{ base64: string; mediaType: 'image/jpeg'; bytes: number; width: number; height: number }> {
  const meta = await sharp(rawPng).metadata();
  const srcW = meta.width || logicalWidth || 1080;
  const srcH = meta.height || logicalHeight || 2400;

  const scale = Math.min(1, MAX_LONG_SIDE / Math.max(srcW, srcH));
  const outW = Math.max(1, Math.round(srcW * scale));
  const outH = Math.max(1, Math.round(srcH * scale));

  const sx = outW / (logicalWidth || srcW);
  const sy = outH / (logicalHeight || srcH);

  // 只标注可点击/可输入元素（上限 80 个），避免画面过密遮挡内容
  const markable = elements
    .filter((el) => el.clickable || el.editable)
    .slice(0, 80);

  const shapes: string[] = [];
  for (const el of markable) {
    const x = Math.max(0, Math.round(el.bounds.x1 * sx));
    const y = Math.max(0, Math.round(el.bounds.y1 * sy));
    const w = Math.max(2, Math.round((el.bounds.x2 - el.bounds.x1) * sx));
    const h = Math.max(2, Math.round((el.bounds.y2 - el.bounds.y1) * sy));
    // 跳过覆盖几乎全屏的容器框
    if (w > outW * 0.92 && h > outH * 0.85) continue;

    const color = PALETTE[el.ref % PALETTE.length];
    const label = escapeSvg(String(el.ref));
    const pillW = Math.max(18, label.length * 8 + 8);
    const pillH = 16;
    const pillX = Math.min(Math.max(0, x), outW - pillW);
    const pillY = Math.max(0, y - 1);

    shapes.push(
      `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="3" fill="${color}" fill-opacity="0.08" stroke="${color}" stroke-width="1.5" stroke-opacity="0.85"/>`,
      `<rect x="${pillX}" y="${pillY}" width="${pillW}" height="${pillH}" rx="4" fill="${color}" fill-opacity="0.92"/>`,
      `<text x="${pillX + pillW / 2}" y="${pillY + 12}" text-anchor="middle" font-family="sans-serif" font-size="11" font-weight="700" fill="#ffffff">${label}</text>`,
    );
  }

  let pipeline = sharp(rawPng).resize(outW, outH, { fit: 'fill' });
  if (shapes.length > 0) {
    const svg = Buffer.from(
      `<svg xmlns="http://www.w3.org/2000/svg" width="${outW}" height="${outH}">${shapes.join('')}</svg>`,
    );
    pipeline = pipeline.composite([{ input: svg, top: 0, left: 0 }]);
  }

  const out = await pipeline.jpeg({ quality: JPEG_QUALITY, mozjpeg: true }).toBuffer();
  return {
    base64: out.toString('base64'),
    mediaType: 'image/jpeg',
    bytes: out.length,
    width: outW,
    height: outH,
  };
}

/** 纯压缩截图（不加标注框，供 mobile_screenshot 使用） */
export async function compressMobileScreenshot(
  rawPng: Buffer,
): Promise<{ base64: string; mediaType: 'image/jpeg'; bytes: number }> {
  const out = await sharp(rawPng)
    .resize({ width: MAX_LONG_SIDE, height: MAX_LONG_SIDE, fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: JPEG_QUALITY, mozjpeg: true })
    .toBuffer();
  return { base64: out.toString('base64'), mediaType: 'image/jpeg', bytes: out.length };
}
