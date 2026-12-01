/** Finding elements by place: what lies inside a box, what covers a target, and where a host element is now. */
import { type Observation } from '../engine/context.js';
import { type BrowserSession } from './browser-state.js';
import { resolveRef } from './browser/observe.js';
import { type ObservedElement } from '../data/observation.js';
import { present, smoothCentre } from './browser/present.js';
import { type HostAnchor, FIND_HOST } from '../evidence/vision.js';

// DOM-first evidence even in vision mode: a capture_visual box over ordinary page text is read by the engine from
// the DOM (exact text) instead of the controller's transcription; only canvas/image/iframe/video content stays a
// screenshot reading. A small crop read by eye can disagree with itself ($317 vs $217) and stall verification.
export const domRefsInBox = async (
  run: Observation & BrowserSession,
  bbox: { x: number; y: number; width: number; height: number },
) => {
  const opaque = await run
    .page!.evaluate(
      `(()=>{const b=${JSON.stringify(bbox)};const pts=[[b.x+b.width/2,b.y+b.height/2],[b.x+4,b.y+b.height/2],[b.x+b.width-4,b.y+b.height/2]];
return pts.some(([x,y])=>{const e=document.elementFromPoint(x,y);return !e||/^(CANVAS|IFRAME|VIDEO|IMG|svg|EMBED|OBJECT)$/i.test(e.tagName)||!!(e.closest&&e.closest('svg,canvas'));});})()`,
    )
    .catch(() => true);
  if (opaque) return [];
  const scroll = (await run.page!.evaluate('({x:scrollX,y:scrollY})')) as { x: number; y: number };
  const pad = 6,
    bx = bbox.x + scroll.x - pad,
    by = bbox.y + scroll.y - pad,
    bw = bbox.width + 2 * pad,
    bh = bbox.height + 2 * pad;
  const inside = run.fullIndex.filter(
    (e) =>
      (e.text || e.value) &&
      !e.frame &&
      e.box.width > 0 &&
      e.box.height > 0 &&
      e.box.x >= bx &&
      e.box.y >= by &&
      e.box.x + e.box.width <= bx + bw &&
      e.box.y + e.box.height <= by + bh,
  );
  // Keep the innermost readings: drop an element whose box contains another selected element with text it repeats.
  const leaves = inside.filter(
    (a) =>
      !inside.some(
        (b) =>
          b !== a &&
          b.box.x >= a.box.x &&
          b.box.y >= a.box.y &&
          b.box.x + b.box.width <= a.box.x + a.box.width &&
          b.box.y + b.box.height <= a.box.y + a.box.height &&
          String(a.text || '').includes(String(b.text || b.value || '')) &&
          b.box.width * b.box.height < a.box.width * a.box.height,
      ),
  );
  return leaves
    .sort((a, b) => a.box.y - b.box.y || a.box.x - b.box.x)
    .slice(0, 6)
    .map((e) => e.ref);
};

export const clearAt = async (run: BrowserSession, ref: string, centre: boolean) => {
  const h = await resolveRef(run.page!, ref).catch(() => null);
  if (!h) return false;
  try {
    return await h.evaluate((e: any, c: boolean) => {
      if (c) e.scrollIntoView({ block: 'center', inline: 'center' });
      const r = e.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return false;
      const pts = [
        [r.x + r.width / 2, r.y + r.height / 2],
        [r.x + Math.min(6, r.width / 4), r.y + r.height / 2],
        [r.x + r.width - Math.min(6, r.width / 4), r.y + r.height / 2],
      ];
      return pts.some(([x, y]) => {
        if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) return false;
        const t = document.elementFromPoint(x, y);
        return !!t && (t === e || e.contains(t));
      });
    }, centre);
  } catch {
    return false;
  } finally {
    await h.dispose().catch(() => {});
  }
};

export const uncover = async (
  run: Observation & BrowserSession,
  el: ObservedElement,
  target: any,
) => {
  {
    const h = await resolveRef(run.page!, el.ref).catch(() => null);
    if (h) {
      try {
        const p = await present(run.page!, h);
        if (p.clear)
          return {
            status: 'unique' as const,
            element: el,
            score: -1,
            basis:
              'uncovered: ' +
              (p.closed.length ? 'closed ' + p.closed.join('; ') : 'centred in viewport'),
          };
      } finally {
        await h.dispose().catch(() => {});
      }
    }
  }
  const label = (x: ObservedElement) =>
    (x.text || x.name || '').replace(/\s+/g, ' ').trim().toLowerCase();
  const want = label(el);
  if (!want) return null;
  for (const twin of run.fullIndex.filter(
    (x) =>
      x.ref !== el.ref &&
      x.interactive &&
      !x.occluded &&
      (x.tag === el.tag || x.role === el.role) &&
      label(x) === want,
  )) {
    if (await clearAt(run, twin.ref, false))
      return {
        status: 'unique' as const,
        element: twin,
        score: -1,
        basis: 'uncovered: visible same-label control ' + twin.ref,
      };
  }
  return null;
};

// Warm replay of coordinate/vision steps: find the element that hosted the saved point (same canvas, map or iframe),
// bring it on screen, and map the saved relative position onto its current box.
export const locateHost = async (run: BrowserSession, host: HostAnchor) => {
  let found: any = await run.page!.evaluate(FIND_HOST, host).catch(() => null);
  if (!found) return null;
  const vp = run.page!.viewportSize()!;
  const b = found.box;
  if (
    b.y < 0 ||
    b.x < 0 ||
    b.y + Math.min(b.height, vp.height * 0.8) > vp.height ||
    b.x + Math.min(b.width, vp.width) > vp.width
  ) {
    const h = (await run.page!.$$(host.tag))[found.index];
    if (h) {
      try {
        await smoothCentre(run.page!, h);
      } finally {
        await h.dispose().catch(() => {});
      }
    }
    await run.page!.waitForTimeout(150);
    found = await run.page!.evaluate(FIND_HOST, host).catch(() => null);
  }
  return (
    (found?.box as { x: number; y: number; width: number; height: number } | undefined) ?? null
  );
};
