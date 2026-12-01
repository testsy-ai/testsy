/** The motion story of a run: what each action did on screen, in order, for the review. */
import { type Evidence } from '../protocol/contract.js';
import { verdictCaption } from '../evidence/verdict-summary.js';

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

export const short = (s: unknown, n = 110) =>
  String(s ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, n);

export const native = new Set([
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
  'click_at',
  'drag',
  'wheel',
  'hover',
  'hover_at',
  'pinch',
  'check',
  'press',
  'type_text',
  'drag_ref',
  'wheel_ref',
  'press_hold',
  'pinch_ref',
  'select_text',
  'swipe',
  'multi_touch',
  'rotate',
]);

export const safe = (f: VideoFrame) =>
  !f.capture &&
  f.normalViewport &&
  Boolean(f.targetId) &&
  f.sourceWidth === f.width &&
  f.sourceHeight === f.height;

export function actionCaption(action: any, before: any, failed: boolean) {
  const kind = Object.keys(action)[0],
    arg = action[kind] ?? {},
    target = before?.target?.[0];
  const label = short(
    target?.text || target?.attributes?.['aria-label'] || target?.attributes?.title,
    75,
  );
  // gestures and keys (the touch flag comes from the run's device).
  const q = label ? ' “' + label + '”' : '',
    tap = !!action.__touch;
  const multi =
    kind === 'click' &&
    (arg.count > 1 || (arg.button && arg.button !== 'left') || arg.modifiers?.length);
  const mods = arg.modifiers?.length
    ? arg.modifiers.map((m: string) => (m === 'ControlOrMeta' ? 'Cmd/Ctrl' : m)).join('+') + '-'
    : '';
  const gesture =
    kind === 'click_at' || multi
      ? mods +
        (arg.button === 'right'
          ? tap
            ? 'Long-press'
            : 'Right-click'
          : arg.button === 'middle'
            ? 'Middle-click'
            : arg.count === 3
              ? 'Triple-click'
              : arg.count === 2
                ? tap
                  ? 'Double-tap'
                  : 'Double-click'
                : tap
                  ? 'Tap'
                  : 'Click') +
        q
      : kind === 'drag' || kind === 'drag_ref'
        ? (tap ? 'Swipe' : 'Drag') + q
        : kind === 'press_hold'
          ? 'Press and hold' + q
          : kind === 'swipe'
            ? (arg.edge ? 'Swipe from the edge ' : 'Swipe ') +
              arg.direction +
              (label ? ' — ' + label : '')
            : kind === 'multi_touch'
              ? (
                  {
                    rotate: 'Rotate with two fingers',
                    pan: 'Pan with two fingers',
                    pinch: 'Pinch',
                    tap: 'Two-finger tap',
                  } as any
                )[arg.gesture] + q
              : kind === 'rotate'
                ? 'Turn the device to ' + arg.orientation
                : kind === 'select_text'
                  ? 'Select text' + (arg.text ? ' “' + short(arg.text, 60) + '”' : q)
                  : kind === 'wheel' || kind === 'wheel_ref'
                    ? 'Turn the mouse wheel' +
                      (!arg.dy && arg.dx ? ' sideways' : arg.dy < 0 ? ' up' : ' down') +
                      (label ? ' — ' + label : '')
                    : kind === 'pinch' || kind === 'pinch_ref'
                      ? (arg.scale > 1 ? 'Pinch out to zoom in' : 'Pinch in to zoom out') +
                        (label ? ' — ' + label : '')
                      : kind === 'hover' || kind === 'hover_at'
                        ? 'Point at' + q
                        : kind === 'check'
                          ? (arg.checked === false ? 'Untick' : 'Tick') + q
                          : kind === 'press'
                            ? 'Press ' + short(arg.key, 40)
                            : kind === 'type_text'
                              ? 'Type “' + short(arg.text, 60) + '”'
                              : kind === 'click' && tap
                                ? 'Tap' + q
                                : null;
  if (gesture) return failed ? gesture + ' — action failed' : gesture;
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

export function checkCaption(c: any) {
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
        ['click', 'click_at', 'drag_ref', 'wheel_ref', 'press_hold', 'pinch_ref'].includes(kind) &&
        Number.isFinite(meta?.click_x) &&
        Number.isFinite(meta?.click_y)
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
  // UI warnings: a short hold on the frame where the defect was seen, the defect marked; never a verdict.
  for (const u of (result.uiWarningEvents ?? []).slice(0, 5)) {
    const e = events.find((x) => x.id === u.event) as any;
    const f = e && preceding(e.atMs, e.targetId);
    if (!f) continue;
    chapters.push({ atMs: e.atMs + 0.02, segments: [hold(f, u.caption, 2.2, u.point)] });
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
