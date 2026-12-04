// A run's recording that follows the device's orientation. The recorders keep one frame shape: Android's screenrecord
// the physical screen's (a phone turned to landscape was a strip across the middle of a portrait frame, a1107), the
// simulator's recordVideo the portrait screen's (an iPad turned to landscape lay on its side, status bar on the right,
// qg1102 device-display). Recorders mark when the device turns (TurnWatch); at the end the pieces are set upright and
// fitted onto one frame, the shape of the orientation the run spent longest in, and where each piece sits on that frame
// is written beside the video (<name>.fit.json) for the touch animation.
import { readFileSync, renameSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { REC_IN, run } from '../util/exec.js';

/** Where a stretch of the video sits on the frame: seconds, and percent of the frame. */
export type Fit = { from: number; to: number; x: number; y: number; w: number; h: number };
/** A stretch of a recording to set upright: `ss`..`ss + dur` of `file` (dur: to its end), turned a quarter by `turn`
 *  (ffmpeg transpose: 2 = counter-clockwise), `w` × `h` once upright. */
export type Piece = { file: string; ss: number; dur?: number; turn?: 1 | 2; w: number; h: number };

/** Watches a "turned a quarter from the device's own orientation" flag (the hardware's, set by rotations and by what
 *  observations sense) and keeps when the screen turned, in seconds from `zero`. `initial`: the screen's state at the
 *  start when it is read off the device (the run's starting orientation is set before the hardware flag knows it);
 *  after that, a change of the flag is a turn. */
export class TurnWatch {
  readonly marks: Array<{ t: number; turned: boolean }> = [];
  private timer: NodeJS.Timeout | null = null;
  private seen = false;
  constructor(
    private readonly turned: () => boolean,
    private readonly onTurn?: (turned: boolean) => void,
  ) {}
  start(zero: number, initial?: boolean) {
    this.seen = this.turned();
    this.marks.push({ t: 0, turned: initial ?? this.seen });
    this.timer = setInterval(() => {
      const now = this.turned();
      if (now === this.seen) return;
      this.seen = now;
      if (now !== this.current) {
        this.marks.push({ t: (Date.now() - zero) / 1000, turned: now });
        this.onTurn?.(now);
      }
    }, 300);
    this.timer.unref?.();
  }
  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
  get current() {
    return this.marks[this.marks.length - 1]?.turned ?? false;
  }
  get everTurned() {
    return this.marks.some((m) => m.turned);
  }
}

export async function videoSize(
  file: string,
): Promise<{ w: number; h: number; dur: number } | null> {
  // JSON, not csv: the stream and format lines come in an order csv does not name, and a simulator recording's duration
  // can be N/A at one level (ol1102 iPad: a 0.1 s video came out of a 4-minute recording).
  const r = await run(
    'ffprobe',
    [
      '-v',
      'error',
      '-select_streams',
      'v:0',
      '-show_entries',
      'stream=width,height,duration:format=duration',
      '-of',
      'json',
      file,
    ],
    { timeoutMs: 15_000 },
  ).catch(() => null);
  try {
    const j = JSON.parse(r?.stdout ?? '') as {
      streams?: Array<{ width?: number; height?: number; duration?: string }>;
      format?: { duration?: string };
    };
    const st = j.streams?.[0],
      d = [j.format?.duration, st?.duration].map(Number).find((x) => Number.isFinite(x) && x > 0);
    return st?.width && st.height ? { w: st.width, h: st.height, dur: d ?? 0 } : null;
  } catch {
    return null;
  }
}

/** The frame: the shape (portrait or landscape) the pieces spend longest in, the largest such piece's size, at most `maxH` tall. */
export function frameOf(
  pieces: Array<Piece & { dur: number }>,
  maxH = 1440,
): { W: number; H: number } {
  let land = 0,
    port = 0;
  for (const p of pieces) {
    if (p.w > p.h) land += p.dur;
    else port += p.dur;
  }
  const want = land > port,
    best =
      pieces.filter((p) => p.w > p.h === want).sort((a, b) => b.w * b.h - a.w * a.h)[0] ??
      pieces[0]!;
  const k = Math.min(1, maxH / best.h),
    even = (v: number) => Math.max(2, Math.round((v * k) / 2) * 2);
  return { W: even(best.w), H: even(best.h) };
}

/** Where each piece lands on a W × H frame (fitted, centred), in percent, with its stretch of the output. */
export function fitsOf(pieces: Array<Piece & { dur: number }>, W: number, H: number): Fit[] {
  let t = 0;
  return pieces.map((p) => {
    const k = Math.min(W / p.w, H / p.h),
      w = p.w * k,
      h = p.h * k;
    const f = {
      from: t,
      to: t + p.dur,
      x: ((W - w) / 2 / W) * 100,
      y: ((H - h) / 2 / H) * 100,
      w: (w / W) * 100,
      h: (h / H) * 100,
    };
    t += p.dur;
    return f;
  });
}

/** The pieces upright on one frame, joined into `out` (re-encoded, 30 fps). Each piece lasts exactly its `dur` (the
 *  recorder's own clock: a short gap between Android segments is filled with the last frame), so the video keeps the
 *  run's time. Returns where each piece sits, or null when ffmpeg failed (nothing is written then). */
export async function composeUpright(
  pieces: Piece[],
  out: string,
  x264 = 'veryfast',
): Promise<Fit[] | null> {
  // Every piece but the last lasts its stated time; the last runs to the end of its recording (never trimmed: a length
  // read wrong must not cut the video). Its length is measured for the fit table only.
  const ps: Array<Piece & { len: number }> = [];
  for (const [i, p] of pieces.entries()) {
    const last = i === pieces.length - 1,
      len = p.dur ?? Math.max(0, ((await videoSize(p.file))?.dur ?? 0) - p.ss);
    if (last || len > 0.05) ps.push({ ...p, ...(last ? { dur: undefined } : {}), len });
  }
  if (!ps.length) return null;
  const { W, H } = frameOf(ps.map((p) => ({ ...p, dur: p.len }))),
    args: string[] = ['-y', '-v', 'error'],
    graph: string[] = [];
  ps.forEach((p, i) => {
    args.push(
      '-ss',
      p.ss.toFixed(3),
      ...(p.dur !== undefined ? ['-t', (p.dur + 0.5).toFixed(3)] : []),
      ...REC_IN,
      '-i',
      p.file,
    );
    const hold =
      p.dur !== undefined
        ? `,tpad=stop_mode=clone:stop_duration=${p.dur.toFixed(3)},trim=duration=${p.dur.toFixed(3)}`
        : '';
    graph.push(
      `[${i}:v]${p.turn ? `transpose=${p.turn},` : ''}scale=${W}:${H}:force_original_aspect_ratio=decrease,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=30${hold},setpts=PTS-STARTPTS[v${i}]`,
    );
  });
  graph.push(
    `${ps.map((_, i) => `[v${i}]`).join('')}concat=n=${ps.length}:v=1:a=0,format=yuv420p[out]`,
  );
  const tmp = out.replace(/\.mp4$/, '') + '.upright.mp4';
  const r = await run(
    'ffmpeg',
    [
      ...args,
      '-filter_complex',
      graph.join(';'),
      '-map',
      '[out]',
      '-c:v',
      'libx264',
      '-preset',
      x264,
      '-crf',
      '22',
      '-movflags',
      '+faststart',
      tmp,
    ],
    { timeoutMs: 600_000 },
  ).catch((e) => ({ code: 1, stderr: String(e), stdout: '' }));
  // Kept only when it is as long as what went in (the stated pieces plus the last one's measured length, when known).
  const want = ps.reduce((a, p) => a + p.len, 0),
    got = r.code === 0 && existsSync(tmp) ? ((await videoSize(tmp))?.dur ?? 0) : 0;
  if (!(got > 0) || (want > 1 && got < want * 0.9)) {
    rmSync(tmp, { force: true });
    return null;
  }
  renameSync(tmp, out);
  const fits = fitsOf(
    ps.map((p, i) => ({
      ...p,
      dur:
        i === ps.length - 1
          ? Math.max(p.len, got - ps.slice(0, -1).reduce((a, q) => a + q.len, 0))
          : p.len,
    })),
    W,
    H,
  );
  writeFileSync(fitPath(out), JSON.stringify(fits));
  return fits;
}

export const fitPath = (video: string) => video.replace(/\.mp4$/, '') + '.fit.json';
export function readFits(video: string): Fit[] | null {
  try {
    return JSON.parse(readFileSync(fitPath(video), 'utf8')) as Fit[];
  } catch {
    return null;
  }
}

/** A point in percent of the device's screen at video time t → percent of the frame. */
export function onFrame(
  fits: Fit[] | null,
  t: number,
  p: { x: number; y: number },
): { x: number; y: number } {
  const f = fits?.find((q) => t >= q.from && t < q.to) ?? fits?.[fits.length - 1];
  return f ? { x: f.x + (p.x * f.w) / 100, y: f.y + (p.y * f.h) / 100 } : p;
}

/** Simulator recording (portrait frame, landscape lying on its side): the stretches in landscape turned upright. */
export function simPieces(
  file: string,
  size: { w: number; h: number; dur: number },
  marks: Array<{ t: number; turned: boolean }>,
): Piece[] {
  const portraitW = Math.min(size.w, size.h),
    portraitH = Math.max(size.w, size.h);
  return marks
    .map((m, i) => {
      const end = marks[i + 1]?.t;
      return {
        file,
        ss: m.t,
        ...(end !== undefined ? { dur: end - m.t } : {}),
        ...(m.turned
          ? { turn: 2 as const, w: portraitH, h: portraitW }
          : { w: portraitW, h: portraitH }),
      };
    })
    .filter((p) => p.dur === undefined || p.dur > 0.05);
}
