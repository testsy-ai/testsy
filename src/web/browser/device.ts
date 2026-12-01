/** Emulating a device on the page: viewport, touch, user agent. */
import { z } from 'zod';
import type { Page } from 'playwright';
export { deviceSchema, type DeviceRequest, type Device, resolveDevice } from '../../data/device.js';

type P = { x: number; y: number };
const lerp = (a: P, b: P, k: number) => ({ x: a.x + (b.x - a.x) * k, y: a.y + (b.y - a.y) * k });
/** Expand a polyline into evenly spaced move points (steps per segment proportional to its length). */
export function pathPoints(points: P[], totalSteps: number): P[] {
  const segs = points
    .slice(1)
    .map((p, i) => ({ a: points[i], b: p, len: Math.hypot(p.x - points[i].x, p.y - points[i].y) }));
  const total = segs.reduce((s, x) => s + x.len, 0) || 1;
  const out: P[] = [];
  for (const s of segs) {
    const n = Math.max(2, Math.round((totalSteps * s.len) / total));
    for (let k = 1; k <= n; k++) out.push(lerp(s.a, s.b, k / n));
  }
  return out;
}
async function touch_(
  page: Page,
  fn: (send: (type: string, pts: P[]) => Promise<void>) => Promise<void>,
) {
  const cdp = await page.context().newCDPSession(page);
  try {
    await fn(async (type, pts) => {
      await cdp.send('Input.dispatchTouchEvent', {
        type: type as any,
        touchPoints: pts.map((p, i) => ({
          x: Math.round(p.x),
          y: Math.round(p.y),
          id: i,
          radiusX: 8,
          radiusY: 8,
          force: 1,
        })),
      });
    });
  } finally {
    await cdp.detach().catch(() => {});
  }
}
/** One finger: press at the first point, move through the rest, lift. A swipe, a touch drag or a finger stroke. */
export async function touchPath(
  page: Page,
  points: P[],
  steps = 16,
  stepMs = 16,
  onStep?: (p: P) => Promise<void>,
) {
  await touch_(page, async (send) => {
    await send('touchStart', [points[0]]);
    for (const p of pathPoints(points, steps)) {
      await send('touchMove', [p]);
      if (onStep) await onStep(p);
      await page.waitForTimeout(stepMs);
    }
    await send('touchEnd', []);
  });
}
/** Two fingers 40 px either side of (x,y), moved apart (scale>1) or together (scale<1). */
export async function touchPinch(
  page: Page,
  x: number,
  y: number,
  scale: number,
  steps = 12,
  stepMs = 16,
) {
  const d0 = 40,
    d1 = Math.max(8, Math.min(300, 40 * scale));
  await touch_(page, async (send) => {
    await send('touchStart', [
      { x: x - d0, y },
      { x: x + d0, y },
    ]);
    for (let k = 1; k <= steps; k++) {
      const d = d0 + ((d1 - d0) * k) / steps;
      await send('touchMove', [
        { x: x - d, y },
        { x: x + d, y },
      ]);
      await page.waitForTimeout(stepMs);
    }
    await send('touchEnd', []);
  });
}
/** Long press (touch): the touch equivalent of a right-click / context menu. */
/** Long press (touch): finger down, held, then the context-menu event Chrome on Android raises after a long press
 * (sent as a trusted right-button press at the same point, since headless Chromium has no long-press recogniser), then
 * the finger lifts. Pages that time touches themselves see the real hold. */
export async function touchHold(page: Page, x: number, y: number, ms = 700) {
  await touch_(page, async (send) => {
    await send('touchStart', [{ x, y }]);
    await page.waitForTimeout(ms);
    const cdp = await page.context().newCDPSession(page);
    try {
      for (const type of ['mousePressed', 'mouseReleased'])
        await cdp.send('Input.dispatchMouseEvent', {
          type: type as any,
          x: Math.round(x),
          y: Math.round(y),
          button: 'right',
          buttons: type === 'mousePressed' ? 2 : 0,
          clickCount: 1,
          pointerType: 'touch',
        } as any);
    } finally {
      await cdp.detach().catch(() => {});
    }
    await send('touchEnd', []);
  });
}

/** How a person drags: press, hold still for a moment, move along the path at hand speed, linger over the drop point,
 * release. The hold satisfies press-delay sensors (SortableJS delay, dnd-kit delay, touch long-press reorder); the
 * paced path satisfies libraries that track pointer velocity or need several moves to start (react-beautiful-dnd);
 * the linger with a 1 px wobble keeps dragover/hover-intent firing so drop zones accept the drop. With `edge`, the
 * drop target is outside the visible part of its scrolling area: the pointer rests at that area's edge (the library
 * auto-scrolls) until the target is visible, then moves onto it. `adjust` is asked once the pointer is over the end
 * point and may return a corrected end point (a slider read back while still held); it is asked at most 5 times. */
export type DragTempo = {
  holdMs?: number;
  dwellMs?: number;
  steps?: number;
  stepMs?: number;
  onStep?: (p: P) => Promise<void>;
  edge?: {
    at: P;
    target: () => Promise<P | null>;
    follow?: () => Promise<P | null>;
    timeoutMs?: number;
  };
  adjust?: (at: P) => Promise<P | null>;
};
export async function humanDrag(
  page: Page,
  points: P[],
  touch: boolean,
  t: DragTempo = {},
): Promise<{ released: P; autoScrollMs?: number; corrections?: number }> {
  const hold = t.holdMs ?? 350,
    dwell = t.dwellMs ?? 500,
    steps = t.steps ?? 32,
    stepMs = t.stepMs ?? 16;
  const tp = (p: P) => ({
    x: Math.round(p.x),
    y: Math.round(p.y),
    id: 0,
    radiusX: 8,
    radiusY: 8,
    force: 1,
  });
  const cdp = touch ? await page.context().newCDPSession(page) : null;
  let isDown = false;
  const down = async (p: P) => {
    if (cdp)
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [tp(p)] });
    else {
      await page.mouse.move(p.x, p.y);
      await page.mouse.down();
    }
    isDown = true;
  };
  const move = async (p: P) => {
    if (cdp)
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [tp(p)] });
    else await page.mouse.move(p.x, p.y);
  };
  const up = async () => {
    if (!isDown) return;
    isDown = false;
    if (cdp) await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    else await page.mouse.up();
  };
  const walk = async (pts: P[], n: number) => {
    for (const q of pathPoints(pts, n)) {
      await move(q);
      if (t.onStep) await t.onStep(q);
      await page.waitForTimeout(stepMs);
    }
  };
  const linger = async (p: P, ms: number) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      await move({ x: p.x + 1, y: p.y });
      await page.waitForTimeout(40);
      await move(p);
      await page.waitForTimeout(40);
    }
  };
  try {
    await down(points[0]);
    if (hold > 0) await page.waitForTimeout(hold);
    let path = points,
      autoScrollMs: number | undefined;
    if (t.edge) {
      await walk([points[0], t.edge.at], Math.max(8, Math.round(steps / 2)));
      const t0 = Date.now();
      let target: P | null = null;
      while (Date.now() - t0 < (t.edge.timeoutMs ?? 12000)) {
        target = await t.edge.target();
        if (target) break;
        await linger(t.edge.at, 120);
      }
      autoScrollMs = Date.now() - t0;
      if (!target)
        throw Error(
          'The drop target did not scroll into view while the drag rested at the edge for ' +
            Math.round(autoScrollMs / 1000) +
            ' s',
        );
      path = [t.edge.at, target];
    }
    await walk(path, steps);
    let end = path[path.length - 1],
      corrections = 0;
    // The list may still be settling from the auto-scroll: follow the target until it holds still under the pointer.
    if (t.edge?.follow)
      for (let k = 0; k < 5; k++) {
        await page.waitForTimeout(100);
        const now = await t.edge.follow();
        if (!now || Math.hypot(now.x - end.x, now.y - end.y) < 3) break;
        await walk([end, now], 6);
        end = now;
      }
    if (t.adjust)
      for (; corrections < 5; corrections++) {
        await page.waitForTimeout(80);
        const next = await t.adjust(end);
        if (!next) break;
        await walk([end, next], 8);
        end = next;
      }
    await linger(end, dwell);
    await up();
    return {
      released: end,
      ...(autoScrollMs !== undefined ? { autoScrollMs } : {}),
      ...(corrections ? { corrections } : {}),
    };
  } catch (e) {
    await up().catch(() => {});
    throw e;
  } finally {
    await cdp?.detach().catch(() => {});
  }
}
/** Press and hold without moving (a hold-to-confirm button, a long-press that is not a context menu), then release. */
export async function pressHold(page: Page, x: number, y: number, ms: number, touch: boolean) {
  if (touch) {
    await touch_(page, async (send) => {
      await send('touchStart', [{ x, y }]);
      await page.waitForTimeout(ms);
      await send('touchEnd', []);
    });
    return;
  }
  await page.mouse.move(x, y);
  await page.mouse.down();
  try {
    await page.waitForTimeout(ms);
  } finally {
    await page.mouse.up();
  }
}
/** After a drop, many libraries animate the item into place and only then commit the result (react-beautiful-dnd /
 * @hello-pangea calls onDragEnd after its drop animation). Wait until no animation or transition is running for
 * 200 ms (at most maxMs), so the next look sees the committed result rather than the item in flight. */
export async function settleMotion(page: Page, maxMs = 1500) {
  const t0 = Date.now();
  let quietSince = Date.now();
  while (Date.now() - t0 < maxMs) {
    const busy = (await page
      .evaluate(
        "document.getAnimations?document.getAnimations().filter(function(a){return a.playState==='running'&&!(a.effect&&a.effect.getTiming&&a.effect.getTiming().iterations===Infinity)}).length:0",
      )
      .catch(() => 0)) as number;
    if (busy) quietSince = Date.now();
    else if (Date.now() - quietSince >= 200) return Date.now() - t0;
    await page.waitForTimeout(50);
  }
  return Date.now() - t0;
}
/** After a finger flick the page keeps scrolling (momentum) and snap points settle: wait until the window and every
 * scrolling area under the start point stop moving for 200 ms (at most maxMs). */
export async function settleScroll(page: Page, at: P, maxMs = 2500) {
  const read = () =>
    page
      .evaluate(
        `(()=>{const o=[scrollX,scrollY];let e=document.elementFromPoint(${Math.round(at.x)},${Math.round(at.y)});while(e){if(e.scrollHeight>e.clientHeight+1||e.scrollWidth>e.clientWidth+1)o.push(e.scrollLeft,e.scrollTop);e=e.parentElement;}if(window.visualViewport)o.push(visualViewport.offsetLeft,visualViewport.offsetTop,visualViewport.scale);return o.join(',');})()`,
      )
      .catch(() => '') as Promise<string>;
  const t0 = Date.now();
  let last = await read(),
    since = Date.now();
  while (Date.now() - t0 < maxMs) {
    await page.waitForTimeout(60);
    const now = await read();
    if (now !== last) {
      last = now;
      since = Date.now();
    } else if (Date.now() - since >= 200) break;
  }
  return Date.now() - t0;
}
/** Several fingers at once around (x,y): rotate (degrees, clockwise), pan (all fingers move by dx,dy), pinch (radius
 * scaled) or tap (all down, 80 ms, all up). Fingers start `radius` px from the centre, evenly spaced. */
export async function multiTouch(
  page: Page,
  x: number,
  y: number,
  o: {
    gesture: 'rotate' | 'pan' | 'pinch' | 'tap';
    fingers?: number;
    degrees?: number;
    dx?: number;
    dy?: number;
    scale?: number;
    radius?: number;
    steps?: number;
    stepMs?: number;
  },
) {
  const n = Math.max(2, Math.min(5, o.fingers ?? 2)),
    r = o.radius ?? 50,
    steps = o.steps ?? 16,
    stepMs = o.stepMs ?? 16;
  const at = (k: number, f: number) => {
    const ang =
        (2 * Math.PI * f) / n +
        (o.gesture === 'rotate' ? (((o.degrees ?? 0) * Math.PI) / 180) * k : 0),
      rad = o.gesture === 'pinch' ? r * (1 + ((o.scale ?? 1) - 1) * k) : r;
    return {
      x: x + rad * Math.cos(ang) + (o.gesture === 'pan' ? (o.dx ?? 0) * k : 0),
      y: y + rad * Math.sin(ang) + (o.gesture === 'pan' ? (o.dy ?? 0) * k : 0),
    };
  };
  const pts = (k: number) => Array.from({ length: n }, (_, f) => at(k, f));
  await touch_(page, async (send) => {
    await send('touchStart', pts(0));
    if (o.gesture === 'tap') {
      await page.waitForTimeout(80);
    } else
      for (let s = 1; s <= steps; s++) {
        await send('touchMove', pts(s / steps));
        await page.waitForTimeout(stepMs);
      }
    await send('touchEnd', []);
  });
}
