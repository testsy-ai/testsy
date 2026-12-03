/** Actions at a point or along a path: click at, hover at, drag, wheel, scroll, press and hold. */
import { type ElementHandle } from 'playwright';
import { centreOf, dragPlan } from '../pointer.js';
import { touchHold, humanDrag, settleMotion, pressHold } from '../browser/device.js';
import { resolveRef } from '../browser/observe.js';
import { smoothCentre, glide, showAt, showDrag } from '../browser/present.js';
import { type ActionHandlers } from './types.js';

export const pointingActions = {
  scroll: async (run, action, el) => {
    // One screenful of the page, or of the container itself; `to` jumps to a fraction of the range, as dragging the
    // scrollbar does (a windowed list thousands of rows long is reached in a few jumps, not hundreds of screenfuls).
    // The receipt says where the scroll landed, so the next jump can be aimed.
    const sign = action.direction === 'down' ? 1 : -1;
    const to = action.to ?? null;
    const arg: [number | null, number] = [to, sign];
    // Runs in the page on the scrolling element; a string body, so no bundler helper is wrapped into it.
    const position = new Function(
      'n',
      'arg',
      // The nearest box that scrolls, from the given element up (a row's ref names the list it sits in).
      'var to=arg[0],sign=arg[1];var se=document.scrollingElement||document.documentElement;' +
        'while(n&&n!==se&&!(n.scrollHeight>n.clientHeight+1&&/auto|scroll|overlay/.test(getComputedStyle(n).overflowY)))n=n.parentElement;' +
        'if(!n)n=se;var range=Math.max(0,n.scrollHeight-n.clientHeight);' +
        "if(to!==null)n.scrollTo({top:Math.round(to*range),behavior:'instant'});" +
        "else n.scrollBy({top:sign*Math.round(n.clientHeight*0.85),behavior:'instant'});" +
        'var top=n===document.scrollingElement?window.scrollY:n.scrollTop;' +
        'return {top:Math.round(top),range:range,at:range?Math.round(top/range*1000)/1000:0};',
    ) as (n: Element, arg: [number | null, number]) => { top: number; range: number; at: number };
    if (action.container || (el && to !== null)) {
      const c = action.container ? await resolveRef(run.page!, action.container) : el!;
      const scroll = await (c as ElementHandle<Element>).evaluate(position, arg).catch(() => null);
      if (c !== el) await c.dispose();
      await run.page!.waitForTimeout(200);
      return scroll ? { scroll } : undefined;
    }
    if (el && to === null) {
      await smoothCentre(run.page!, el);
      await run.page!.waitForTimeout(200);
      return;
    }
    if (to !== null) {
      const root = (
        await run.page!.evaluateHandle(() => document.scrollingElement as Element)
      ).asElement() as ElementHandle<Element> | null;
      const scroll = root ? await root.evaluate(position, arg).catch(() => null) : null;
      await root?.dispose();
      await run.page!.waitForTimeout(200);
      return scroll ? { scroll } : undefined;
    }
    await glide(run.page!, sign * Math.round(run.viewport.height * 0.85));
    await run.page!.waitForTimeout(200);
    return;
  },
  click_at: async (run, action) => {
    const size = run.page!.viewportSize()!;
    if (action.x >= size.width || action.y >= size.height)
      throw Error('Coordinates outside viewport');
    if (run.device.touch) {
      if (action.modifiers?.length)
        throw Error('Modifier keys are not available on a touch screen');
      if (action.button === 'right') {
        await touchHold(run.page!, action.x, action.y, 700);
        return;
      }
      if (action.count === 2) {
        await run.page!.touchscreen.tap(action.x, action.y);
        await run.page!.waitForTimeout(120);
        await run.page!.touchscreen.tap(action.x, action.y);
        return;
      }
      await run.page!.touchscreen.tap(action.x, action.y);
      return;
    }
    const mods = action.modifiers ?? [];
    for (const m of mods) await run.page!.keyboard.down(m);
    try {
      await run.page!.mouse.click(action.x, action.y, {
        button: action.button ?? 'left',
        clickCount: action.count ?? 1,
      });
    } finally {
      for (const m of [...mods].reverse()) await run.page!.keyboard.up(m);
    }
    return;
  },
  drag: async (run, action) => {
    const pts = [action.from, ...(action.via ?? []), action.to];
    if (run.device.touch && action.modifiers?.length)
      throw Error('Modifier keys are not available on a touch screen');
    const mods = run.device.touch ? [] : (action.modifiers ?? []);
    for (const m of mods) await run.page!.keyboard.down(m);
    try {
      const r = await humanDrag(run.page!, pts, run.device.touch, {
        holdMs: action.holdMs ?? undefined,
        onStep: run.request.recordVideo
          ? (q) => showAt(run.page!, q.x, q.y, run.device.touch)
          : undefined,
      });
      const settleMs = await settleMotion(run.page!);
      return { gesture: 'drag', released: r.released, settleMs };
    } finally {
      for (const m of [...mods].reverse()) await run.page!.keyboard.up(m);
      if (run.request.recordVideo && run.device.touch)
        await run.page!.evaluate('window.__qaShow&&window.__qaShow.touchUp(150)').catch(() => {});
    }
  },
  drag_ref: async (run, action, el) => {
    if (run.device.touch && action.modifiers?.length)
      throw Error('Modifier keys are not available on a touch screen');
    const plan = await dragPlan(run, el!, action);
    if (run.request.recordVideo) await showDrag(run.page!, [plan.from, plan.to], 0);
    const mods = run.device.touch ? [] : (action.modifiers ?? []);
    for (const m of mods) await run.page!.keyboard.down(m);
    try {
      const r = await humanDrag(run.page!, [plan.from, plan.to], run.device.touch, {
        holdMs: action.holdMs ?? undefined,
        onStep: run.request.recordVideo
          ? (q) => showAt(run.page!, q.x, q.y, run.device.touch)
          : undefined,
        edge: plan.edge,
        adjust: plan.adjust,
      });
      const settleMs = await settleMotion(run.page!);
      return {
        gesture: 'drag',
        mode: plan.mode,
        from: run.round(plan.from),
        released: run.round(r.released),
        settleMs,
        ...(r.autoScrollMs !== undefined ? { autoScrollMs: r.autoScrollMs } : {}),
        ...(r.corrections ? { corrections: r.corrections } : {}),
        ...(plan.note ? { note: plan.note } : {}),
      };
    } finally {
      for (const m of [...mods].reverse()) await run.page!.keyboard.up(m);
      if (run.request.recordVideo && run.device.touch)
        await run.page!.evaluate('window.__qaShow&&window.__qaShow.touchUp(150)').catch(() => {});
    }
  },
  wheel_ref: async (run, action, el) => {
    if (run.device.touch)
      throw Error(
        'No mouse wheel on a touch screen (' +
          run.device.name +
          '): use drag_ref {dx,dy} to swipe or pinch_ref to zoom',
      );
    const c = await centreOf(run, el!);
    const mods = action.modifiers ?? [];
    await run.page!.mouse.move(c.x, c.y, { steps: 4 });
    for (const m of mods) await run.page!.keyboard.down(m);
    try {
      await run.page!.mouse.wheel(action.dx ?? 0, action.dy ?? 0);
    } finally {
      for (const m of [...mods].reverse()) await run.page!.keyboard.up(m);
    }
    await run.page!.waitForTimeout(150);
    return { gesture: 'wheel', settleMs: await settleMotion(run.page!) };
  },
  press_hold: async (run, action, el) => {
    const c = await centreOf(run, el!);
    await pressHold(run.page!, c.x, c.y, action.ms, run.device.touch);
    return { gesture: 'hold', ms: action.ms };
  },
  hover_at: async (run, action) => {
    if (run.device.touch)
      throw Error('No hover on a touch screen (' + run.device.name + '): tap instead');
    await run.page!.mouse.move(action.x, action.y, { steps: 6 });
    await run.page!.waitForTimeout(300);
    return;
  },
  wheel: async (run, action) => {
    if (run.device.touch)
      throw Error(
        'No mouse wheel on a touch screen (' +
          run.device.name +
          '): use pinch to zoom or drag to swipe',
      );
    await run.page!.mouse.move(action.x, action.y, { steps: 4 });
    await run.page!.mouse.wheel(0, action.dy);
    await run.page!.waitForTimeout(150);
    return;
  },
} satisfies Partial<ActionHandlers>;
