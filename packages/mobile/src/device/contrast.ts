// Text contrast from screen pixels (the method of Android's Accessibility Test Framework TextContrastCheck): inside a
// text element's box the most frequent colour is the background, the text colour is the frequent colour that stands
// out most from it; WCAG contrast ratio between the two. Anti-aliased edge pixels are rare, so they do not count.
export type Rgb = [number, number, number];

const lin = (c: number) => {
  const s = c / 255;
  return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
};
export const luminance = ([r, g, b]: Rgb) => 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
export function contrastRatio(a: Rgb, b: Rgb): number {
  const x = luminance(a),
    y = luminance(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

/** rgb: raw rgb24 pixels of a `width`-wide screen; box: [x1, y1, x2, y2] in those pixels. Null when the box holds one colour. */
export function textContrast(
  rgb: Buffer,
  width: number,
  box: [number, number, number, number],
  minShare = 0.01,
): { ratio: number; fg: Rgb; bg: Rgb } | null {
  const height = Math.floor(rgb.length / 3 / width);
  const [x1, y1, x2, y2] = [
    Math.max(0, box[0]),
    Math.max(0, box[1]),
    Math.min(width, box[2]),
    Math.min(height, box[3]),
  ];
  if (x2 - x1 < 2 || y2 - y1 < 2) return null;
  const counts = new Map<number, { n: number; sum: Rgb }>();
  let total = 0;
  for (let y = y1; y < y2; y++)
    for (let x = x1; x < x2; x++) {
      const i = (y * width + x) * 3,
        r = rgb[i]!,
        g = rgb[i + 1]!,
        b = rgb[i + 2]!;
      const k = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3); // 5 bits a channel: near colours are one colour
      const c = counts.get(k) ?? { n: 0, sum: [0, 0, 0] as Rgb };
      c.n++;
      c.sum[0] += r;
      c.sum[1] += g;
      c.sum[2] += b;
      counts.set(k, c);
      total++;
    }
  const colours = [...counts.values()]
    .map((c) => ({ n: c.n, rgb: c.sum.map((s) => Math.round(s / c.n)) as Rgb }))
    .sort((a, b) => b.n - a.n);
  const bg = colours[0]!.rgb;
  const fgs = colours.slice(1).filter((c) => c.n >= total * minShare);
  if (!fgs.length) return null;
  const fg = fgs.reduce((best, c) =>
    contrastRatio(c.rgb, bg) > contrastRatio(best.rgb, bg) ? c : best,
  ).rgb;
  return { ratio: Math.round(contrastRatio(fg, bg) * 100) / 100, fg, bg };
}
