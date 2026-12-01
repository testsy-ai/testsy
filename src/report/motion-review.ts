/** The review video: the run's recording cut to its actions, with captions. */
import { verdictCaption } from '../evidence/verdict-summary.js';
import { readFile, writeFile, mkdir, rm, rename } from 'node:fs/promises';
import { resolve, basename } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import sharp from 'sharp';
import type { Evidence } from '../protocol/contract.js';
const exec = promisify(execFile);
export interface VideoFrame {
  video: string;
  frame: number;
  fps: number;
  atMs: number;
  targetId: string | null;
  capture: boolean;
  normalViewport: boolean;
  width: number;
  height: number;
  sourceWidth: number;
  sourceHeight: number;
}
export interface MotionSegment {
  video: string;
  from: number;
  to: number;
  duration: number;
  hold: boolean;
  caption: string;
  atMs: number;
  targetId: string;
  point?: { x: number; y: number };
}
const short = (s: unknown, n = 110) =>
  String(s ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, n);
const native = new Set([
  'click',
  'input',
  'navigate',
  'go_back',
  'scroll',
  'switch',
  'close',
  'send_keys',
  'select_dropdown',
  'upload_file',
  'dismiss_overlay',
]);
const safe = (f: VideoFrame) =>
  !f.capture &&
  f.normalViewport &&
  Boolean(f.targetId) &&
  f.sourceWidth === f.width &&
  f.sourceHeight === f.height;
function actionCaption(action: any, before: any, failed: boolean) {
  const kind = Object.keys(action)[0],
    arg = action[kind] ?? {},
    target = before?.target?.[0];
  const label = short(
    target?.text || target?.attributes?.['aria-label'] || target?.attributes?.title,
    75,
  );
  let caption =
    kind === 'dismiss_overlay'
      ? 'Close the blocking panel'
      : kind === 'input'
        ? `${/search/i.test(label + ' ' + target?.attributes?.type) ? 'Search for' : 'Enter'} “${short(arg.text, 70)}”`
        : kind === 'click'
          ? `Click${label ? ' “' + label + '”' : ''}`
          : kind === 'scroll'
            ? `Scroll ${arg.down === false ? 'up' : 'down'}`
            : kind === 'switch'
              ? 'Switch tab'
              : kind === 'navigate'
                ? 'Open the page'
                : kind === 'go_back'
                  ? 'Go back'
                  : kind === 'close'
                    ? 'Close tab'
                    : kind === 'send_keys'
                      ? `Press ${short(arg.keys, 40)}`
                      : kind === 'upload_file'
                        ? 'Upload the file'
                        : 'Select an option';
  return failed ? caption + ' — action failed' : caption;
}
function checkCaption(c: any) {
  // Omit compiler clarification prose from the customer caption, never from the actual check.
  const summary = c.requirement
    .replace(/;\s*no\s+(?:particular|specific)\b.*$/i, '')
    .replace(/^Verify\s+(that\s+)?/i, '')
    .replace(/\s+matches?\s+.*$/i, '')
    .replace(/^Find\b/i, 'Found');
  const label = short(summary.charAt(0).toUpperCase() + summary.slice(1), 95);
  const value = c.actual !== undefined ? short(c.actual, 55) : '';
  return `${label} — ${c.status === 'verified' ? (c.kind === 'comparison' ? 'matched' : 'verified') : c.status === 'mismatch' ? 'did not match (failed)' : 'not completed'}${value ? ' · ' + value : ''}`;
}
/** Only accepted native frames can become source clips. No elapsed-time/video-time approximation. */
export function motionStory(frames: VideoFrame[], events: Evidence[], result: any) {
  if (!frames.length) throw Error('Native frame clock unavailable');
  for (const f of frames)
    if (
      !/^video\/[^/]+\.mp4$/.test(f.video) ||
      !Number.isInteger(f.frame) ||
      f.frame < 0 ||
      !(f.fps > 0) ||
      !Number.isFinite(f.atMs)
    )
      throw Error('Invalid native frame clock');
  const available = frames.filter(safe),
    chapters: { atMs: number; segments: MotionSegment[] }[] = [];
  const preceding = (at: number, target?: string | null) =>
    available.filter((f) => f.atMs <= at && (!target || f.targetId === target)).at(-1);
  const hold = (
    f: VideoFrame,
    caption: string,
    duration: number,
    point?: { x: number; y: number },
  ): MotionSegment => ({
    video: f.video,
    from: f.frame / f.fps,
    to: (f.frame + 1) / f.fps,
    duration,
    hold: true,
    caption,
    atMs: f.atMs,
    targetId: f.targetId!,
    point,
  });
  const initial = events.find((e) => e.screenshot && e.url && !e.url.startsWith('about:')) as any;
  const opening = initial && preceding(initial.atMs, initial.targetId);
  if (opening)
    chapters.push({ atMs: initial.atMs - 1, segments: [hold(opening, 'Open the website', 1.2)] });
  for (const event of events as any[]) {
    const action = event.label?.after,
      kind = action && Object.keys(action)[0],
      m = event.motion;
    if (!native.has(kind) || !m) continue;
    const before = events.find((e) => e.id === event.beforeEvent) as any;
    const caption = actionCaption(
      action,
      before,
      Boolean(event.result?.error || event.result?.success === false),
    );
    let candidates = available.filter((f) => f.atMs >= m.startMs - 100 && f.atMs <= m.endMs + 80);
    // Retain action onset and arrival for long waits, cutting the middle rather than speeding through it.
    if (m.endMs - m.startMs > 5000)
      candidates = candidates.filter((f) => f.atMs <= m.startMs + 1400 || f.atMs >= m.endMs - 1800);
    const groups: VideoFrame[][] = [];
    for (const f of candidates) {
      const g = groups.at(-1),
        p = g?.at(-1);
      if (!p || p.video !== f.video || p.targetId !== f.targetId || f.frame !== p.frame + 1)
        groups.push([f]);
      else g!.push(f);
    }
    const segments: MotionSegment[] = [];
    const meta = event.result?.metadata,
      point =
        kind === 'click' && Number.isFinite(meta?.click_x) && Number.isFinite(meta?.click_y)
          ? { x: meta.click_x, y: meta.click_y }
          : undefined;
    const pre = preceding(m.startMs, m.sourceTargetId);
    // Browser-use may auto-scroll before clicking. Never draw post-scroll coordinates
    // on the pre-scroll viewport unless they still land inside the observed target.
    const rect = before?.reviewTarget;
    if (
      pre &&
      point &&
      rect &&
      rect.width > 0 &&
      rect.height > 0 &&
      point.x >= Math.max(0, rect.x) &&
      point.y >= Math.max(0, rect.y) &&
      point.x < Math.min(pre.width, rect.x + rect.width) &&
      point.y < Math.min(pre.height, rect.y + rect.height)
    )
      segments.push(hold(pre, caption, 0.5, point));
    for (const group of groups) {
      const first = group[0],
        last = group.at(-1)!;
      const elapsed = Math.max(0.12, (last.atMs - first.atMs) / 1000),
        duration = Math.min(4, Math.max(0.35, elapsed));
      segments.push({
        video: first.video,
        from: first.frame / first.fps,
        to: (last.frame + 1) / last.fps,
        duration,
        hold: group.length === 1,
        caption,
        atMs: first.atMs,
        targetId: first.targetId!,
      });
    }
    const last = candidates.at(-1) ?? pre;
    const shown = segments.reduce((n, s) => n + s.duration, 0);
    if (last && shown < 2.2) segments.push(hold(last, caption, 2.2 - shown));
    if (segments.length) chapters.push({ atMs: m.startMs, segments });
  }
  const checksByEvent = new Map<number, any[]>();
  for (const c of result.verification?.checks ?? []) {
    if (!['comparison', 'observation'].includes(c.kind)) continue;
    const e = events.filter((e) => (c.evidence ?? []).some((r: any) => r.event === e.id)).at(-1);
    if (e) checksByEvent.set(e.id, [...(checksByEvent.get(e.id) ?? []), c]);
  }
  for (const [id, checks] of checksByEvent) {
    const e = events.find((e) => e.id === id) as any,
      f = preceding(e.atMs, e.targetId);
    if (!f) continue;
    // Identical visible summaries share a caption; detailed per-check verdicts remain in the report.
    const captions = [...new Set(checks.map(checkCaption))];
    for (let i = 0; i < captions.length; i += 2)
      chapters.push({
        atMs: e.atMs + i * 0.01,
        segments: [hold(f, captions.slice(i, i + 2).join(' | '), 3)],
      });
  }
  const last = available.at(-1);
  if (last) chapters.push({ atMs: Infinity, segments: [hold(last, verdictCaption(result), 2.5)] });
  const segments = chapters.sort((a, b) => a.atMs - b.atMs).flatMap((c) => c.segments);
  if (!segments.some((s) => !s.hold))
    throw Error('No safe motion frames recorded; motion review unavailable');
  return {
    segments,
    excludedFrames: frames.length - available.length,
    motionSegments: segments.filter((s) => !s.hold).length,
    duration: segments.reduce((n, s) => n + s.duration, 0),
  };
}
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
