// Numbered grid for targets the accessibility tree does not have (maps, games, charts, custom-drawn views, iOS web
// content): the screenshot the controller sees is overlaid with a 6 × 12 grid of numbered cells, and the controller answers
// tapCell with a cell number; the engine taps the cell's centre (percent of the screen, so every adapter maps it to its
// own units). The mobile counterpart of the web engine's numbered marks (src/evidence/marks.ts). No dependencies: the overlay
// is an RGBA PNG drawn here (5×7 bitmap digits) and composited with ffmpeg.
import { deflateSync } from 'node:zlib';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { run } from '../util/exec.js';

export const GRID = { cols: 6, rows: 12 } as const;
/** A grid over a region of the screen (percent): the full screen (6 × 12), or a zoom around a cell (9 × 9, finer). */
export type GridSpec = {
  region: { x: number; y: number; w: number; h: number };
  cols: number;
  rows: number;
};
export const FULL_GRID: GridSpec = {
  region: { x: 0, y: 0, w: 100, h: 100 },
  cols: GRID.cols,
  rows: GRID.rows,
};
export const cellCount = (g: GridSpec = FULL_GRID) => g.cols * g.rows;
/** Centre of cell n (1-based, row by row from the top left) in percent of the SCREEN. */
export function cellCenter(n: number, g: GridSpec = FULL_GRID): { x: number; y: number } | null {
  if (!Number.isInteger(n) || n < 1 || n > cellCount(g)) return null;
  const i = n - 1,
    c = i % g.cols,
    r = Math.floor(i / g.cols);
  return {
    x: Math.round((g.region.x + ((c + 0.5) / g.cols) * g.region.w) * 100) / 100,
    y: Math.round((g.region.y + ((r + 0.5) / g.rows) * g.region.h) * 100) / 100,
  };
}
/** The full-grid cell (1-based) that holds a point given in percent of the screen. */
export function cellAt(x: number, y: number, g: GridSpec = FULL_GRID): number {
  const c = Math.min(g.cols - 1, Math.max(0, Math.floor(((x - g.region.x) / g.region.w) * g.cols))),
    r = Math.min(g.rows - 1, Math.max(0, Math.floor(((y - g.region.y) / g.region.h) * g.rows)));
  return r * g.cols + c + 1;
}
/** The zoom around a full-grid cell: that cell and its neighbours (3 × 3 cells, clamped to the screen), with a 9 × 9 grid:
 * each close-up cell is a third of a full cell (about 22 × 24 pt on a phone), so its centre lands inside a small control such as
 * an alert's capsule button (a 6 × 6 close-up put centres beside them). */
export function zoomAround(n: number): GridSpec | null {
  if (!cellCenter(n)) return null;
  const i = n - 1,
    c = i % GRID.cols,
    r = Math.floor(i / GRID.cols),
    cw = 100 / GRID.cols,
    rh = 100 / GRID.rows;
  const c0 = Math.min(Math.max(c - 1, 0), GRID.cols - 3),
    r0 = Math.min(Math.max(r - 1, 0), GRID.rows - 3);
  return { region: { x: c0 * cw, y: r0 * rh, w: 3 * cw, h: 3 * rh }, cols: 9, rows: 9 };
}
const DIGITS: Record<string, string[]> = {
  '0': ['01110', '10001', '10011', '10101', '11001', '10001', '01110'],
  '1': ['00100', '01100', '00100', '00100', '00100', '00100', '01110'],
  '2': ['01110', '10001', '00001', '00010', '00100', '01000', '11111'],
  '3': ['11110', '00001', '00001', '01110', '00001', '00001', '11110'],
  '4': ['00010', '00110', '01010', '10010', '11111', '00010', '00010'],
  '5': ['11111', '10000', '11110', '00001', '00001', '10001', '01110'],
  '6': ['00110', '01000', '10000', '11110', '10001', '10001', '01110'],
  '7': ['11111', '00001', '00010', '00100', '01000', '01000', '01000'],
  '8': ['01110', '10001', '10001', '01110', '10001', '10001', '01110'],
  '9': ['01110', '10001', '10001', '01111', '00001', '00010', '01100'],
};
/** The grid overlay as an RGBA PNG of w × h: thin lines and a label box with the cell number at each cell's top left. */
export function gridOverlayPng(
  w: number,
  h: number,
  G: { cols: number; rows: number } = GRID,
): Buffer {
  const px = Buffer.alloc(w * h * 4);
  const set = (x: number, y: number, r: number, g: number, b: number, a: number) => {
    if (x < 0 || y < 0 || x >= w || y >= h) return;
    const o = (y * w + x) * 4;
    px[o] = r;
    px[o + 1] = g;
    px[o + 2] = b;
    px[o + 3] = a;
  };
  const lw = Math.max(1, Math.round(w / 400));
  for (let c = 1; c < G.cols; c++) {
    const x0 = Math.round((c / G.cols) * w);
    for (let y = 0; y < h; y++)
      for (let k = -lw; k <= lw; k++)
        set(x0 + k, y, k === 0 ? 255 : 20, k === 0 ? 0 : 20, k === 0 ? 120 : 20, 170);
  }
  for (let r = 1; r < G.rows; r++) {
    const y0 = Math.round((r / G.rows) * h);
    for (let x = 0; x < w; x++)
      for (let k = -lw; k <= lw; k++)
        set(x, y0 + k, k === 0 ? 255 : 20, k === 0 ? 0 : 20, k === 0 ? 120 : 20, 170);
  }
  // digit pixel size: small, so labels do not hide content, but ~20 px tall after the model's copy is shrunk to 1400 px
  // (brain/model.ts modelImages: a 1206-wide screen is scaled by 0.53) — 6 px digits here are 42 px, 22 px in the copy.
  const s = Math.max(2, Math.round(w / (G.cols * 36)));
  for (let n = 1; n <= G.cols * G.rows; n++) {
    const i = n - 1,
      cx = Math.round(((i % G.cols) / G.cols) * w) + lw + 2,
      cy = Math.round((Math.floor(i / G.cols) / G.rows) * h) + lw + 2;
    const text = String(n),
      bw = text.length * 6 * s + 2 * s,
      bh = 9 * s;
    for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) set(cx + x, cy + y, 255, 0, 120, 140); // see-through label box
    [...text].forEach((d, k) =>
      DIGITS[d]!.forEach((row, ry) =>
        [...row].forEach((bit, rx) => {
          if (bit === '1')
            for (let a = 0; a < s; a++)
              for (let b = 0; b < s; b++)
                set(cx + s + k * 6 * s + rx * s + a, cy + s + ry * s + b, 255, 255, 255, 255);
        }),
      ),
    );
  }
  const crcT = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (b: Buffer) => {
    let c = 0xffffffff;
    for (const x of b) c = crcT[(c ^ x) & 0xff]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const t = Buffer.from(type),
      l = Buffer.alloc(4),
      c = Buffer.alloc(4);
    l.writeUInt32BE(data.length);
    c.writeUInt32BE(crc(Buffer.concat([t, data])));
    return Buffer.concat([l, t, data, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) px.copy(raw, y * (w * 4 + 1) + 1, y * w * 4, (y + 1) * w * 4);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}
/** The screenshot with the grid on top (written next to it as <name>-grid.png, or -zoom.png for a zoomed region, which
 * is cropped and enlarged 2×); null when ffmpeg is unavailable. */
export async function gridShot(shotFile: string, g: GridSpec = FULL_GRID): Promise<string | null> {
  const probe = await run(
    'ffprobe',
    [
      '-v',
      'error',
      '-select_streams',
      'v:0',
      '-show_entries',
      'stream=width,height',
      '-of',
      'csv=p=0',
      shotFile,
    ],
    { timeoutMs: 10_000 },
  );
  const [W, H] = probe.stdout.trim().split(',').map(Number);
  if (!W || !H) return null;
  const zoom = g !== FULL_GRID && (g.region.w < 100 || g.region.h < 100);
  const cx = Math.round((g.region.x / 100) * W),
    cy = Math.round((g.region.y / 100) * H),
    cw = Math.round((g.region.w / 100) * W) & ~1,
    ch = Math.round((g.region.h / 100) * H) & ~1;
  const w = zoom ? cw * 2 : W,
    h = zoom ? ch * 2 : H;
  const overlay = shotFile.replace(/\.png$/, '-overlay.png'),
    out = shotFile.replace(/\.png$/, zoom ? '-zoom.png' : '-grid.png');
  writeFileSync(overlay, gridOverlayPng(w, h, g));
  const pre = zoom
    ? `[0:v]crop=${cw}:${ch}:${cx}:${cy},scale=${w}:${h}:flags=lanczos[b];[b][1:v]overlay=0:0`
    : '[0:v][1:v]overlay=0:0';
  const r = await run(
    'ffmpeg',
    ['-y', '-v', 'error', '-i', shotFile, '-i', overlay, '-filter_complex', pre, out],
    { timeoutMs: 20_000 },
  );
  rmSync(overlay, { force: true });
  return r.code === 0 ? out : null;
}

/** Share (0–1) of the screen that differs between two screenshots, below the status bar (its clock ticks): both are
 * shrunk to 60 × 130 grey pixels and a pixel counts when it moved by more than 24 levels. null when ffmpeg can't read them. */
export async function screenDiff(a: string, b: string): Promise<number | null> {
  const W = 60,
    H = 130;
  const grey = async (f: string): Promise<Buffer | null> => {
    const raw = f.replace(/\.png$/, '') + '.diff.gray';
    const r = await run(
      'ffmpeg',
      ['-y', '-v', 'error', '-i', f, '-vf', `scale=${W}:${H},format=gray`, '-f', 'rawvideo', raw],
      { timeoutMs: 10_000 },
    );
    try {
      return r.code === 0 ? readFileSync(raw) : null;
    } catch {
      return null;
    } finally {
      rmSync(raw, { force: true });
    }
  };
  const [x, y] = await Promise.all([grey(a), grey(b)]);
  if (!x || !y || x.length !== W * H || y.length !== W * H) return null;
  return pixelDiff(x, y, W, H);
}

/** Share (0–1) of a box around a touch point (percent of the screen) that differs between two screenshots: a switch
 * or checkbox flipping inside content the tree cannot see (a WebView drawn as a platform view) changes a few pixels,
 * far under the whole-screen threshold. The box is 30 % of the width by 10 % of the height. */
export async function screenDiffNear(
  a: string,
  b: string,
  p: { left: number; top: number },
): Promise<number | null> {
  const W = 60,
    H = 130;
  const grey = async (f: string): Promise<Buffer | null> => {
    const raw = f.replace(/\.png$/, '') + '.near.gray';
    const r = await run(
      'ffmpeg',
      ['-y', '-v', 'error', '-i', f, '-vf', `scale=${W}:${H},format=gray`, '-f', 'rawvideo', raw],
      { timeoutMs: 10_000 },
    );
    try {
      return r.code === 0 ? readFileSync(raw) : null;
    } catch {
      return null;
    } finally {
      rmSync(raw, { force: true });
    }
  };
  const [x, y] = await Promise.all([grey(a), grey(b)]);
  if (!x || !y || x.length !== W * H || y.length !== W * H) return null;
  const cx = Math.round((p.left / 100) * W),
    cy = Math.round((p.top / 100) * H),
    hw = Math.round(W * 0.15),
    hh = Math.round(H * 0.05);
  const x0 = Math.max(0, cx - hw),
    x1 = Math.min(W, cx + hw),
    y0 = Math.max(Math.ceil(H * 0.06), cy - hh),
    y1 = Math.min(H, cy + hh);
  let n = 0,
    all = 0;
  for (let yy = y0; yy < y1; yy++)
    for (let xx = x0; xx < x1; xx++) {
      all++;
      if (Math.abs(x[yy * W + xx]! - y[yy * W + xx]!) > 24) n++;
    }
  return all ? n / all : null;
}

/** The share of pixels that differ by more than 24 grey levels, skipping the top 6 % (status bar). */
export function pixelDiff(x: Uint8Array, y: Uint8Array, W: number, H: number): number {
  const top = Math.ceil(H * 0.06);
  let n = 0;
  for (let i = top * W; i < W * H; i++) if (Math.abs(x[i]! - y[i]!) > 24) n++;
  return n / (W * (H - top));
}
