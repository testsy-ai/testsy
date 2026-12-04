// Touch animation on a run's recording, iOS and Android alike (the system touch dots stay off). Every touch gets a
// short ripple where the finger lands (a small ring for 0.15 s, then a larger fading ring until 0.5 s); a finger that
// moves (drag, slide, swipe, pinch, rotate) or rests (long press) is a dot that glides along its path, frame by frame.
// Rendered with ffmpeg overlays from generated ring images; zero model calls.
import { deflateSync } from 'node:zlib';
import { renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { REC_IN, run, runBinary } from '../util/exec.js';

export type Tap = { t: number; x: number; y: number };
/** One finger on the video: its positions at video times (s), in percent of the screen. One point = a tap. */
export type Touch = Tap[];

/** An RGBA PNG of a ring (red, white halo, light fill), diameter d px, alpha scaled by `alpha`. */
export function ringPng(d: number, alpha = 1): Buffer {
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
  ihdr.writeUInt32BE(d, 0);
  ihdr.writeUInt32BE(d, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const raw = Buffer.alloc((d * 4 + 1) * d);
  const r0 = d / 2,
    w = Math.max(2, d * 0.09);
  for (let y = 0; y < d; y++)
    for (let x = 0; x < d; x++) {
      const dist = Math.hypot(x + 0.5 - r0, y + 0.5 - r0),
        o = y * (d * 4 + 1) + 1 + x * 4;
      const ring = Math.max(0, 1 - Math.abs(dist - (r0 - w)) / w),
        halo = Math.max(0, 1 - Math.abs(dist - (r0 - w * 0.2)) / (w * 0.6)),
        fill = dist < r0 - w ? 0.22 : 0;
      const [r, g, b, a] =
        ring > halo
          ? [225, 29, 72, ring]
          : halo > 0
            ? [255, 255, 255, halo * 0.9]
            : [225, 29, 72, fill];
      raw[o] = r;
      raw[o + 1] = g;
      raw[o + 2] = b;
      raw[o + 3] = Math.round(255 * Math.min(1, a) * alpha);
    }
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** A piecewise-linear expression of t through the points (value v at time t of each), held at both ends. */
export function pathExpr(pts: Array<{ t: number; v: number }>): string {
  const p = pts.filter((q, i) => i === 0 || q.t > pts[i - 1]!.t + 1e-3);
  if (p.length === 1) return p[0]!.v.toFixed(1);
  let e = p[p.length - 1]!.v.toFixed(1);
  for (let i = p.length - 2; i >= 0; i--) {
    const a = p[i]!,
      b = p[i + 1]!;
    e = `if(lt(t,${b.t.toFixed(3)}),${a.v.toFixed(1)}+(${(b.v - a.v).toFixed(1)})*(t-${a.t.toFixed(3)})/${(b.t - a.t).toFixed(3)},${e})`;
  }
  return `if(lt(t,${p[0]!.t.toFixed(3)}),${p[0]!.v.toFixed(1)},${e})`;
}

/** The ffmpeg filter graph (inputs: 0 = video, 1 = small ring, 2 = large ring, 3 = finger dot): a ripple where each
 *  finger lands, and for a finger that moves or rests, the dot gliding along its path while it is down. */
export function touchFilter(
  touches: Touch[],
  w: number,
  h: number,
  small: number,
  large: number,
  dot: number,
  pre = 'fps=30',
): string {
  const ts = touches.filter((t) => t.length > 0);
  if (!ts.length) return '';
  const moving = ts.filter((t) => t.length > 1),
    n = ts.length;
  const parts = [
    `[1:v]split=${n}${ts.map((_, i) => `[s${i}]`).join('')}`,
    `[2:v]split=${n}${ts.map((_, i) => `[l${i}]`).join('')}`,
  ];
  if (moving.length)
    parts.push(`[3:v]split=${moving.length}${moving.map((_, i) => `[d${i}]`).join('')}`);
  const X = (p: Tap) => (p.x / 100) * w,
    Y = (p: Tap) => (p.y / 100) * h;
  // Frames first, then rings: a variable-rate recording has no frames while the screen is still, so a ring drawn on its
  // last frame would be repeated by the 30 fps output until the next frame (rings lingering for seconds).
  parts.push(`[0:v]${pre}[base]`);
  let cur = 'base',
    k = 0;
  ts.forEach((t, i) => {
    const p0 = t[0]!,
      a = Math.max(0, p0.t),
      cx = Math.round(X(p0)),
      cy = Math.round(Y(p0));
    parts.push(
      `[${cur}][s${i}]overlay=${cx - small / 2}:${cy - small / 2}:enable='between(t,${a.toFixed(2)},${(a + 0.15).toFixed(2)})'[a${i}]`,
    );
    parts.push(
      `[a${i}][l${i}]overlay=${cx - large / 2}:${cy - large / 2}:enable='between(t,${(a + 0.15).toFixed(2)},${(a + 0.5).toFixed(2)})'[v${i}]`,
    );
    cur = `v${i}`;
    if (t.length > 1) {
      const end = t[t.length - 1]!.t,
        xs = pathExpr(t.map((p) => ({ t: p.t, v: X(p) - dot / 2 }))),
        ys = pathExpr(t.map((p) => ({ t: p.t, v: Y(p) - dot / 2 })));
      parts.push(
        `[${cur}][d${k}]overlay=x='${xs}':y='${ys}':eval=frame:enable='between(t,${a.toFixed(2)},${(end + 0.12).toFixed(2)})'[m${i}]`,
      );
      cur = `m${i}`;
      k++;
    }
  });
  return parts.join(';') + `;[${cur}]format=yuv420p[out]`;
}

/** Recordings are kept at most this tall (a phone frame on the run page is far smaller; 2622 px iPhone frames took 4× the encode time). */
export const MAX_HEIGHT = 1440;
/** x264 preset for the video passes: veryfast on a runner; a render container sets QA_X264_PRESET=superfast (≈20 % less CPU, larger files). */
export const x264Preset = () =>
  /^(ultrafast|superfast|veryfast|faster|fast|medium)$/.test(process.env.QA_X264_PRESET ?? '')
    ? process.env.QA_X264_PRESET!
    : 'veryfast';

/** Draw the touches onto the recording in place. Output at a steady 30 fps: screen recordings are variable-rate (Android
 * screenrecord writes frames only when the screen changes, on a 1/90000 time base, which ffmpeg's default output mode
 * refuses: "Not yet implemented"), and a still screen must still have frames while a ripple or a moving finger is shown.
 * A keyframe every second (-g 30): the review cut seeks into this file directly, without re-encoding it first.
 * Returns how many touches were drawn (0 when ffmpeg is missing or fails: the plain recording stays). */
export async function drawTouches(
  video: string,
  touches: Touch[],
  log: (m: string) => void,
): Promise<number> {
  const ts = touches.filter((t) => t.length > 0);
  if (!ts.length) return 0;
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
      video,
    ],
    { timeoutMs: 15_000 },
  );
  const [w, h] = probe.stdout.trim().split(',').map(Number);
  if (!w || !h) {
    log('tap overlay: could not read the video size');
    return 0;
  }
  // Scale the source frames first (fewer than the 30 fps output, and the rings are drawn on the small frames): the full
  // 1206 × 2622 iPhone frames scaled after the overlay took ~1.5× longer.
  const oh = Math.min(h, MAX_HEIGHT),
    ow = Math.round((w * oh) / h / 2) * 2;
  const dir = path.dirname(video),
    small = Math.round(ow * 0.06) & ~1,
    large = Math.round(ow * 0.11) & ~1,
    dot = Math.round(ow * 0.075) & ~1;
  const fs = path.join(dir, '.ring-s.png'),
    fl = path.join(dir, '.ring-l.png'),
    fd = path.join(dir, '.dot.png'),
    tmp = path.join(dir, '.taps.mp4');
  writeFileSync(fs, ringPng(small));
  writeFileSync(fl, ringPng(large, 0.7));
  writeFileSync(fd, ringPng(dot, 0.95));
  const r = await run(
    'ffmpeg',
    [
      '-y',
      '-v',
      'error',
      ...REC_IN,
      '-i',
      video,
      '-i',
      fs,
      '-i',
      fl,
      '-i',
      fd,
      '-filter_complex',
      touchFilter(ts, ow, oh, small, large, dot, `scale=${ow}:${oh}:flags=fast_bilinear,fps=30`),
      '-map',
      '[out]',
      '-fps_mode',
      'cfr',
      '-r',
      '30',
      '-c:v',
      'libx264',
      '-preset',
      x264Preset(),
      '-crf',
      '26',
      '-g',
      '30',
      '-pix_fmt',
      'yuv420p',
      '-movflags',
      '+faststart',
      tmp,
    ],
    { timeoutMs: 300_000 },
  );
  rmSync(fs, { force: true });
  rmSync(fl, { force: true });
  rmSync(fd, { force: true });
  if (r.code !== 0) {
    log(`tap overlay failed: ${r.stderr.slice(0, 200)}`);
    rmSync(tmp, { force: true });
    return 0;
  }
  renameSync(tmp, video);
  return ts.length;
}

/** Times (s) in [from, to] where the picture changes, frame to frame: 15 fps grey frames 240 px wide, a change being
 *  at least `minPixels` pixels that moved by more than 32 levels outside the status bar (a readout's digit flipping
 *  counts; the status bar clock does not). Only the window is decoded, so a long run costs one short decode per action. */
export async function changesIn(
  video: string,
  from: number,
  to: number,
  size: { w: number; h: number },
  minPixels = 6,
): Promise<number[]> {
  const W = 240,
    H = Math.max(2, Math.round((W * size.h) / size.w / 2) * 2),
    fps = 15,
    start = Math.max(0, from),
    dur = Math.max(0.2, to - start);
  // Screen recordings are variable-rate (a frame only when the screen changes), and a seek drops the frame that is on
  // screen at the seek point: start decoding at the last frame before the window, so the first comparison has the
  // picture as it was. Frame times come from showinfo with the original timestamps kept (-copyts).
  const pk = await run(
    'ffprobe',
    [
      '-v',
      'error',
      '-select_streams',
      'v:0',
      '-read_intervals',
      `${Math.max(0, start - 120).toFixed(3)}%${(start + dur).toFixed(3)}`,
      '-show_entries',
      'packet=pts_time',
      '-of',
      'csv=p=0',
      video,
    ],
    { timeoutMs: 30_000 },
  );
  const before = pk.stdout
    .split('\n')
    .map(Number)
    .filter((x) => Number.isFinite(x) && x < start)
    .sort((a, b) => a - b)
    .pop();
  const seek = before !== undefined ? Math.max(0, before - 0.005) : Math.max(0, start - 1);
  const r = await runBinary(
    'ffmpeg',
    [
      '-hide_banner',
      '-nostats',
      '-ss',
      seek.toFixed(3),
      '-t',
      (start + dur - seek).toFixed(3),
      '-copyts',
      ...REC_IN,
      '-i',
      video,
      '-vf',
      `fps=${fps},scale=${W}:${H},format=gray,showinfo`,
      '-f',
      'rawvideo',
      '-',
    ],
    { timeoutMs: 60_000 },
  );
  const times = [...r.stderr.matchAll(/pts_time:\s*([0-9.]+)/g)].map((m) => Number(m[1]));
  const frame = W * H,
    n = Math.min(times.length, Math.floor(r.bytes.length / frame)),
    skip = Math.round(H * 0.05) * W,
    out: number[] = [];
  for (let i = 1; i < n; i++) {
    let changed = 0;
    const a = (i - 1) * frame,
      b = i * frame;
    for (let k = skip; k < frame && changed < minPixels; k++)
      if (Math.abs(r.bytes[a + k]! - r.bytes[b + k]!) > 32) changed++;
    if (changed >= minPixels && times[i]! >= start && times[i]! <= start + dur) out.push(times[i]!);
  }
  return out;
}

/** When a touch really happened on the video: the first picture change from shortly before the action was sent (the
 *  recorder's clock runs 0.2–0.6 s ahead of ours) to 0.5 s after it returned — but after the previous action settled —
 *  less the reaction lead (the finger lands just before the screen reacts; see reactionLead). Drivers differ by seconds between sending and touching
 *  (a Maestro flow ~1–5 s, an injected gesture ~0.4 s); a change on screen does not lie. Without one, send + 0.35 s. */
export function touchTime(
  sentAt: number,
  doneAt: number,
  changes: number[],
  previousDoneAt = -Infinity,
  lead = 0.15,
): number {
  const from = touchWindowStart(sentAt, previousDoneAt);
  const c = changes.find((x) => x >= from && x <= doneAt + 0.5);
  return c !== undefined ? Math.max(0, from, sentAt - 0.3, c - lead) : sentAt + 0.35;
}
/** Where to start looking for an action's reaction: up to 0.8 s before its send (the recorder's lead), after the previous
 *  action settled — but always at least 0.3 s before the send, even right after the previous action returned. */
export function touchWindowStart(sentAt: number, previousDoneAt = -Infinity): number {
  return Math.max(sentAt - 0.8, Math.min(previousDoneAt + 0.3, sentAt - 0.3));
}
/** How long before the screen reacts the finger lands: the second tap of a double tap, a long press firing after its
 *  hold, a hold-then-drag moving after 1 s. */
export function reactionLead(action: unknown): number {
  const a = (action ?? {}) as { kind?: string; long?: boolean; double?: boolean; hold?: boolean };
  if ((a.kind === 'tap' || a.kind === 'tapAt') && a.double) return 0.3;
  if ((a.kind === 'tap' || a.kind === 'tapAt') && a.long) return 0.65;
  if (a.kind === 'drag' && a.hold) return 1.1;
  return 0.15;
}

/** A step's caption: "tap r49: Settings tab" → "Tap · Settings tab"; credentials by field, never the value. */
export function captionOf(label: string): string {
  const m = /^(\w+)(?: r\d+)?: (.*)$/.exec(label);
  if (!m) return label.slice(0, 90);
  const verb =
    (
      {
        tap: 'Tap',
        longPress: 'Long-press',
        type: 'Type',
        typeCredential: 'Type sign-in',
        clear: 'Clear',
        swipe: 'Swipe',
        slide: 'Slide',
        doubleTap: 'Double-tap',
        tripleTap: 'Triple-tap',
        twoFingerTap: 'Two-finger tap',
        drag: 'Drag',
        pinch: 'Pinch',
        edgeSwipe: 'Edge swipe',
        device: 'Device',
        back: 'Back',
        home: 'Home',
        launch: 'Open the app',
        terminate: 'Close the app',
        openUrl: 'Open link',
        wait: 'Wait',
      } as Record<string, string>
    )[m[1]!] ?? m[1]!;
  return `${verb} · ${m[2]}`.slice(0, 90);
}
const ts = (t: number) => {
  const ms = Math.max(0, Math.round(t * 1000));
  const h = Math.floor(ms / 3_600_000),
    mi = Math.floor(ms / 60_000) % 60,
    s = Math.floor(ms / 1000) % 60;
  return `${String(h).padStart(2, '0')}:${String(mi).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(ms % 1000).padStart(3, '0')}`;
};
/** WebVTT captions: one cue per step from its video time until the next step (at most 4 s). */
export function stepCaptions(cues: Array<{ t: number; text: string }>): string {
  const sorted = cues.filter((c) => Number.isFinite(c.t) && c.t >= 0).sort((a, b) => a.t - b.t);
  return (
    'WEBVTT\n\n' +
    sorted
      .map(
        (c, i) =>
          `${i + 1}\n${ts(c.t)} --> ${ts(Math.min(c.t + 4, sorted[i + 1]?.t ?? c.t + 4))}\n${c.text.replace(/-->/g, '→')}\n`,
      )
      .join('\n')
  );
}
