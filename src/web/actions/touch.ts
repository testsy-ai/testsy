/** Touch gestures: swipe, pinch, rotate, several fingers. */
import { centreOf } from '../pointer.js';
import {
  humanDrag,
  touchPath,
  settleMotion,
  settleScroll,
  multiTouch,
  touchPinch,
} from '../browser/device.js';
import { showAt, showDrag } from '../browser/present.js';
import { type ActionHandlers } from './types.js';

export const touchActions = {
  swipe: async (run, action, el) => {
    const vp = run.page!.viewportSize()!,
      dir = action.direction,
      horiz = dir === 'left' || dir === 'right',
      sign = dir === 'right' || dir === 'down' ? 1 : -1;
    let box: { x: number; y: number; width: number; height: number };
    if (el) {
      await centreOf(run, el);
      const b = (await el.boundingBox())!;
      box = {
        x: Math.max(0, b.x),
        y: Math.max(0, b.y),
        width: Math.min(vp.width, b.x + b.width) - Math.max(0, b.x),
        height: Math.min(vp.height, b.y + b.height) - Math.max(0, b.y),
      };
    } else box = { x: 0, y: 0, width: vp.width, height: vp.height };
    const span = horiz ? box.width : box.height,
      dist = action.distance ?? Math.round(span * 0.6);
    // Start on the side the finger moves away from (a thumb swiping left starts near the right), or at the screen edge.
    let from = action.edge
      ? {
          x: horiz ? (sign > 0 ? 2 : vp.width - 3) : box.x + box.width / 2,
          y: horiz ? box.y + box.height / 2 : sign > 0 ? 2 : vp.height - 3,
        }
      : {
          x: horiz ? box.x + box.width * (sign > 0 ? 0.2 : 0.8) : box.x + box.width / 2,
          y: horiz ? box.y + box.height / 2 : box.y + box.height * (sign > 0 ? 0.2 : 0.8),
        };
    // A finger on a short row of a list that must travel further than the screen allows starts lower in the list
    // itself (the scroll container along the swipe axis), as a thumb would, so the whole stroke lands inside it.
    const lim = horiz ? vp.width : vp.height,
      fits = (f: { x: number; y: number }) => {
        const p = (horiz ? f.x : f.y) + sign * dist;
        return p >= 1 && p <= lim - 2;
      };
    if (el && !action.edge && !fits(from)) {
      const sc = await el
        .evaluate((n: Element, h: boolean) => {
          for (let a = n.parentElement; a; a = a.parentElement) {
            const cs = getComputedStyle(a),
              o = h ? cs.overflowX : cs.overflowY;
            if (
              /(auto|scroll)/.test(o) &&
              (h ? a.scrollWidth > a.clientWidth : a.scrollHeight > a.clientHeight)
            ) {
              const r = a.getBoundingClientRect();
              return { x: r.x, y: r.y, width: r.width, height: r.height };
            }
          }
          return null;
        }, horiz)
        .catch(() => null);
      const area = sc
        ? {
            x: Math.max(0, sc.x),
            y: Math.max(0, sc.y),
            width: Math.min(vp.width, sc.x + sc.width) - Math.max(0, sc.x),
            height: Math.min(vp.height, sc.y + sc.height) - Math.max(0, sc.y),
          }
        : box;
      const lo = (horiz ? area.x : area.y) + 3,
        hi = (horiz ? area.x + area.width : area.y + area.height) - 3,
        want = sign > 0 ? lim - 2 - dist : 1 + dist;
      const start = Math.min(
        hi,
        Math.max(
          lo,
          sign > 0
            ? Math.min(want, horiz ? from.x : from.y)
            : Math.max(want, horiz ? from.x : from.y),
        ),
      );
      from = horiz ? { x: start, y: from.y } : { x: from.x, y: start };
    }
    let to = { x: from.x + (horiz ? sign * dist : 0), y: from.y + (horiz ? 0 : sign * dist) };
    to = {
      x: Math.min(vp.width - 2, Math.max(1, to.x)),
      y: Math.min(vp.height - 2, Math.max(1, to.y)),
    };
    const speed = action.speed ?? 'flick',
      t =
        speed === 'flick'
          ? { steps: 8, stepMs: 12 }
          : speed === 'normal'
            ? { steps: 20, stepMs: 16 }
            : { steps: 40, stepMs: 16 };
    if (run.request.recordVideo) await showDrag(run.page!, [from, to], 0);
    if (run.device.touch && process.platform !== 'darwin') {
      // Outside macOS the browser's gesture generator presses and lifts but never moves the finger (no touchmove, no
      // scroll), so the finger is moved with plain touch events: slower, but the page sees a real swipe.
      await touchPath(
        run.page!,
        [from, to],
        t.steps,
        t.stepMs,
        run.request.recordVideo ? (q) => showAt(run.page!, q.x, q.y, true) : undefined,
      );
      if (run.request.recordVideo)
        await run.page!.evaluate('window.__qaShow&&window.__qaShow.touchUp(150)').catch(() => {});
    } else if (run.device.touch) {
      // The browser's own touch gesture generator: real finger timing (one CDP event per move waits for a frame and
      // would make every swipe slow), native scrolling with momentum and snap, the same events a phone produces.
      if (run.request.recordVideo) await showAt(run.page!, from.x, from.y, true);
      const cdp = await run.context!.newCDPSession(run.page!);
      try {
        await cdp.send('Input.synthesizeScrollGesture', {
          x: Math.round(from.x),
          y: Math.round(from.y),
          xDistance: Math.round(to.x - from.x),
          yDistance: Math.round(to.y - from.y),
          gestureSourceType: 'touch',
          speed: speed === 'flick' ? 1000 : speed === 'normal' ? 600 : 300,
          preventFling: speed !== 'flick',
        } as any);
      } finally {
        await cdp.detach().catch(() => {});
      }
      if (run.request.recordVideo) {
        await showAt(run.page!, to.x, to.y, true);
        await run.page!.evaluate('window.__qaShow&&window.__qaShow.touchUp(150)').catch(() => {});
      }
    } else
      await humanDrag(run.page!, [from, to], false, {
        holdMs: 0,
        dwellMs: speed === 'slow' ? 250 : 0,
        ...t,
        onStep: run.request.recordVideo ? (q) => showAt(run.page!, q.x, q.y, false) : undefined,
      });
    const scrollMs = await settleScroll(run.page!, from),
      settleMs = await settleMotion(run.page!);
    return {
      gesture: 'swipe',
      speed,
      from: run.round(from),
      released: run.round(to),
      distance: Math.round(Math.hypot(to.x - from.x, to.y - from.y)),
      ...(action.edge ? { edge: true } : {}),
      settleMs: scrollMs + settleMs,
    };
  },
  multi_touch: async (run, action, el) => {
    if (!run.device.touch)
      throw Error(
        "Several fingers need a touch device; on desktop use wheel_ref (zoom), drag_ref (pan) or the page's own rotate controls",
      );
    const c = await centreOf(run, el!);
    await multiTouch(run.page!, c.x, c.y, {
      gesture: action.gesture,
      fingers: action.fingers ?? 2,
      degrees: action.degrees ?? undefined,
      dx: action.dx ?? undefined,
      dy: action.dy ?? undefined,
      scale: action.scale ?? undefined,
      steps: run.request.recordVideo ? 24 : 16,
    });
    return {
      gesture: 'multi-touch ' + action.gesture,
      fingers: action.fingers ?? 2,
      settleMs: await settleMotion(run.page!),
    };
  },
  rotate: async (run, action) => {
    if (!run.device.touch && !run.device.mobile)
      throw Error(
        'rotate applies to phone and tablet runs (device mobile, tablet or a custom touch size)',
      );
    const w = run.device.viewport.width,
      h = run.device.viewport.height,
      land = action.orientation === 'landscape';
    const nw = land ? Math.max(w, h) : Math.min(w, h),
      nh = land ? Math.min(w, h) : Math.max(w, h);
    if (nw === w && nh === h) return { orientation: action.orientation, unchanged: true };
    await run.page!.setViewportSize({ width: nw, height: nh });
    const cdp = await run.context!.newCDPSession(run.page!);
    try {
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: nw,
        height: nh,
        deviceScaleFactor: run.request.browser?.deviceScaleFactor ?? 1,
        mobile: run.device.mobile,
        screenOrientation: {
          type: land ? 'landscapePrimary' : 'portraitPrimary',
          angle: land ? 90 : 0,
        },
      });
    } finally {
      await cdp.detach().catch(() => {});
    }
    run.device.viewport.width = nw;
    run.device.viewport.height = nh;
    await run.page!.waitForTimeout(300);
    return { orientation: action.orientation, viewport: { width: nw, height: nh } };
  },
  pinch_ref: async (run, action, el) => {
    if (!run.device.touch)
      throw Error(
        "pinch needs a touch device; on desktop zoom with wheel_ref (dy<0 zooms in on most maps) or the page's zoom controls",
      );
    const c = await centreOf(run, el!);
    await touchPinch(
      run.page!,
      c.x,
      c.y,
      action.scale,
      run.request.recordVideo ? 20 : 12,
      run.request.recordVideo ? 20 : 12,
    );
    await run.page!.waitForTimeout(150);
    return { gesture: 'pinch', settleMs: await settleMotion(run.page!) };
  },
  pinch: async (run, action) => {
    if (!run.device.touch) throw Error('pinch needs a touch device; on desktop zoom with wheel');
    await touchPinch(
      run.page!,
      action.x,
      action.y,
      action.scale,
      run.request.recordVideo ? 20 : 12,
      run.request.recordVideo ? 20 : 12,
    );
    await run.page!.waitForTimeout(150);
    return;
  },
} satisfies Partial<ActionHandlers>;
