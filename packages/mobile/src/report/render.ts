// Rendering after the verdict: the touch moments on the recording, the tap/gesture overlay, the review video, the step
// captions and the report. Reads only files the run wrote (result.json, render.json, captures.json, video/run.mp4), so it
// runs anywhere with node + ffmpeg: on the Mac right after the run (local and dev runs), or in a Cloudflare container
// after the Mac has uploaded the run and gone back to work (cloud runs: `render --run <dir>`).
import { onFrame, readFits, type Fit } from '../device/orient-video.js';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { run } from '../util/exec.js';
import { appendSafe, writeSafe } from '../util/redact.js';
import type { RunResult } from '../run/result.js';
import type { FingerPath } from './gesture-trail.js';
import {
  captionOf,
  changesIn,
  drawTouches,
  reactionLead,
  stepCaptions,
  touchTime,
  touchWindowStart,
} from './tap-overlay.js';
import { FAST, HOLD, makeReview, mapTime, type Range } from './review-cut.js';
import { buildMobileReport, pngSize, renderHtml } from './qa-report.js';

/** What rendering needs beyond result.json: device-side timings the result does not keep. */
export type RenderInput = {
  schema: 'mobile-render/1';
  /** Epoch ms of the recording's time 0. */ videoZero: number;
  /** Per act step: epoch ms the driver returned (the end of the window the touch is searched in). */ actDoneAt: Record<
    string,
    number
  >;
  /** Per gesture step: the fingers' paths (percent positions, ms from the touch). */ fingerTrails: Record<
    string,
    FingerPath[]
  >;
  /** Screenshot sizes (evidence/*.png): the report is rebuilt where the screenshots are not (a container). */ shots?: Record<
    string,
    { width: number; height: number }
  >;
  /** A recording set upright on one frame (the device turned): where each stretch sits on the frame (orient-video). */ fits?: Fit[];
};

export function renderInputOf(
  out: string,
  videoZero: number,
  actDoneAt: Map<string, number>,
  fingerTrails: Map<string, FingerPath[]>,
): RenderInput {
  const shots: Record<string, { width: number; height: number }> = {};
  try {
    for (const n of readdirSync(path.join(out, 'evidence')))
      if (n.endsWith('.png')) {
        const sz = pngSize(path.join(out, 'evidence', n));
        if (sz) shots[`evidence/${n}`] = sz;
      }
  } catch {
    /* no screenshots */
  }
  const fits = readFits(path.join(out, 'video/run.mp4'));
  return {
    schema: 'mobile-render/1',
    videoZero,
    actDoneAt: Object.fromEntries(actDoneAt),
    fingerTrails: Object.fromEntries(fingerTrails),
    shots,
    ...(fits ? { fits } : {}),
  };
}

/** The recording as it is (no review cut yet): what the report links before rendering, or when rendering fails. */
export async function rawVideo(
  out: string,
  startedAt: number | undefined,
): Promise<NonNullable<RunResult['video']>> {
  const probe = await run(
    'ffprobe',
    [
      '-v',
      'error',
      '-show_entries',
      'format=duration',
      '-of',
      'csv=p=0',
      path.join(out, 'video/run.mp4'),
    ],
    { timeoutMs: 15_000 },
  );
  return {
    path: 'video/run.mp4',
    durationSec: probe.code === 0 ? Math.round(Number(probe.stdout.trim())) || 0 : 0,
    startedAt,
    captions: null,
  };
}

/** Whether a run still has rendering to do: a recording that started, and render.json beside it. */
export const renderPending = (result: Pick<RunResult, 'render'>) =>
  result.render?.status === 'pending';

/** Render a finished run in place: updates result.json (video, step touch moments, render status) and the report. */
export async function renderRun(
  dir: string,
  opts: { log?: (m: string) => void } = {},
): Promise<RunResult> {
  const out = path.resolve(dir);
  const logFile = path.join(out, 'render.log');
  const log = (m: string) => {
    const line = `${new Date().toISOString()} ${m}`;
    appendSafe(logFile, line + '\n');
    opts.log?.(line);
  };
  const t0 = Date.now();
  const result = JSON.parse(readFileSync(path.join(out, 'result.json'), 'utf8')) as RunResult;
  const captures = existsSync(path.join(out, 'captures.json'))
    ? JSON.parse(readFileSync(path.join(out, 'captures.json'), 'utf8'))
    : [];
  const ri = existsSync(path.join(out, 'render.json'))
    ? (JSON.parse(readFileSync(path.join(out, 'render.json'), 'utf8')) as RenderInput)
    : null;
  const rec = path.join(out, 'video/run.mp4');
  if (ri && existsSync(rec)) {
    try {
      result.video = await renderVideo(out, result, ri, log);
      result.render = { status: 'done', ms: Date.now() - t0, at: new Date().toISOString() };
    } catch (e) {
      log(`render failed: ${(e as Error).message}`);
      result.render = {
        status: 'failed',
        ms: Date.now() - t0,
        at: new Date().toISOString(),
        error: (e as Error).message.slice(0, 300),
      };
    }
  } else
    result.render = {
      status: 'failed',
      ms: 0,
      at: new Date().toISOString(),
      error: ri ? 'recording missing' : 'render.json missing',
    };
  writeSafe(path.join(out, 'result.json'), result);
  const report = buildMobileReport(result, { out, captures, shots: ri?.shots });
  writeSafe(path.join(out, 'report.json'), report);
  try {
    writeSafe(path.join(out, 'report.html'), await renderHtml(report));
  } catch (e) {
    log(`report.html not rendered: ${(e as Error).message}`);
  }
  log(`render ${result.render.status} in ${Date.now() - t0} ms`);
  return result;
}

/** Touch moments → overlay → review cut → captions. Mutates result.steps (touchedAt); returns the run's video record. */
export async function renderVideo(
  out: string,
  result: RunResult,
  ri: RenderInput,
  log: (m: string) => void,
): Promise<NonNullable<RunResult['video']>> {
  const { videoZero } = ri;
  const steps = result.steps;
  const rec = path.join(out, 'video/run.mp4');
  const touchAt = new Map<string, number>();
  // Every action's real moment on the video: where the screen first reacts after it was sent (drivers touch up to
  // seconds after the send). Rings, the review cuts and the captions all use it.
  const size = await run(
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
      rec,
    ],
    { timeoutMs: 15_000 },
  )
    .then((r) => {
      const [w, h] = r.stdout.trim().split(',').map(Number);
      return w && h ? { w, h } : null;
    })
    .catch(() => null);
  let prevDone = -Infinity,
    seen = 0,
    total = 0;
  for (const st of steps) {
    if (st.kind !== 'act' || st.status !== 'done' || !st.actAt) continue;
    total++;
    const sent = (st.actAt - videoZero) / 1000,
      done = ((ri.actDoneAt[st.id] ?? st.actAt + 2000) - videoZero) / 1000,
      from = touchWindowStart(sent, prevDone);
    const changes = size
      ? await changesIn(rec, from, done + 0.5, size).catch((e) => {
          log(`touch moment ${st.id}: ${(e as Error).message.slice(0, 120)}`);
          return [] as number[];
        })
      : [];
    const t = touchTime(sent, done, changes, prevDone, reactionLead(st.action));
    touchAt.set(st.id, t);
    if (changes.length) seen++;
    st.touchedAt = Math.round(videoZero + t * 1000);
    prevDone = done;
  }
  log(
    `touch moments: ${seen} of ${total} actions seen on the recording${size ? '' : ' (video size unreadable)'}`,
  );
  // A gesture's fingers are drawn from that moment along their paths (a dot gliding while the finger is down).
  const touches = steps
    .filter((st) => st.kind === 'act' && st.status === 'done' && st.marker && touchAt.has(st.id))
    .flatMap((st) => {
      const t = touchAt.get(st.id)!,
        fp = ri.fingerTrails[st.id];
      return fp
        ? fp.map((f) => f.map((p) => ({ t: t + p.dt / 1000, x: p.x, y: p.y })))
        : [[{ t, x: st.marker!.left, y: st.marker!.top }]];
    });
  // A recording set upright on one frame (orient-video): each touch where its stretch of the video sits on the frame.
  const fits = ri.fits ?? readFits(rec);
  if (fits) for (const f of touches) for (const p of f) Object.assign(p, onFrame(fits, p.t, p));
  const n = await drawTouches(rec, touches, log).catch((e) => {
    log(`tap overlay: ${(e as Error).message}`);
    return 0;
  });
  if (n) log(`tap animation: ${n} touches drawn on the recording`);
  let video = await rawVideo(out, videoZero || undefined);
  // Review video (like the web engine's): still stretches (the AI observing and deciding) shortened to 0.7 s each,
  // never across an action; the full recording stays as the raw video. Step times below follow the review.
  let cuts: Range[] = [];
  const actionTimes = steps
    .filter((st) => st.kind === 'act' && st.actAt)
    .map((st) => touchAt.get(st.id) ?? (st.actAt! + 350 - videoZero) / 1000);
  const review = await makeReview(rec, actionTimes, log, 5, { constantRate: n > 0 }).catch((e) => {
    log(`review video: ${(e as Error).message}`);
    return null;
  });
  if (review) {
    cuts = review.cuts;
    video = {
      ...video,
      path: review.path,
      durationSec: Math.round(review.durationSec),
      original: 'video/run.mp4',
      originalDurationSec: Math.round(review.originalDurationSec),
      cuts,
    };
  }
  // Captions: one cue per step (what the step did, at its moment in the video) and one per shortened stretch; the report links each step there.
  const cues = [
    ...steps
      .filter((st) => st.index > 0)
      .map((st) => ({
        t: mapTime(
          touchAt.has(st.id)
            ? Math.max(0, touchAt.get(st.id)! - 0.3)
            : ((st.actAt ?? Date.parse(st.at)) - videoZero) / 1000,
          cuts,
        ),
        text: captionOf(st.label),
      })),
    ...cuts.map((c) => ({
      t: mapTime(c.start, cuts),
      text:
        c.out === undefined
          ? `AI deciding: ${(c.end - c.start).toFixed(1)} s shown in ${HOLD} s`
          : `AI deciding: ${(c.end - c.start).toFixed(0)} s at ${FAST}× speed`,
    })),
  ];
  writeSafe(path.join(out, 'video/run.vtt'), stepCaptions(cues));
  video.captions = 'video/run.vtt';
  return video;
}
