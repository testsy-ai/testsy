/** Carrying out one decided action, first half: find the target the action names and bring it into view. */
import { type RunBasics, type ModelCalls, type Observation } from '../engine/context.js';
import { type BrowserSession } from './browser-state.js';
import { type BrowserAction, VISION_ACTIONS } from '../protocol/controller.js';
import { resolveRef, describeRef, snapshotElements, withOrdinals } from './browser/observe.js';
import { resolveSignature } from '../warm/resolve.js';
import { HIT_SCRIPT, relPoint, reviewPointTarget } from '../evidence/vision.js';
import { signatureOf } from '../warm/core.js';
import { type View } from '../evidence/evidence.js';
import { present } from './browser/present.js';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { type ElementHandle } from 'playwright';

/** What the phases of one action share: the target as resolved, and what was measured along the way. */
export interface ActionJob {
  el: ElementHandle<Element> | null;
  point: { x: number; y: number } | null;
  resolvedRef: string | null;
  hit: {
    host: {
      tag: string;
      id: string | undefined;
      cls: string[];
      index: number;
      src: string | undefined;
      box: { x: number; y: number; width: number; height: number };
    };
    tag: string;
    role: string | null;
    canvas: boolean;
    inFrame: boolean;
    opaque: boolean;
    text: string;
    ref: string | null;
    resolvedTag: string | null;
  } | null;
  ref: string | null;
  target:
    | {
        host: {
          tag: string;
          id: string | undefined;
          cls: string[];
          index: number;
          src: string | undefined;
          box: { x: number; y: number; width: number; height: number };
        };
        tag: string;
        role: string | null;
        canvas: boolean;
        inFrame: boolean;
        opaque: boolean;
        text: string;
        ref: string | null;
        resolvedTag: string | null;
      }
    | {
        tag: any;
        role: any;
        text: any;
        value: string | undefined;
        box: { x: number; y: number; width: number; height: number };
        visible: boolean;
        inViewport: boolean;
        focused: boolean;
        disabled: boolean;
        checked: boolean | undefined;
        selected: boolean | undefined;
        pressed: boolean | undefined;
        expanded: any;
        connected: any;
        opensNewTab: boolean;
        ref: string;
        stale?: undefined;
        error?: undefined;
      }
    | { ref: string; stale: boolean; error: string }
    | null;
  presented: any;
  presentStartMs: number;
  /** The target as the controller saw it (role, name, text, structure, place), to find it again if the page rebuilds it. */
  signature?: ReturnType<typeof signatureOf> | null;
  settled: any;
  retry: any;
}

/**
 * The element a ref names, now. A page that rebuilds part of itself (a list re-rendered every second, a framework
 * re-mount after a state change) replaces the element the controller saw between the observation and the action;
 * the same element is then found again by the signature it had in that observation (role, name, text, structure,
 * place), the way a warm replay finds its targets, and the action goes to it. Only a unique match is used.
 */
const liveElement = async (
  run: Observation & BrowserSession,
  job: ActionJob,
  action: BrowserAction,
  step: any,
) => {
  const ref = job.ref!;
  if (job.signature === undefined) {
    const seen = run.fullIndex.find((x) => x.ref === ref);
    job.signature = seen ? signatureOf(seen) : null;
  }
  try {
    return await resolveRef(run.page!, ref);
  } catch (e) {
    if (!job.signature || !/Stale or unknown ref/.test(String(e))) throw e;
    const again = await findAgain(run, job, action, step);
    if (!again) throw e;
    return again;
  }
};

/** The element the job's signature names in the page as it is now; null unless exactly one matches. */
const findAgain = async (
  run: Observation & BrowserSession,
  job: ActionJob,
  action: BrowserAction,
  step: any,
) => {
  const ref = job.ref!;
  const now = withOrdinals((await snapshotElements(run.page!)).elements);
  const again = resolveSignature(now, job.signature!, 'identity');
  if (again.status !== 'unique') return null;
  job.ref = again.element.ref;
  (action as any).ref = again.element.ref;
  step.reFound = [...(step.reFound ?? []), { ref, now: again.element.ref, basis: again.basis }];
  return resolveRef(run.page!, job.ref);
};

/**
 * Right before the action is dispatched: the target brought into view a moment ago may have been rebuilt while the
 * page scrolled or a cover closed. The element in hand is then swapped for the one the page shows now, so only the
 * dispatch itself (not the presentation before it) has to land between two re-renders.
 */
export const keepTargetLive = async (
  run: Observation & BrowserSession,
  job: ActionJob,
  action: BrowserAction,
  step: any,
) => {
  if (!job.el || !job.signature) return;
  if (await job.el.evaluate((e) => e.isConnected).catch(() => false)) return;
  await job.el.dispose().catch(() => {});
  job.el = (await findAgain(run, job, action, step)) ?? job.el;
};

export const resolveTarget = async (
  run: Observation & BrowserSession,
  op: any,
  job: ActionJob,
  action: BrowserAction,
  step: any,
) => {
  if (VISION_ACTIONS.has(action.type) && !run.visionActive && !op.replay)
    throw Error(
      'Coordinate/keyboard-only actions are accepted only while visionActive=true; use a ref',
    );
  job.ref = 'ref' in action && action.ref ? action.ref : null;
  if (job.ref) job.el = await liveElement(run, job, action, step);
  job.point =
    action.type === 'drag'
      ? action.from
      : action.type === 'click_at' ||
          action.type === 'wheel' ||
          action.type === 'hover_at' ||
          action.type === 'pinch'
        ? { x: action.x, y: action.y }
        : null;
  if (job.point) {
    const size = run.page!.viewportSize()!;
    if (job.point.x >= size.width || job.point.y >= size.height)
      throw Error('Coordinates outside viewport (' + size.width + 'x' + size.height + ')');
  }
  job.hit = job.point
    ? await run.page!.evaluate(HIT_SCRIPT, { ...job.point, key: '__qaRefs' })
    : null;
  job.target = job.ref ? await describeRef(run.page!, job.ref) : job.hit;
  // A coordinate click on a DOM element is recorded like a ref click, so the run (and the warm lock) stays DOM-addressable.
  job.resolvedRef =
    job.ref ?? (action.type === 'click_at' && job.hit && !job.hit.canvas ? job.hit.ref : null);
  // A ref outside the (truncated) observation index — e.g. one returned by find — still gets its element signature
  // from a whole-page snapshot, so the warm lock can replay the step.
  let indexed = job.resolvedRef ? run.fullIndex.find((e) => e.ref === job.resolvedRef) : undefined;
  if (!indexed && job.resolvedRef) {
    try {
      indexed = (await snapshotElements(run.page!)).elements.find((e) => e.ref === job.resolvedRef);
    } catch {}
  }
  if (indexed) {
    step.target = signatureOf(indexed);
    step.resolvedRef = job.resolvedRef;
    if (!job.ref && action.type === 'click_at')
      step.action = {
        type: 'click',
        ref: job.resolvedRef,
        viaCoordinates: { x: action.x, y: action.y },
      };
  }
  if (job.point && !job.resolvedRef && job.hit) {
    const { host, ...rest } = job.hit as any;
    step.hit = rest;
    // Warm replay anchor: the point (and drag end) relative to the element hosting it, so a replay lands on the same
    // spot of the same canvas/map/iframe even if the page scrolled or the layout shifted.
    if (host && host.box.width >= 4 && host.box.height >= 4)
      step.anchor = {
        host,
        from: relPoint(host.box, job.point),
        ...(action.type === 'drag'
          ? {
              to: relPoint(host.box, action.to),
              ...(action.via?.length ? { via: action.via.map((v) => relPoint(host.box, v)) } : {}),
            }
          : {}),
      };
  }
  // A drag's drop target and slider track are elements too: record their signatures so a warm replay can find them.
  if (action.type === 'drag_ref') {
    const to: any = action.to,
      sigOf = async (r: string) => {
        let x = run.fullIndex.find((e) => e.ref === r);
        if (!x) {
          try {
            x = (await snapshotElements(run.page!)).elements.find((e) => e.ref === r);
          } catch {}
        }
        return x ? signatureOf(x) : undefined;
      };
    const extra: any = {};
    if (to.ref) {
      const g = await sigOf(to.ref);
      if (g) extra.refSig = g;
    }
    if (to.track) {
      const g = await sigOf(to.track);
      if (g) extra.trackSig = g;
    }
    if (Object.keys(extra).length) step.action = { ...action, to: { ...to, ...extra } };
  }
};

// Look before acting: bring the target into view with a visible smooth scroll and make sure nothing covers it
// (sticky bars are scrolled away from; dialogs/banners are closed through their own close/reject control or
// Escape). A target that stays covered is never clicked through: the step fails and says what covers it.
export const presentTarget = async (
  run: RunBasics & ModelCalls & BrowserSession,
  op: any,
  view: View,
  job: ActionJob,
  action: BrowserAction,
  step: any,
  id: string,
) => {
  job.presentStartMs = Date.now() - run.started;
  if (
    job.el &&
    [
      'click',
      'fill',
      'fill_credential',
      'select',
      'check',
      'hover',
      'press',
      'drag_ref',
      'wheel_ref',
      'press_hold',
      'pinch_ref',
      'select_text',
      'swipe',
      'multi_touch',
    ].includes(action.type)
  ) {
    job.presented = await present(run.page!, job.el);
    if (job.presented.scrolled || job.presented.closed.length || !job.presented.clear)
      step.presented = {
        scrolled: job.presented.scrolled,
        closed: job.presented.closed,
        ...(job.presented.coveredBy ? { coveredBy: job.presented.coveredBy } : {}),
      };
    if (!job.presented.clear)
      throw Error(
        'Target is covered by ' +
          job.presented.coveredBy +
          '. The engine scrolled and tried to close it (its own close/reject control, Escape, and for a full-screen modal a click on the empty backdrop): ' +
          (job.presented.closed.length ? job.presented.closed.join('; ') : 'no permitted control') +
          '. Covered controls are never clicked through. Close it through a permitted control, or use another visible route; a layer that only offers sign-in or registration is a sign-in wall.',
      );
  }
  if (
    job.el &&
    ['click', 'drag_ref', 'wheel_ref', 'press_hold', 'pinch_ref'].includes(action.type)
  ) {
    const b = job.presented?.point ? null : await job.el.boundingBox().catch(() => null);
    const pt = job.presented?.point ?? (b ? { x: b.x + b.width / 2, y: b.y + b.height / 2 } : null);
    if (pt) {
      step.metadata = { click_x: Math.round(pt.x), click_y: Math.round(pt.y) };
    }
  }
  // Focus crop (default, no model call): the actioned control with ~80 px of context, saved before the action for
  // reports, replay self-heal and debugging. Coordinate clicks are cropped around the click point.
  if (job.el || job.point) {
    try {
      let b: { x: number; y: number; width: number; height: number } | null = null;
      if (job.el) {
        await job.el.scrollIntoViewIfNeeded({ timeout: 2000 }).catch(() => {});
        b = await job.el.boundingBox().catch(() => null);
      } else b = { x: job.point!.x - 12, y: job.point!.y - 12, width: 24, height: 24 };
      const vp = run.page!.viewportSize();
      if (b && vp && b.width > 0 && b.height > 0) {
        const pad = 80,
          x = Math.max(0, Math.floor(b.x - pad)),
          y = Math.max(0, Math.floor(b.y - pad)),
          w = Math.min(vp.width, Math.ceil(b.x + b.width + pad)) - x,
          h = Math.min(vp.height, Math.ceil(b.y + b.height + pad)) - y;
        if (w > 8 && h > 8) {
          await mkdir(join(run.out, 'focus'), { recursive: true });
          if (run.clock) run.clock.capturing = true;
          try {
            await run.page!.screenshot({
              path: join(run.out, 'focus', id + '.png'),
              clip: { x, y, width: w, height: h },
            });
          } finally {
            if (run.clock) run.clock.capturing = false;
          }
          step.focus = {
            path: 'focus/' + id + '.png',
            box: {
              x: Math.round(b.x),
              y: Math.round(b.y),
              width: Math.round(b.width),
              height: Math.round(b.height),
            },
            clip: { x, y, width: w, height: h },
          };
        }
      }
    } catch {}
  }
  // Pre-click target check (ported from V12's target review): a coordinate click that lands on a non-DOM region
  // (canvas, map, chart, opaque iframe) is looked at once on the focus crop (full screenshot only when the crop is
  // unclear) and dispatched only when the point is on the intended target. DOM hits need no check: they resolve
  // to a ref with a recorded signature.
  if (action.type === 'click_at' && !job.resolvedRef && job.hit?.canvas && step.focus) {
    const review = await reviewPointTarget(run.ask, {
      x: action.x,
      y: action.y,
      intent: op.fact,
      requirements: op.requirements,
      crop: { id: id + '-focus', path: join(run.out, step.focus.path), clip: step.focus.clip },
      view,
    });
    step.preClick = review;
    if (review.status !== 'confirmed')
      throw Error(
        'Pre-click check (' +
          review.status +
          '): the point lands on ' +
          review.observedTarget +
          ' — ' +
          review.reason +
          ' Not clicked. Re-aim from the current screenshot, or use another route.',
      );
  }
};
