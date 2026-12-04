// scrollTo: swipe a list until what is wanted is on view (Appium's scrollToElement). Shared by every adapter: it only
// observes and swipes through the surface itself, so the run's video shows the scrolling.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Observation, Surface, UiNode } from '../surface.js';
import { wordsIn } from '../util/words.js';

/** Why the gestures look like this: the phone decides what a touch was (tap, drag that stops, fling, and how far a fling
 *  carries) from its events' timestamps. `input swipe`, Maestro and AXe stamp each event when they send it, so their
 *  results wander with the machine's load — every tuning of their speeds, sizes and swipe counts held one day and broke
 *  the next (claude/gesture-root-cause-2026-11-02.md). So scrollTo sends its gestures with timestamps set by us where the
 *  surface can (Surface.dragTo / Surface.fling: QaTouch on Android, XCTest on iOS) and measures instead of guessing; the
 *  plain swipes below are only the fallback where it cannot. */
/** Drags: the share of the screen one drag moves the list (a drag with set times stops where the finger stops, so this
 *  is how far the list goes) and its duration. */
export const DRAG_PCT = 60,
  DRAG_MS = 250;
/** The flick back toward the start: finger travel (percent of the screen, under Android's 128 dp pull-to-refresh distance
 *  on a phone and short enough that it cannot pull on iOS) and its duration per platform. With set times the reach is
 *  steady and grows with speed: Android 200 px moved a tablet's list 5–6 rows at 80 ms, 7–8 at 60, 12–13 at 45, never a
 *  tap (android-bench-1, 2026-11-01; phones the same); iOS through XCTest 80 ms moved a Flutter list 8–9 rows, 40 ms
 *  1–2 (ios-back-probe). About half a screen, so no row is passed over between two looks. */
export const FLICK_PCT = 10,
  FLING_MS_ANDROID = 60,
  FLING_MS_IOS = 80;
/** Fallback only (a surface with no dragTo / fling): the old clock-stamped swipes. */
export const SCROLL_MS = Number(process.env.QA_SCROLL_MS ?? 900),
  FLICK_MS = 140,
  FLICK_MS_ANDROID = 100;
/** A safety net, not a tuning: the search ends when the list stops moving at both ends; this only stops an endless
 *  feed (~3 s a swipe). */
export const MAX_SWIPES = 50;
/** Wait until two reads of the tree, 350 ms apart, agree (a list still gliding moves its rows), at most ~2 s. */
export async function settled(s: Surface, gapMs = 350): Promise<Observation> {
  const sig = (o: Observation) =>
    flat(o.tree)
      .map((n) => `${n.name ?? ''}@${Math.round(n.bounds.y)}`)
      .join('|');
  let last = '',
    o!: Observation;
  for (let i = 0; i < 6; i++) {
    await new Promise((res) => setTimeout(res, gapMs));
    o = await s.observe();
    const now = sig(o);
    if (now === last) return o;
    last = now;
  }
  return o;
}
const norm = (t: string) =>
  t.normalize('NFKC').replace(/[’‘]/g, "'").replace(/\s+/g, ' ').trim().toLowerCase();
const flat = (n: UiNode, out: UiNode[] = []) => {
  out.push(n);
  n.children?.forEach((c) => flat(c, out));
  return out;
};
/** `want` (normalised) inside `text` as whole words (util/words.ts). */
export const holdsWords = (text: string, want: string): boolean => wordsIn(norm(text), want);

type Box = UiNode['bounds'];
/** The line of a scroll gesture `pct` of the screen long in the finger's direction: through the middle of the list (or
 *  the screen), inside the list's scroll bar when it has one, clear of the status bar and the gesture area (12–92 %). */
export function line(
  dir: 'up' | 'down' | 'left' | 'right',
  pct: number,
  vp: { w: number; h: number },
  list?: Box,
  bar?: Box,
): { x0: number; y0: number; x1: number; y1: number } {
  const b = list ?? { x: 0, y: 0, w: vp.w, h: vp.h };
  if (dir === 'left' || dir === 'right') {
    const cy = b.y + b.h / 2,
      cx = b.x + b.w / 2,
      half = Math.min((vp.w * pct) / 200, b.w * 0.45);
    return dir === 'left'
      ? { x0: cx + half, y0: cy, x1: cx - half, y1: cy }
      : { x0: cx - half, y0: cy, x1: cx + half, y1: cy };
  }
  const top = Math.max(vp.h * 0.12, bar?.y ?? b.y),
    bottom = Math.min(vp.h * 0.92, bar ? bar.y + bar.h : b.y + b.h);
  const cy = (top + bottom) / 2,
    half = Math.min((vp.h * pct) / 200, (bottom - top) / 2),
    cx = b.x + b.w / 2;
  return dir === 'up'
    ? { x0: cx, y0: cy + half, x1: cx, y1: cy - half }
    : { x0: cx, y0: cy - half, x1: cx, y1: cy + half };
}
/** One drag of `pct` of the screen: with set times where the surface can (it stops where the finger stops), else the
 *  slow swipe. False when it was not sent. */
async function drag(
  s: Surface,
  dir: 'up' | 'down' | 'left' | 'right',
  pct: number,
  vp: { w: number; h: number },
  nodes: UiNode[],
  list?: Box,
  bar?: Box,
  ref?: string,
): Promise<'timed' | 'swipe' | false> {
  const sbar =
    bar ??
    (s.platform === 'ios' && (dir === 'up' || dir === 'down')
      ? nodes.find(
          (n) =>
            /^Vertical scroll bar/i.test(n.name ?? '') && /^\d+(\.\d+)?\s*%/.test(n.value ?? ''),
        )?.bounds
      : undefined);
  const l = line(dir, pct, vp, list, sbar);
  if (s.dragTo && (await s.dragTo(l.x0, l.y0, l.x1, l.y1, DRAG_MS))) return 'timed';
  // (the fallback swipe is centred on the list or the screen: its travel is cut to the same line's length)
  const travel = Math.max(
    4,
    Math.round(
      (Math.hypot(l.x1 - l.x0, l.y1 - l.y0) / (dir === 'up' || dir === 'down' ? vp.h : vp.w)) * 100,
    ),
  );
  return (
    await s.act({
      kind: 'swipe',
      direction: dir,
      ms: SCROLL_MS,
      distance: travel,
      ...(ref ? { ref } : {}),
    })
  ).applied
    ? 'swipe'
    : false;
}
/** After a drag with set times (it stops where the finger stops: ios-drag-probe 6.0 rows a drag, android-bench-1 the
 *  same for QaTouch) the list is at rest when the call returns — except at its end, where iOS bounces it back for a few
 *  hundred ms (UIScrollView.bounces: "bounces past the edge of content and back again"; Flutter's default on iOS is
 *  BouncingScrollPhysics, which lets the offset past the bounds and springs it back) (one read at 120 ms caught the bounce mid-flight, no two reads ever agreed, and "Onboarding" was never
 *  found in 50 drags: g1103 Flutter dialogs-share). So two reads that agree, 120 ms and then 250 ms after the drag
 *  (settled()'s 350 + 350), and settled() itself when they differ or show the rows where they were. opt1 (lists, iPhone
 *  18): a scrollTo of 12 drags took 28 s, 1.5 s of it settling per drag. The clock-stamped fallback swipe glides and keeps
 *  settled(). */
async function restAfterTimedDrag(s: Surface, lastSig: string): Promise<Observation> {
  const sigOf = (o: Observation) =>
    flat(o.tree)
      .filter((n) => n.bounds.w > 0 && n.bounds.h > 0)
      .map((n) => `${n.name ?? ''}@${Math.round(n.bounds.y)}`)
      .join('|');
  await new Promise((res) => setTimeout(res, 120));
  const a = await s.observe(),
    sa = sigOf(a);
  await new Promise((res) => setTimeout(res, 250));
  const b = await s.observe(),
    sb = sigOf(b);
  return sa === sb && sb !== lastSig ? b : settled(s);
}

/** A match found near the top or the bottom edge after scrolling is brought towards the middle with one short slow drag:
 *  left at an edge it can sit half under a header or a toolbar, and a tap there lands on the row beside it (qs1101,
 *  iPhone 18: Item 75 left under the list header, the tap opened Item 76). Towards the start only when the list is not at
 *  its start (iOS scroll bar over 5 %), so the drag can never pull to refresh; Android only towards the end. */
async function centred(
  s: Surface,
  hit: UiNode,
  text: string,
  swipes: number,
  android: boolean,
  nodes: UiNode[],
  vp: Observation['viewport'],
): Promise<string> {
  const say = (n: UiNode, vp: { h: number }, extra = '') =>
    `"${text}" is on the screen (${n.role} "${(n.name ?? n.value ?? '').slice(0, 60)}" at ${Math.round(((n.bounds.y + n.bounds.h / 2) / vp.h) * 100)}% down${extra}) after ${swipes} swipe(s)`;
  const cy = hit.bounds.y + hit.bounds.h / 2,
    high = cy < vp.h * 0.3,
    low = cy > vp.h * 0.8;
  const bar = nodes.find(
    (n) => /^Vertical scroll bar/i.test(n.name ?? '') && /^\d+(\.\d+)?\s*%/.test(n.value ?? ''),
  );
  const canUp = high && !android && !!bar && parseFloat(bar.value ?? '0') > 5;
  if (swipes === 0 || !(low || canUp)) return say(hit, vp);
  const travel = Math.min(40, Math.max(10, Math.round((Math.abs(vp.h / 2 - cy) / vp.h) * 100)));
  if (!(await drag(s, low ? 'up' : 'down', travel, vp, nodes))) return say(hit, vp);
  await settled(s);
  const o = await s.observe(),
    want = norm(text);
  const again = flat(o.tree)
    .filter((n) => n.bounds.w > 0 && n.bounds.h > 0)
    .find((n) =>
      [n.name, n.value].some((v) => v && (norm(String(v)) === want || holdsWords(String(v), want))),
    );
  return again ? say(again, o.viewport, ', moved towards the middle') : say(hit, vp);
}

/** Scroll (direction = through the content: down = further down the list; default down, then back up) until an element named / showing `text` is fully on the
 *  screen — the tree first, else text recognition (web content, canvases). At most `max` swipes; a swipe that changes
 *  nothing is the end of the list. Returns where it is. */
export async function scrollTo(
  s: Surface,
  a: { text: string; direction?: 'up' | 'down' | 'left' | 'right'; ref?: string; max?: number },
  opts: { settleMs?: number } = {},
): Promise<string> {
  const android = s.platform === 'android',
    want = norm(a.text),
    max = Math.min(MAX_SWIPES, a.max ?? MAX_SWIPES);
  let last = '';
  let still = 0;
  // a.direction is the way through the content ("down" = further down the list), as people and models say it; the finger
  // moves the other way. Whichever way is asked, the other way is tried after reaching the end (the list may have been
  // left scrolled past it). Default: down, then back up.
  const finger = { down: 'up', up: 'down', right: 'left', left: 'right' } as const;
  let dir: 'up' | 'down' | 'left' | 'right' = finger[a.direction ?? 'down'],
    turned = false;
  let hadList = false;
  let topTapped = false;
  let ref = a.ref;
  let seen: Observation | undefined; // (the read that showed the list at rest after the last swipe)
  for (let i = 0; i <= max; i++) {
    const o = seen ?? (await s.observe()),
      vp = o.viewport,
      nodes = flat(o.tree).filter((n) => n.bounds.w > 0 && n.bounds.h > 0);
    seen = undefined;
    // Android: the list left the screen: a swipe landed as a tap and opened a row (fix-1029i compose-android-lists: a flick at the
    // top opened Item 24, and the details page "did not move" until the search gave up as "the end of the list").
    const listUp = nodes.some((n) => n.scrollable && n.bounds.h >= vp.h * 0.4);
    if (i === 0) hadList = listUp;
    // (only with something else named on the screen: an Expo tree read mid-fling can come back with the status bar
    // alone for a second or two — that is not another screen)
    else if (
      android &&
      hadList &&
      !listUp &&
      nodes.some((n) => n.name && n.bounds.y >= vp.h * 0.04)
    )
      throw new Error(
        `scrollTo: after a swipe the list is no longer on the screen (now: ${nodes
          .filter((n) => n.name && n.bounds.y >= vp.h * 0.04)
          .slice(0, 4)
          .map((n) => `"${(n.name ?? '').slice(0, 40)}"`)
          .join(', ')}) — the swipe may have opened something: go back, then scrollTo again`,
      );
    const inView = (b: UiNode['bounds']) =>
      b.y >= 0 &&
      b.x >= 0 &&
      b.y + b.h <= vp.h * 0.92 &&
      b.x + b.w <= vp.w + 1 &&
      b.y >= vp.h * 0.06;
    const hit =
      nodes.find(
        (n) => [n.name, n.value].some((v) => v && norm(String(v)) === want) && inView(n.bounds),
      ) ??
      nodes.find(
        (n) => [n.name, n.value].some((v) => v && holdsWords(String(v), want)) && inView(n.bounds),
      );
    if (hit) return await centred(s, hit, a.text, i, android, nodes, vp);
    // Not in the tree: the words on the screenshot (macOS text recognition, on the runner).
    if (process.platform === 'darwin') {
      const dir = mkdtempSync(path.join(tmpdir(), 'qa-scroll-')),
        f = path.join(dir, 's.png');
      try {
        writeFileSync(f, (await s.screenshot()).bytes);
        const { ocr, findText } = await import('./ocr.js');
        const r = findText(await ocr(f), a.text);
        if (!('error' in r) && r.box.y > 0.06 && r.box.y + r.box.h < 0.92)
          return `"${a.text}" is on the screen ("${r.matched}" at ${Math.round((r.box.y + r.box.h / 2) * 100)}% down, read off the screen) after ${i} swipe(s)`;
      } catch {
        /* no text recognition here */
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
    const sig = nodes.map((n) => `${n.name ?? ''}@${Math.round(n.bounds.y)}`).join('|');
    // A list that no longer moves leaves its last rows where they are, low on the screen: a match wholly on the screen
    // there counts (native QA Lab's "Video: ended · 5 s" at 93–96 % down, under the 92 % line, at the end of the list:
    // "did not come into view" while it was on view, gate-1028b compose/views share-video; probe android-video-scroll).
    if (sig === last) {
      const low = (b: UiNode['bounds']) =>
        b.y >= vp.h * 0.06 && b.y + b.h <= vp.h && b.x >= 0 && b.x + b.w <= vp.w + 1;
      const end = nodes.find(
        (n) => [n.name, n.value].some((v) => v && holdsWords(String(v), want)) && low(n.bounds),
      );
      if (end)
        return `"${a.text}" is on the screen (${end.role} "${(end.name ?? end.value ?? '').slice(0, 60)}" at ${Math.round(((end.bounds.y + end.bounds.h / 2) / vp.h) * 100)}% down, at the end of the list) after ${i} swipe(s)`;
    }
    // (the list to swipe must be a list: a scroll bar or a small element as ref swipes a few points — dropped)
    if (ref) {
      const rn = nodes.find((n) => n.ref === ref);
      if (!rn || rn.role === 'slider' || rn.bounds.w < vp.w * 0.3 || rn.bounds.h < vp.h * 0.2)
        ref = undefined;
    }
    if (sig === last) {
      if (++still >= 2) {
        if (turned) break;
        turned = true;
        dir = ({ up: 'down', down: 'up', left: 'right', right: 'left' } as const)[dir];
        still = 0;
      }
    } else still = 0;
    last = sig;
    if (i === max) break;
    // Back toward the start of the content (the finger moves down or right): a drag that reaches the top before the finger
    // lifts turns into a pull and fires pull-to-refresh (bench qalab-1026: "Refreshed: 2"), so the way back is a short
    // flick whose momentum carries the list — unless the distance to the start is known. iOS: the list's scroll bar
    // ("Vertical scroll bar, 10 pages" = "77%") gives the points above the view (percent × (pages − 1) × the bar's height,
    // ~7 % over on QA Lab), so the way back is a drag cut to end at the start (90 % of it + 20 pt), never a pull.
    const bar =
      !android && (dir === 'down' || dir === 'up')
        ? nodes.find(
            (n) =>
              /^Vertical scroll bar/i.test(n.name ?? '') && /^\d+(\.\d+)?\s*%/.test(n.value ?? ''),
          )
        : undefined;
    const pages = bar
      ? parseFloat(/(\d+(?:\.\d+)?)\s*pages?\b/i.exec(bar.name ?? '')?.[1] ?? 'NaN')
      : NaN;
    const abovePt =
      bar && pages > 1 ? (parseFloat(bar.value ?? '0') / 100) * (pages - 1) * bar.bounds.h : NaN;
    const farFromStart =
      !!bar && (Number.isFinite(abovePt) ? abovePt > 20 : parseFloat(bar.value ?? '0') > 20);
    const toStart = (dir === 'down' || dir === 'right') && !farFromStart;
    const list = ref ? nodes.find((n) => n.ref === ref) : undefined;
    if (toStart) {
      // iOS with no scroll bar to measure by (Flutter): a tap on the status bar scrolls the screen's list to its top
      // (UIKit scrollsToTop, which Flutter, React Native and SwiftUI follow): Item 60 → Item 1 in 2.9 s, no pull to
      // refresh (ios-back-probe). Then the search goes forward from the top. Once per scrollTo; where it moved nothing,
      // the flick.
      if (!android && dir === 'down' && !bar && !topTapped && s.tapStatusBar) {
        topTapped = true;
        if (await s.tapStatusBar()) {
          const after = await settled(s, opts.settleMs),
            moved =
              flat(after.tree)
                .filter((n) => n.bounds.w > 0 && n.bounds.h > 0)
                .map((n) => `${n.name ?? ''}@${Math.round(n.bounds.y)}`)
                .join('|') !== sig;
          seen = after;
          if (moved) {
            dir = 'up';
            turned = true;
            still = 0;
            last = '';
          }
          continue;
        }
      }
      const l = line(dir, FLICK_PCT, vp, list?.bounds);
      if (
        s.fling &&
        (await s.fling(l.x0, l.y0, l.x1, l.y1, android ? FLING_MS_ANDROID : FLING_MS_IOS))
      ) {
        seen = await settled(s, opts.settleMs);
        continue;
      }
      const r = await s.act({
        kind: 'swipe',
        direction: dir,
        ms: android ? FLICK_MS_ANDROID : FLICK_MS,
        distance: FLICK_PCT,
        ...(ref ? { ref } : {}),
      });
      if (!r.applied) throw new Error(`scrollTo: swipe failed: ${r.error ?? ''}`);
      seen = await settled(s, opts.settleMs);
      continue;
    }
    // A drag. iOS: inside the list, as its scroll bar spans it (an 80 % drag back from the screen's middle started at 12 %,
    // between the navigation bar and a list under a fixed header, and moved nothing — ios-scroll-timing, iOS 18), and
    // toward the start no further than the start.
    let pct = DRAG_PCT;
    if (dir === 'down' && Number.isFinite(abovePt))
      pct = Math.max(4, Math.min(pct, Math.floor(((abovePt * 0.9 + 20) * 100) / vp.h)));
    const how = await drag(s, dir, pct, vp, nodes, list?.bounds, bar?.bounds, ref);
    if (!how) throw new Error('scrollTo: swipe failed');
    seen =
      how === 'timed' && opts.settleMs === undefined
        ? await restAfterTimedDrag(s, sig)
        : await settled(s, opts.settleMs);
  }
  throw new Error(
    `scrollTo: "${a.text}" did not come into view (${still >= 2 ? 'reached the end of the list' : `${max} swipes`}, scrolling ${a.direction ?? 'down'}, then back)`,
  );
}
