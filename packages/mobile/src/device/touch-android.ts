// Android touch gestures beyond `adb shell input` (one finger, one process per command): real multi-pointer
// MotionEvents injected by a tiny dex run as the shell user through app_process (android-touch/QaTouch.java;
// no root, works on Google Play emulator images). Used for pinch (two fingers), a reliable double tap (two taps
// < 300 ms apart) and long-press-then-drag. Coordinates are display pixels in the current orientation.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import * as android from './android.js';
import { QA_TOUCH_DEX, QA_TOUCH_DEX_SHA } from './qa-touch-dex.js';

const REMOTE = `/data/local/tmp/qa-touch-${QA_TOUCH_DEX_SHA}.dex`;
const pushed = new Set<string>();
type Finger = { x: number; y: number };
export type Frame = { fingers: Array<Finger | null>; waitMs?: number };

/** The dex on the device (pushed once per device and dex version). */
async function ensureDex(serial: string) {
  if (pushed.has(serial)) return;
  const has = await android.adb(serial, ['shell', `[ -f ${REMOTE} ] && echo yes`], 15_000);
  if (!/yes/.test(has.stdout)) {
    const dir = mkdtempSync(path.join(tmpdir(), 'qa-touch-')),
      local = path.join(dir, 'qa-touch.dex');
    try {
      writeFileSync(local, Buffer.from(QA_TOUCH_DEX, 'base64'));
      const r = await android.adb(serial, ['push', local, REMOTE], 30_000);
      if (r.code !== 0)
        throw new Error(`push touch helper: ${(r.stderr || r.stdout).trim().slice(0, 200)}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  pushed.add(serial);
}
/** QaTouch's arguments: one "<waitMs>:<finger0>:<finger1>…" per frame, a finger "x,y" or "-" (lifted). */
export function frameArgs(frames: Frame[]): string[] {
  return frames.map((f) =>
    [
      String(Math.max(0, Math.round(f.waitMs ?? 0))),
      ...f.fingers.map((p) => (p ? `${Math.round(p.x)},${Math.round(p.y)}` : '-')),
    ].join(':'),
  );
}
export async function play(serial: string, frames: Frame[]) {
  await ensureDex(serial);
  const r = await android.adb(
    serial,
    ['shell', `CLASSPATH=${REMOTE}`, 'app_process', '/', 'QaTouch', ...frameArgs(frames)],
    60_000,
  );
  if (r.code !== 0 || /Exception|Error/.test(r.stdout + r.stderr))
    throw new Error(
      `touch helper: ${(r.stderr || r.stdout).trim().split('\n').slice(0, 3).join(' ').slice(0, 300)}`,
    );
}
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;

/** Finger paths (positions per step) → frames: the first finger lands, the second, both move step by step, they lift. */
export function framesFromPaths(paths: Array<Array<Finger>>, stepMs = 25): Frame[] {
  const n = Math.max(...paths.map((p) => p.length)),
    at = (i: number) => paths.map((p) => p[Math.min(i, p.length - 1)]!);
  const frames: Frame[] = [
    { fingers: [at(0)[0]!, ...paths.slice(1).map(() => null)], waitMs: 20 },
    { fingers: at(0), waitMs: 60 },
  ];
  for (let i = 1; i < n; i++) frames.push({ fingers: at(i), waitMs: stepMs });
  frames.push(
    { fingers: at(n - 1), waitMs: 150 },
    { fingers: [at(n - 1)[0]!, ...paths.slice(1).map(() => null)], waitMs: 20 },
    { fingers: paths.map(() => null) },
  );
  return frames;
}
export const twoFinger = (serial: string, paths: Array<Array<Finger>>) =>
  play(serial, framesFromPaths(paths));
export const doubleTapFrames = (p: Finger): Frame[] => [
  { fingers: [p], waitMs: 50 },
  { fingers: [null], waitMs: 90 },
  { fingers: [p], waitMs: 50 },
  { fingers: [null] },
];
export const doubleTap = (serial: string, p: Finger) => play(serial, doubleTapFrames(p));
/** Press, optionally hold still (long-press: reorder handles, drag-and-drop), move in steps, rest, release. */
export function dragFrames(a: Finger, b: Finger, hold: boolean, steps = 24): Frame[] {
  const frames: Frame[] = [{ fingers: [a], waitMs: hold ? 1000 : 40 }];
  for (let i = 1; i <= steps; i++)
    frames.push({
      fingers: [{ x: lerp(a.x, b.x, i / steps), y: lerp(a.y, b.y, i / steps) }],
      waitMs: hold ? 40 : 20,
    });
  frames.push({ fingers: [b], waitMs: hold ? 400 : 60 }, { fingers: [null] });
  return frames;
}
export const drag = (serial: string, a: Finger, b: Finger, hold: boolean) =>
  play(serial, dragFrames(a, b, hold));
/** One finger through several points (a freehand stroke), optionally holding still first; ~12 px per step. */
export function strokeFrames(points: Finger[], hold: boolean): Frame[] {
  const frames: Frame[] = [{ fingers: [points[0]!], waitMs: hold ? 1000 : 40 }];
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1]!,
      b = points[i]!,
      n = Math.max(2, Math.min(30, Math.round(Math.hypot(b.x - a.x, b.y - a.y) / 12)));
    for (let k = 1; k <= n; k++)
      frames.push({
        fingers: [{ x: lerp(a.x, b.x, k / n), y: lerp(a.y, b.y, k / n) }],
        waitMs: 12,
      });
  }
  frames.push(
    { fingers: [points[points.length - 1]!], waitMs: hold ? 300 : 40 },
    { fingers: [null] },
  );
  return frames;
}
export const stroke = (serial: string, points: Finger[], hold: boolean) =>
  play(serial, strokeFrames(points, hold));
/** A flick: one finger in a straight line from a to b in `ms`, `steps` moves. The events carry evenly spaced times set
 *  by us (each sent when its time comes, so the moves reach the app over its frames), so the velocity Android computes from them (VelocityTracker works
 *  on the events' own times) and with it the fling's reach are the same on an idle device and a busy one. `input swipe`
 *  stamps its events with the clock as it sends them, so a busy emulator's jitter gave the same 240 px / 90 ms flick a
 *  reach of 0 to 6 rows; this one moved 6 rows every time, idle and under load (android-bench-1, 2026-11-01).
 *  holdMs > 0: the finger then stays still that long before the lift (one more event, holdMs later): no velocity at the
 *  lift, so the list stops where the finger stopped — 40 % drags moved a list the same rows at 200 ms and 900 ms, idle
 *  and loaded, where `input swipe` 900 ms wandered (drag6 probe, 2026-11-02). */
export async function fling(
  serial: string,
  a: Finger,
  b: Finger,
  ms: number,
  steps = 8,
  holdMs = 0,
) {
  await ensureDex(serial);
  const r = await android.adb(
    serial,
    [
      'shell',
      `CLASSPATH=${REMOTE}`,
      'app_process',
      '/',
      'QaTouch',
      '--fling',
      ...[a.x, a.y, b.x, b.y].map((v) => String(Math.round(v))),
      String(Math.round(ms)),
      String(steps),
      ...(holdMs > 0 ? [String(Math.round(holdMs))] : []),
    ],
    30_000,
  );
  if (r.code !== 0 || /Exception|Error/.test(r.stdout + r.stderr))
    throw new Error(
      `fling: ${(r.stderr || r.stdout).trim().split('\n').slice(0, 3).join(' ').slice(0, 300)}`,
    );
}
/** Put text on the device clipboard (through the helper: the shell has no clipboard command). */
export async function setClipboard(serial: string, text: string) {
  await ensureDex(serial);
  const r = await android.adb(
    serial,
    [
      'shell',
      `CLASSPATH=${REMOTE}`,
      'app_process',
      '/',
      'QaTouch',
      '--clip',
      `'${text.replace(/'/g, `'\\''`)}'`,
    ],
    30_000,
  );
  if (r.code !== 0 || !/clip set/.test(r.stdout))
    throw new Error(
      `clipboard: ${(r.stderr || r.stdout).trim().split('\n').slice(0, 2).join(' ').slice(0, 200)}`,
    );
}
/** The clipboard's text, read as the shell (the clipboard service lets com.android.shell read in the background —
 *  measured on Android 15, 2026-10-28); null when it is empty. */
export async function getClipboard(serial: string): Promise<string | null> {
  await ensureDex(serial);
  const r = await android.adb(
    serial,
    ['shell', `CLASSPATH=${REMOTE}`, 'app_process', '/', 'QaTouch', '--clip-get'],
    30_000,
  );
  const m = /^clip64 (\S*)$/m.exec(r.stdout);
  if (m) return Buffer.from(m[1]!, 'base64').toString('utf8');
  if (/^clip none$/m.test(r.stdout)) return null;
  throw new Error(
    `clipboard read: ${(r.stderr || r.stdout).trim().split('\n').slice(0, 2).join(' ').slice(0, 200)}`,
  );
}
/** n quick taps with each of the given fingers down together (a two-finger tap: two points, taps 1). */
export function tapFrames(points: Finger[], taps = 1): Frame[] {
  // (fingers land and lift one after the other, a few ms apart: the helper sends pointer-down / pointer-up for each)
  const none = points.map(() => null),
    first = [points[0]!, ...points.slice(1).map(() => null)],
    out: Frame[] = [];
  for (let i = 0; i < Math.max(1, taps); i++) {
    if (points.length > 1) out.push({ fingers: first, waitMs: 10 });
    out.push({ fingers: points, waitMs: 60 });
    if (points.length > 1) out.push({ fingers: first, waitMs: 10 });
    out.push({ fingers: none, waitMs: 80 });
  }
  return out;
}
