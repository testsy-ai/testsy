// Snapping a coarse grid tap onto the line of text the model named, read by OCR from the same screenshot.
import type { OcrLine } from '../device/ocr.js';

/** A full-grid cell is coarse (a sixth of the width, a twelfth of the height: ~67×73 pt on an iPhone), and a row of text
 *  it only partly covers is missed: the centre lands on the neighbouring row (fix-1029a flutter-ios-choices: "Sydney
 *  Harbour Bridge suggestion", on a row boundary, opened Sydney Opera House six times; gate-1028b-again photos-edit:
 *  "Extensions row in the More menu" opened Markup twice). When the target the controller named begins with a line of
 *  text read on the screenshot, and the cell overlaps that line while its centre misses it, the line's centre is tapped.
 *  Points and the cell size are percents of the screen; OCR boxes are fractions. Null: tap the cell as asked. */
export function snapCellToText(
  tap: { x: number; y: number },
  cell: { w: number; h: number },
  target: string,
  lines: OcrLine[],
): { x: number; y: number; text: string } | null {
  const norm = (s: string) =>
    s
      .normalize('NFKC')
      .replace(/[’‘]/g, "'")
      .replace(/["“”]/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase();
  const t = norm(target);
  const starts = (l: string) =>
    l.length >= 3 &&
    /[a-z]/.test(l) &&
    t.startsWith(l) &&
    (t.length === l.length || !/[a-z0-9]/.test(t[l.length]!));
  const named = lines.map((l) => ({ l, n: norm(l.text) })).filter((c) => starts(c.n));
  if (!named.length) return null;
  const longest = Math.max(...named.map((c) => c.n.length));
  const overlaps = (b: OcrLine) =>
    b.x * 100 < tap.x + cell.w / 2 &&
    (b.x + b.w) * 100 > tap.x - cell.w / 2 &&
    b.y * 100 < tap.y + cell.h / 2 &&
    (b.y + b.h) * 100 > tap.y - cell.h / 2;
  const near = named.filter((c) => c.n.length === longest && overlaps(c.l));
  if (near.length !== 1) return null;
  const b = near[0]!.l;
  if (
    tap.x >= b.x * 100 &&
    tap.x <= (b.x + b.w) * 100 &&
    tap.y >= b.y * 100 &&
    tap.y <= (b.y + b.h) * 100
  )
    return null;
  return {
    x: Math.round((b.x + b.w / 2) * 1000) / 10,
    y: Math.round((b.y + b.h / 2) * 1000) / 10,
    text: b.text,
  };
}
