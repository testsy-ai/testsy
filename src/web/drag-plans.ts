/** The path of a drag, by kind: by an offset from the element, and to a fraction of a slider's track. */
import { type ElementHandle } from 'playwright';
import { type Pt, type DragPlan, SLIDER_GEOMETRY, SLIDER_VALUE } from './pointer.js';
import { type BrowserSession } from './browser-state.js';
import { resolveRef } from './browser/observe.js';

/** What the kinds of drag plan share. */
export interface DragShared {
  from: { x: number; y: number };
}

export const planOffsetDrag = async (
  src: ElementHandle<Element>,
  plan: DragShared,
  to: any,
  inside: (p: Pt) => boolean,
  g0:
    | 'left'
    | 'right'
    | 'center'
    | 'top'
    | 'bottom'
    | 'top-left'
    | 'top-right'
    | 'bottom-left'
    | 'bottom-right',
  vp: { width: number; height: number },
): Promise<{ done: DragPlan } | undefined> => {
  let end = { x: plan.from.x + to.dx, y: plan.from.y + to.dy };
  let note: string | undefined;
  // A swipe that would leave the screen starts nearer the element's far edge instead (as a thumb does), keeping its length.
  if (!inside(end) && g0 === 'center') {
    const b = (await src.boundingBox())!,
      ix = Math.min(10, b.width / 4),
      iy = Math.min(10, b.height / 4);
    const f2 = {
      x:
        to.dx < 0
          ? Math.min(b.x + b.width - ix, vp.width - 2)
          : to.dx > 0
            ? Math.max(b.x + ix, 1)
            : plan.from.x,
      y:
        to.dy < 0
          ? Math.min(b.y + b.height - iy, vp.height - 2)
          : to.dy > 0
            ? Math.max(b.y + iy, 1)
            : plan.from.y,
    };
    const e2 = { x: f2.x + to.dx, y: f2.y + to.dy };
    if (inside(e2)) {
      plan.from = f2;
      end = e2;
      note = 'started near the far edge so the drag stays on screen';
    }
  }
  if (inside(end))
    return { done: { from: plan.from, to: end, mode: 'offset', ...(note ? { note } : {}) } };
  if (!inside(end))
    throw Error(
      'The drag would end outside the viewport at (' +
        Math.round(end.x) +
        ', ' +
        Math.round(end.y) +
        '), viewport ' +
        vp.width +
        'x' +
        vp.height +
        '. Start nearer the far edge with grip (for a swipe to the left use grip right), use a shorter offset, or scroll first.',
    );
  return { done: { from: plan.from, to: end, mode: 'offset' } };
};

export const planSliderDrag = async (
  run: BrowserSession,
  src: ElementHandle<Element>,
  plan: DragShared,
  to: any,
  c0: { x: number; y: number },
  vp: { width: number; height: number },
): Promise<{ done: DragPlan } | undefined> => {
  const track = to.track ? await resolveRef(run.page!, to.track) : null;
  try {
    let g: any = await src.evaluate(SLIDER_GEOMETRY as any, track);
    let trackNote: string | undefined;
    // A given track that does not hold the thumb is the wrong element (a neighbouring panel, the label): find the bar instead.
    if (g && track) {
      const th = g.thumb,
        tk = g.track,
        cx = th.x + th.width / 2,
        cy = th.y + th.height / 2,
        pad = Math.max(th.width, th.height);
      if (
        cx < tk.x - pad ||
        cx > tk.x + tk.width + pad ||
        cy < tk.y - pad ||
        cy > tk.y + tk.height + pad
      ) {
        g = await src.evaluate(SLIDER_GEOMETRY as any, null);
        trackNote = 'the given track does not contain the thumb; used the bar around the thumb';
      }
    }
    if (!g)
      throw Error(
        'No slider track was found around this thumb. Give track (the ref of the slider bar), or use keys on the thumb (ArrowRight/ArrowLeft, Home, End).',
      );
    // In-page boxes are relative to the element's own frame; shift them by the thumb's top-level offset.
    const ox = c0.x - (g.thumb.x + g.thumb.width / 2),
      oy = c0.y - (g.thumb.y + g.thumb.height / 2);
    const T = {
        x: g.track.x + ox,
        y: g.track.y + oy,
        width: g.track.width,
        height: g.track.height,
      },
      axis = to.axis ?? g.axis,
      inset = g.native ? 8 : 0;
    const clampT = (p: Pt) =>
      axis === 'y'
        ? { x: p.x, y: Math.min(T.y + T.height, Math.max(T.y, p.y)) }
        : { x: Math.min(T.x + T.width, Math.max(T.x, p.x)), y: p.y };
    const end =
      axis === 'y'
        ? { x: plan.from.x, y: T.y + T.height - inset - to.fraction * (T.height - 2 * inset) }
        : { x: T.x + inset + to.fraction * (T.width - 2 * inset), y: plan.from.y };
    const want =
      g.min !== null && g.max !== null && g.max > g.min
        ? g.min + to.fraction * (g.max - g.min)
        : null;
    let last: { at: Pt; v: number } | null =
      g.value !== null && want !== null ? { at: plan.from, v: g.value } : null;
    // Closed loop while still holding: read the slider's value back and move by the observed px-per-unit.
    const adjust =
      want === null
        ? undefined
        : async (at: Pt) => {
            // The page may re-render the value a frame or two after the last move: read until it differs from the previous reading.
            let v: number | null = null;
            for (let k = 0; k < 5; k++) {
              v = (await src.evaluate(SLIDER_VALUE as any).catch(() => null)) as any;
              if (
                v === null ||
                !last ||
                v !== last.v ||
                Math.hypot(at.x - last.at.x, at.y - last.at.y) < 1
              )
                break;
              await run.page!.waitForTimeout(100);
            }
            if (v === null || !Number.isFinite(v)) return null;
            const tol = Math.max(g.step ?? 0, (g.max - g.min) * 0.005);
            if (Math.abs(v - want) <= tol / 2 + 1e-9) return null;
            if (!last || last.v === v) {
              last = { at, v };
              return null;
            }
            const ppu =
              axis === 'y' ? (at.y - last.at.y) / (v - last.v) : (at.x - last.at.x) / (v - last.v);
            last = { at, v };
            if (!Number.isFinite(ppu) || ppu === 0) return null;
            const raw =
                axis === 'y'
                  ? { x: at.x, y: at.y + (want - v) * ppu }
                  : { x: at.x + (want - v) * ppu, y: at.y },
              next = {
                x: Math.min(vp.width - 2, Math.max(1, raw.x)),
                y: Math.min(vp.height - 2, Math.max(1, raw.y)),
              };
            return Math.hypot(next.x - at.x, next.y - at.y) < 0.5 ? null : next;
          };
    const notes = [want !== null ? 'target value ' + +want.toFixed(4) : '', trackNote ?? '']
      .filter(Boolean)
      .join('; ');
    return {
      done: {
        from: plan.from,
        to: clampT(end),
        mode: 'slider',
        adjust,
        ...(notes ? { note: notes } : {}),
      },
    };
  } finally {
    await track?.dispose().catch(() => {});
  }
};
