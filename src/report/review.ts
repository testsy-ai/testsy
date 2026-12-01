/** The review video renderer: stills and motion of the run, with the verdict. */
import { verdictCaption } from '../evidence/verdict-summary.js';
import { readFile, writeFile, mkdir, rm, rename } from 'node:fs/promises';
import { resolve, basename, relative } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import sharp from 'sharp';
import type { Evidence } from '../protocol/contract.js';
import { type VideoFrame, short, native, safe, motionStory } from './motion-story.js';
export { type VideoFrame, type MotionSegment, motionStory } from './motion-story.js';
/** copy of the shared native-motion review renderer (src/report/motion-review.ts), extended with V11's gestures
 * (click_at, drag, wheel, hover, pinch, check, press, type_text) and touch captions. Copied, not edited in place, so V10's
 * renderer stays unchanged. */
const exec = promisify(execFile);
const esc = (s: string) =>
  s.replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!,
  );
export async function renderMotionReview(out: string, result: any, events: Evidence[]) {
  const began = Date.now();
  const frames: VideoFrame[] = (await readFile(resolve(out, 'video-clock.jsonl'), 'utf8'))
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((s) => JSON.parse(s));
  const story = motionStory(frames, events, result),
    width = frames[0].width,
    height = frames[0].height;
  for (const video of new Set(frames.map((f) => f.video))) {
    const stream = JSON.parse(
      (
        await exec('ffprobe', [
          '-v',
          'error',
          '-select_streams',
          'v:0',
          '-show_entries',
          'stream=nb_frames',
          '-of',
          'json',
          resolve(out, video),
        ])
      ).stdout,
    ).streams[0];
    const clock = frames.filter((f) => f.video === video);
    if (Number(stream.nb_frames) !== clock.length || clock.some((f, i) => f.frame !== i))
      throw Error('Native video frame count differs from clock');
  }
  const work = resolve(out, '.motion-review-work');
  await mkdir(work, { recursive: true });
  const parts: string[] = [],
    chapters: any[] = [];
  let output = 0;
  try {
    for (const [i, s] of story.segments.entries()) {
      const caption = short(s.caption, 260),
        words = caption.split(' '),
        lines: string[] = [];
      let line = '';
      for (const word of words) {
        if (line.length + word.length > 90) {
          lines.push(line);
          line = '';
        }
        line += (line ? ' ' : '') + word;
      }
      if (line) lines.push(line);
      const ring = s.point
        ? `<circle cx="${s.point.x}" cy="${s.point.y}" r="18" fill="#ffbf4740" stroke="#ffbf47" stroke-width="4"/><circle cx="${s.point.x}" cy="${s.point.y}" r="3" fill="#142239"/>`
        : '';
      const svg = `<svg width="${width}" height="${height + 112}">${ring}<rect y="${height}" width="100%" height="112" fill="#142239"/>${lines
        .slice(0, 3)
        .map(
          (l, j) =>
            `<text x="24" y="${height + 30 + j * 28}" fill="white" font-family="Arial" font-size="22">${esc(l)}</text>`,
        )
        .join('')}</svg>`;
      const overlay = resolve(work, `caption-${i}.png`);
      await sharp(Buffer.from(svg)).png().toFile(overlay);
      const framesOut = Math.max(1, Math.round(s.duration * 25)),
        duration = framesOut / 25,
        part = resolve(work, `part-${i}.mp4`);
      const time = s.hold
        ? `trim=end_frame=1,setpts=PTS-STARTPTS,tpad=stop_mode=clone:stop_duration=${duration}`
        : `trim=duration=${s.to - s.from},setpts=(PTS-STARTPTS)*${duration / (s.to - s.from)},tpad=stop_mode=clone:stop_duration=1`;
      await exec(
        'ffmpeg',
        [
          '-hide_banner',
          '-loglevel',
          'error',
          '-y',
          '-ss',
          String(s.from),
          '-i',
          resolve(out, s.video),
          '-loop',
          '1',
          '-i',
          overlay,
          '-filter_complex',
          `[0:v]${time},fps=25,crop=${width}:${height},pad=${width}:${height + 112}:0:0:black[v];[v][1:v]overlay=0:0:shortest=1,format=yuv420p[o]`,
          '-map',
          '[o]',
          '-frames:v',
          String(framesOut),
          '-an',
          '-c:v',
          'libx264',
          '-preset',
          'ultrafast',
          '-crf',
          '23',
          '-threads',
          '2',
          part,
        ],
        { timeout: 120000, maxBuffer: 2e6 },
      );
      chapters.push({ ...s, outputAt: output, outputDuration: duration });
      output += duration;
      parts.push(part);
    }
    await writeFile(
      resolve(work, 'concat.txt'),
      parts.map((p) => `file '${basename(p)}'`).join('\n'),
    );
    await exec(
      'ffmpeg',
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        '-f',
        'concat',
        '-safe',
        '0',
        '-i',
        resolve(work, 'concat.txt'),
        '-c',
        'copy',
        '-movflags',
        '+faststart',
        resolve(work, 'review.mp4'),
      ],
      { timeout: 120000 },
    );
    await mkdir(resolve(out, 'customer'), { recursive: true });
    await rename(resolve(work, 'review.mp4'), resolve(out, 'customer/review.mp4'));
    const manifest = {
      version: 1,
      kind: 'edited-native-motion',
      timing: 'accepted-encoded-frame-clock',
      duration: output,
      renderMs: Date.now() - began,
      width,
      height: height + 112,
      motionSegments: story.motionSegments,
      excludedFrames: story.excludedFrames,
      chapters,
      limitations: [
        'Short action clips and readable holds; AI waits and capture/abnormal-viewport frames are omitted.',
        'Added click markers require matching pre-action target geometry; otherwise only native interaction highlights remain. This is an edited review, not real-time playback.',
      ],
    };
    await writeFile(resolve(out, 'motion-review.json'), JSON.stringify(manifest, null, 2));
    return manifest;
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

function reviewAction(action: any, touch = false) {
  if (!action?.type) return action;
  const { type, ...args } = action;
  const tagged = (o: any) => (touch ? { ...o, __touch: true } : o);
  switch (type) {
    case 'fill':
      return { input: args };
    case 'key':
      return { send_keys: { keys: args.key } };
    case 'back':
      return { go_back: {} };
    case 'scroll':
      return { scroll: { ...args, down: args.dy >= 0 } };
    case 'upload':
      return { upload_file: args };
    case 'select':
      return { select_dropdown: args };
    default:
      return tagged({ [type]: args });
  }
}

/** Translate recorded facts only. This adapter neither calls AI nor changes QA results. */
export function reviewEvidence(out: string, result: any, trace: any[], observations: any[]) {
  const events = observations.map((o, id) => {
    if (!Number.isFinite(o.atMs) || !o.tabKey)
      throw Error('Synchronized observation timing unavailable');
    const screenshot = relative(resolve(out), resolve(o.screenshot));
    if (!/^screen-\d+\.png$/.test(screenshot)) throw Error('Unexpected review screenshot path');
    return {
      id,
      atMs: o.atMs,
      targetId: o.tabKey,
      url: o.url,
      screenshot,
      label: 'observation',
    } as any;
  });
  const byObservation = new Map(observations.map((o, i) => [o.id, events[i]]));
  const byAction = new Map<string, any>();
  for (const t of trace) {
    const before = byObservation.get(t.before),
      after = byObservation.get(t.after);
    if (!after) continue;
    byAction.set(t.id, after);
    if (!before || !t.motion) continue;
    if (
      ![t.motion.startMs, t.motion.endMs].every(Number.isFinite) ||
      t.motion.endMs < t.motion.startMs
    ) {
      throw Error('Invalid action timing; no guessed video alignment');
    }
    if (t.reviewTarget) {
      before.target = [{ text: t.reviewTarget.text, attributes: t.reviewTarget.attributes }];
      before.reviewTarget = t.reviewTarget.rect;
    }
    Object.assign(after, {
      label: { after: reviewAction(t.action, !!result.device?.touch) },
      beforeEvent: before.id,
      motion: t.motion,
      result: { error: t.error, success: t.status === 'passed', metadata: t.metadata },
    });
  }
  const captures = new Map<string, any>((result.captures ?? []).map((c: any) => [c.id, c]));
  const requirements = new Map<string, any>(
    (result.contract?.obligations ?? []).map((r: any) => [r.id, r]),
  );
  const checks = (result.audit?.checks ?? []).map((c: any) => {
    const requirement = requirements.get(c.id);
    const evidence = (c.sources ?? []).flatMap((source: string) => {
      const capture = captures.get(source);
      const event = byObservation.get(capture?.observation ?? source) ?? byAction.get(source);
      return event ? [{ event: event.id }] : [];
    });
    const values = [
      ...new Set(
        (c.sources ?? []).flatMap((id: string) =>
          captures.has(id) ? [captures.get(id).value] : [],
        ),
      ),
    ];
    return {
      id: c.id,
      status: c.status,
      requirement: requirement?.requirement ?? c.id,
      kind:
        requirement?.kind === 'constraint'
          ? 'constraint'
          : requirement?.kind === 'comparison'
            ? 'comparison'
            : 'observation',
      evidence,
      ...(values.length ? { actual: values.join(' / ') } : {}),
    };
  });
  const uiWarningEvents = (result.uiWarnings ?? []).flatMap((w: any) => {
    const e = byObservation.get(w.observation);
    return e
      ? [
          {
            event: e.id,
            caption: 'UI warning (does not affect the result): ' + w.description,
            point: {
              x: Math.round(w.bbox.x + w.bbox.width / 2),
              y: Math.round(w.bbox.y + w.bbox.height / 2),
            },
          },
        ]
      : [];
  });
  return {
    events,
    result: {
      ...result,
      uiWarningEvents,
      verification: {
        checks,
        coverageComplete:
          requirements.size > 0 &&
          (result.audit?.coverageGaps ?? []).length === 0 &&
          [...requirements.keys()].every((id) => checks.some((c: any) => c.id === id)),
      },
    },
  };
}

export type RunReview = {
  status: 'available' | 'unavailable';
  path?: string;
  duration?: number;
  renderMs: number;
  aiCalls: 0;
  aiCostUsd: 0;
  computeCostUsd: null;
  reason?: string;
  motionSegments?: number;
  excludedFrames?: number;
};

export async function renderRunReview(
  out: string,
  result: any,
  trace: any[],
  observations: any[],
): Promise<RunReview> {
  const start = Date.now();
  let review: RunReview;
  try {
    // Missing historical clock data must never become an approximate/slideshow review.
    await readFile(resolve(out, 'video-clock.jsonl'), 'utf8');
    const adapted = reviewEvidence(out, result, trace, observations);
    const rendered = await renderMotionReview(out, adapted.result, adapted.events);
    review = {
      status: 'available',
      path: 'customer/review.mp4',
      duration: rendered.duration,
      renderMs: Date.now() - start,
      aiCalls: 0,
      aiCostUsd: 0,
      computeCostUsd: null,
      motionSegments: rendered.motionSegments,
      excludedFrames: rendered.excludedFrames,
    };
  } catch (error) {
    review = {
      status: 'unavailable',
      reason: String(error),
      renderMs: Date.now() - start,
      aiCalls: 0,
      aiCostUsd: 0,
      computeCostUsd: null,
    };
  }
  // A separate rendering result preserves original assertion and cost records.
  await writeFile(resolve(out, 'video-review.json'), JSON.stringify(review, null, 2));
  return review;
}
