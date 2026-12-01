/** Review regions: magnified crops of a screenshot for the verifier, never rewritten values. */
import { focusRegion } from './focus-geometry.js';
import sharp from 'sharp';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import type { View, VisualCapture } from './evidence.js';

/** Magnify source pixels; never OCR, rewrite values, or replace the full screenshot. */
export async function reviewRegions(
  views: View[],
  captures: VisualCapture[],
  assigned: string[],
  out?: string,
) {
  const images: { id: string; path: string }[] = [],
    sources: any[] = [],
    issues: string[] = [];
  if (!out) return { images, sources, issues };
  await mkdir(out, { recursive: true });
  const seen = new Set<string>();
  const candidates = [...captures].sort(
    (a, b) =>
      Number(b.requirements.some((id) => assigned.includes(id))) -
      Number(a.requirements.some((id) => assigned.includes(id))),
  );
  for (const c of candidates) {
    if (images.length >= 6) break;
    const view = views.find((v) => v.id === c.observation);
    if (!view) continue;
    const key = JSON.stringify([view.id, c.bbox, c.contextBox]);
    if (seen.has(key)) continue;
    seen.add(key);
    try {
      const source = sharp(view.screenshot, { limitInputPixels: 40000000 }),
        meta = await source.metadata();
      if (!meta.width || !meta.height || meta.width !== view.width || meta.height !== view.height)
        throw Error('Source geometry does not match saved viewport');
      // Historical comparison crops keep their original 16px framing.
      const framed = focusRegion(c.bbox, view, c.contextBox);
      const left = c.contextBox ? framed.x : Math.max(0, Math.floor(c.bbox.x) - 16),
        top = c.contextBox ? framed.y : Math.max(0, Math.floor(c.bbox.y) - 16);
      const width = c.contextBox
          ? framed.width
          : Math.min(meta.width - left, Math.ceil(c.bbox.width) + 32),
        height = c.contextBox
          ? framed.height
          : Math.min(meta.height - top, Math.ceil(c.bbox.height) + 32);
      if (width <= 0 || height <= 0 || width * height > meta.width * meta.height * 0.65) continue;
      const id = view.id + '-region-' + c.id,
        path = join(out, createHash('sha256').update(key).digest('hex').slice(0, 20) + '.png');
      const scale = Math.min(2, 1800 / width, 1200 / height);
      const bytes = await source
        .extract({ left, top, width, height })
        .resize(Math.round(width * scale), Math.round(height * scale))
        .png()
        .toBuffer();
      await writeFile(path, bytes, { mode: 0o600 });
      images.push({ id, path });
      sources.push({
        id,
        derivedFrom: view.id,
        url: view.url,
        tab: view.tab,
        at: view.at,
        revision: view.revision,
        capture: c.id,
        region: { x: left, y: top, width, height },
        scale,
        basis:
          'Enlarged pixels from the named source observation and URL. Full source may be omitted from this focused review; request it if needed. Capture transcription may be wrong.',
      });
    } catch (e) {
      issues.push(c.id + ': ' + String(e));
    }
  }
  return { images, sources, issues };
}
