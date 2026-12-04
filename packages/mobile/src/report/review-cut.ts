// Review video for app runs (the mobile counterpart of the web engine's edited review, src/review-edit.ts): the
// stretches where the device screen is truly still (detected in the recording with ffmpeg freezedetect: the AI
// observing and deciding) are compressed to HOLD seconds each; everything else plays as recorded. A stretch is never
// cut across an action (tap, typing, swipe…) or within ACTION_GUARD of one, and only stretches of at least MIN_CUT are
// shortened, so every visible change stays in the video; a long stretch with no action that is not still (an animated
// screen while the AI decides) plays FAST times quicker. The full recording stays as the raw video. Zero model calls.
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { REC_IN, run } from '../util/exec.js';
import { x264Preset } from './tap-overlay.js';

/** A shortened stretch of the recording; `out` = its length in the review (HOLD for a still stretch, len / FAST for a
 * long stretch with no action that is not still, e.g. an animated screen while the AI decides). */
export type Range = { start: number; end: number; out?: number };
export const HOLD = 0.7,
  MIN_CUT = 2,
  MARGIN = 0.3,
  FAST = 8,
  MIN_FAST = 6;
const outOf = (c: Range) => c.out ?? HOLD;
/** No cut starts earlier than 0.5 s before an action or ends later than 1.2 s after it (the tap ripple and the reaction). */
export const ACTION_GUARD = { before: 0.5, after: 1.2 };

/** The stretches to compress: still ranges shrunk by MARGIN, split around actions, at least MIN_CUT long. */
export function planCuts(still: Range[], actions: number[], duration: number): Range[] {
  const guards = actions
    .filter(Number.isFinite)
    .map((a) => ({ start: a - ACTION_GUARD.before, end: a + ACTION_GUARD.after }))
    .sort((a, b) => a.start - b.start);
  const out: Range[] = [];
  for (const s of [...still].sort((a, b) => a.start - b.start)) {
    let pieces: Range[] = [
      {
        start: Math.max(MARGIN, s.start + MARGIN),
        end: Math.min(duration - MARGIN, s.end - MARGIN),
      },
    ];
    for (const g of guards)
      pieces = pieces.flatMap((p) =>
        g.end <= p.start || g.start >= p.end
          ? [p]
          : [
              { start: p.start, end: g.start },
              { start: g.end, end: p.end },
            ],
      );
    for (const p of pieces)
      if (p.end - p.start >= MIN_CUT && !out.some((o) => p.start < o.end && p.end > o.start))
        out.push(p);
  }
  // Long stretches with no action that are not still (an animated screen, a spinner) play FAST times quicker.
  const busy = [...guards, ...out].sort((a, b) => a.start - b.start);
  let at = MARGIN;
  const fast: Range[] = [];
  for (const b of [...busy, { start: duration - MARGIN, end: duration }]) {
    if (b.start - at >= MIN_FAST)
      fast.push({ start: at, end: b.start, out: Math.max(1.5, (b.start - at) / FAST) });
    at = Math.max(at, b.end);
  }
  return [...out, ...fast].sort((a, b) => a.start - b.start);
}
/** A moment of the recording → the same moment in the review video. */
export function mapTime(t: number, cuts: Range[]): number {
  let shift = 0;
  for (const c of cuts) {
    if (t >= c.end) shift += c.end - c.start - outOf(c);
    else if (t > c.start) return c.start - shift + ((t - c.start) / (c.end - c.start)) * outOf(c);
    else break;
  }
  return t - shift;
}
export const savedSeconds = (cuts: Range[]) =>
  cuts.reduce((n, c) => n + (c.end - c.start - outOf(c)), 0);

/** Still ranges of a video (ffmpeg freezedetect; noise tolerant enough for a blinking cursor, not for a spinner). */
export async function stillRanges(video: string, minSec = MIN_CUT): Promise<Range[]> {
  const r = await run(
    'ffmpeg',
    [
      '-hide_banner',
      '-nostats',
      ...REC_IN,
      '-i',
      video,
      '-vf',
      `freezedetect=n=0.002:d=${minSec}`,
      '-map',
      '0:v',
      '-f',
      'null',
      '-',
    ],
    { timeoutMs: 300_000 },
  );
  return parseFreezes(r.stderr + r.stdout);
}
export function parseFreezes(log: string): Range[] {
  const out: Range[] = [];
  let start: number | null = null;
  for (const m of log.matchAll(/freeze_(start|end): ([\d.]+)/g)) {
    if (m[1] === 'start') start = Number(m[2]);
    else if (start !== null) {
      out.push({ start, end: Number(m[2]) });
      start = null;
    }
  }
  return out;
}

/** Render the review: recorded parts as they are, each cut played in HOLD seconds; segments encoded one by one (low
 * memory, frame-accurate seeking) and joined. Returns false when ffmpeg fails (the recording is then the review). */
export async function renderReview(
  video: string,
  out: string,
  cuts: Range[],
  duration: number,
  log: (m: string) => void,
): Promise<boolean> {
  const dir = path.join(path.dirname(out), '.review-parts');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const parts: { from: number; to: number; speed: number; hold: boolean }[] = [];
  let at = 0;
  for (const c of cuts) {
    if (c.start - at > 0.04) parts.push({ from: at, to: c.start, speed: 1, hold: false });
    parts.push({
      from: c.start,
      to: c.end,
      speed: outOf(c) / (c.end - c.start),
      hold: c.out === undefined,
    });
    at = c.end;
  }
  if (duration - at > 0.04) parts.push({ from: at, to: duration, speed: 1, hold: false });
  const files: string[] = [];
  for (const [i, p] of parts.entries()) {
    const f = path.join(dir, `p${String(i).padStart(3, '0')}.mp4`);
    // A shortened stretch is still by definition: its first frame held for HOLD s (a speed-up would keep the stretch's
    // length on variable-rate recordings, which have no frames while nothing changes).
    const r = await run(
      'ffmpeg',
      [
        '-y',
        '-v',
        'error',
        '-ss',
        p.from.toFixed(3),
        ...(p.hold ? [] : ['-to', p.to.toFixed(3)]),
        ...REC_IN,
        '-i',
        video,
        '-an',
        '-vf',
        p.hold
          ? `select=eq(n\\,0),loop=loop=${Math.round(HOLD * 30) - 1}:size=1:start=0,setpts=N/30/TB,format=yuv420p`
          : `setpts=${p.speed === 1 ? '' : `${p.speed.toFixed(5)}*`}(PTS-STARTPTS),fps=30,format=yuv420p`,
        ...(p.hold ? ['-frames:v', String(Math.round(HOLD * 30))] : []),
        '-r',
        '30',
        '-c:v',
        'libx264',
        '-preset',
        x264Preset(),
        '-crf',
        '26',
        '-video_track_timescale',
        '15360',
        f,
      ],
      { timeoutMs: 300_000 },
    );
    if (r.code !== 0) {
      log(`review video: part ${i} failed: ${r.stderr.slice(0, 200)}`);
      rmSync(dir, { recursive: true, force: true });
      return false;
    }
    files.push(f);
  }
  const list = path.join(dir, 'list.txt');
  writeFileSync(list, files.map((f) => `file '${path.basename(f)}'`).join('\n') + '\n');
  const tmp = out.replace(/\.mp4$/, '.tmp.mp4');
  const j = await run(
    'ffmpeg',
    [
      '-y',
      '-v',
      'error',
      '-f',
      'concat',
      '-safe',
      '0',
      '-i',
      list,
      '-c',
      'copy',
      '-movflags',
      '+faststart',
      tmp,
    ],
    { timeoutMs: 300_000 },
  );
  rmSync(dir, { recursive: true, force: true });
  if (j.code !== 0) {
    log(`review video: join failed: ${j.stderr.slice(0, 200)}`);
    rmSync(tmp, { force: true });
    return false;
  }
  renameSync(tmp, out);
  return true;
}

/** Make video/review.mp4 next to the recording when compressing saves at least `minSaved` seconds. */
export async function makeReview(
  recording: string,
  actions: number[],
  log: (m: string) => void,
  minSaved = 5,
  opts: { constantRate?: boolean } = {},
): Promise<null | {
  path: string;
  durationSec: number;
  originalDurationSec: number;
  cuts: Range[];
}> {
  const probe = await run(
    'ffprobe',
    ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', recording],
    { timeoutMs: 15_000 },
  );
  const duration = Number(probe.stdout.trim());
  if (!(duration > 0)) return null;
  const cuts = planCuts(await stillRanges(recording), actions, duration);
  if (savedSeconds(cuts) < minSaved) {
    log(`review video: nothing worth shortening (${savedSeconds(cuts).toFixed(1)} s)`);
    return null;
  }
  const out = path.join(path.dirname(recording), 'review.mp4'),
    t = Date.now();
  // Cut points need a frame at every moment: variable-rate recordings (Android screenrecord, simctl) have none while the
  // screen is still, so seeking would land on a frame seconds earlier. Normalise to 30 fps first (a copy; the recording stays).
  // A recording that already went through the tap overlay is 30 fps with a keyframe a second (opts.constantRate): used as is.
  let cfr = recording;
  if (!opts.constantRate) {
    cfr = path.join(path.dirname(recording), '.review-cfr.mp4');
    const n = await run(
      'ffmpeg',
      [
        '-y',
        '-v',
        'error',
        ...REC_IN,
        '-i',
        recording,
        '-an',
        '-vf',
        'fps=30,format=yuv420p',
        '-c:v',
        'libx264',
        '-preset',
        x264Preset(),
        '-crf',
        '24',
        '-g',
        '30',
        cfr,
      ],
      { timeoutMs: 300_000 },
    );
    if (n.code !== 0) {
      log(`review video: normalising failed: ${n.stderr.slice(0, 200)}`);
      rmSync(cfr, { force: true });
      return null;
    }
  }
  const ok = await renderReview(cfr, out, cuts, duration, log);
  if (cfr !== recording) rmSync(cfr, { force: true });
  if (!ok) return null;
  const d = await run(
    'ffprobe',
    ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', out],
    { timeoutMs: 15_000 },
  );
  const durationSec = Number(d.stdout.trim()) || mapTime(duration, cuts);
  log(
    `review video: ${duration.toFixed(0)} s → ${durationSec.toFixed(0)} s (${cuts.length} still stretches shortened) in ${((Date.now() - t) / 1000).toFixed(1)} s`,
  );
  return { path: 'video/review.mp4', durationSec, originalDurationSec: duration, cuts };
}
