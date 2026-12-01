/** Numbered marks drawn over a screenshot, so a model can point at a control by number. */
import sharp from 'sharp';
import { z } from 'zod';
import type { ObservedElement } from '../data/observation.js';

/** Full-screen targeting (last vision fallback in warm replay): numbered marks drawn over the current viewport
 * screenshot, so the model answers with a mark number instead of coordinates. The engine maps the number back
 * to the element it drew, and the replay checkpoint still verifies the outcome. */
export type Mark = {
  n: number;
  ref: string;
  tag: string;
  role?: string | null;
  label: string;
  group?: string;
  box: { x: number; y: number; width: number; height: number };
};

export const locateSchema = z
  .object({
    mark: z.number().int().min(0).max(99),
    confidence: z.enum(['high', 'medium', 'low']),
    reason: z.string().max(300),
  })
  .strict();
export const LOCATE_PROMPT = `Warm replay could not find a saved control on the current page by its structure or by comparing nearby candidates. Image "saved" shows the control the passed run acted on, outlined in blue inside a crop of its surroundings. Image "screen" is the CURRENT full viewport; every interactive element in view carries a numbered red mark at its top-left corner, and marks[] lists each number with the element's tag, role, label and group. Find the element that is the SAME control as the saved one: same function and meaning (same label or icon; a different live count inside an otherwise identical label is the same control), not merely something nearby or similar-looking. A different item, option, date or product is not the same control. Return mark = its number, or 0 if it is not visible on this screen. confidence is high only when exactly one mark clearly qualifies. Return responseSchema.`;

/** Interactive, visible, unoccluded elements inside the viewport, nearest to the saved position first, numbered 1..max. */
export function viewportMarks(
  index: ObservedElement[],
  scroll: { x: number; y: number },
  viewport: { width: number; height: number },
  near?: { x: number; y: number },
  max = 60,
): Mark[] {
  const inView = index
    .filter((e) => e.interactive && !e.occluded && e.box.width > 2 && e.box.height > 2)
    .map((e) => ({
      e,
      box: {
        x: e.box.x - scroll.x,
        y: e.box.y - scroll.y,
        width: e.box.width,
        height: e.box.height,
      },
    }))
    .filter(
      ({ box }) =>
        box.x + box.width > 0 &&
        box.y + box.height > 0 &&
        box.x < viewport.width &&
        box.y < viewport.height,
    );
  const d = (b: Mark['box']) =>
    near ? Math.hypot(b.x + b.width / 2 - near.x, b.y + b.height / 2 - near.y) : b.y * 10000 + b.x;
  return inView
    .sort((a, b) => d(a.box) - d(b.box))
    .slice(0, max)
    .sort((a, b) => a.box.y - b.box.y || a.box.x - b.box.x)
    .map(({ e, box }, i) => ({
      n: i + 1,
      ref: e.ref,
      tag: e.tag,
      role: e.role ?? null,
      label: (e.name || e.text || e.value || '').replace(/\s+/g, ' ').trim().slice(0, 80),
      ...(e.group ? { group: e.group } : {}),
      box,
    }));
}

const esc = (s: string) =>
  s.replace(/[<>&"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' })[c]!);
/** Draws an outline and a numbered tag for every mark. Returns the PNG written to dest. */
export async function drawMarks(screenshot: string | Buffer, marks: Mark[], dest: string) {
  const img = sharp(screenshot);
  const { width = 1280, height = 800 } = await img.metadata();
  const parts = marks
    .map((m) => {
      const x = Math.max(0, Math.round(m.box.x)),
        y = Math.max(0, Math.round(m.box.y)),
        w = Math.round(m.box.width),
        h = Math.round(m.box.height);
      const t = String(m.n),
        tw = 7 * t.length + 6;
      const ty = y >= 14 ? y - 14 : y;
      return `<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="none" stroke="#e00" stroke-width="1.5"/><rect x="${x}" y="${ty}" width="${tw}" height="14" fill="#e00"/><text x="${x + 3}" y="${ty + 11}" font-family="Arial,Helvetica,sans-serif" font-size="11" font-weight="bold" fill="#fff">${esc(t)}</text>`;
    })
    .join('');
  const svg = Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">${parts}</svg>`,
  );
  await img
    .composite([{ input: svg, top: 0, left: 0 }])
    .png()
    .toFile(dest);
  return dest;
}

/** Outlines the saved target inside its crop (box relative to the crop) so "the saved control" is unambiguous. */
export async function outlineTarget(
  src: string,
  box: { x: number; y: number; width: number; height: number },
  dest: string,
) {
  const img = sharp(src);
  const { width = 1, height = 1 } = await img.metadata();
  const svg = Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect x="${Math.max(1, Math.round(box.x) - 2)}" y="${Math.max(1, Math.round(box.y) - 2)}" width="${Math.round(box.width) + 4}" height="${Math.round(box.height) + 4}" fill="none" stroke="#06f" stroke-width="2.5"/></svg>`,
  );
  const buf = await img
    .composite([{ input: svg, top: 0, left: 0 }])
    .png()
    .toBuffer();
  await (await import('node:fs/promises')).writeFile(dest, buf);
  return dest;
}
