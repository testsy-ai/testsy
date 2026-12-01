/** How a warm replay judges a difference from the lock: drift classification and the mode a site should replay in. */
import {
  type WarmLock,
  type StepSignature,
  type ActStep,
  type WarmMode,
  type CaptureStep,
  type VisualCaptureStep,
} from './schema.js';
import { type ObservedElement } from '../data/observation.js';

export const norm = (s: string) => s.replace(/\s+/g, ' ').trim().toLowerCase();

/** Compile-time decision of how this site will run warm, from the lock alone (no extra runs):
 *  - cold-only when the passed cold path is mostly not replayable (coordinate/vision actions skipped,
 *    or fewer than two replayable actions): a warm run would be fallback decisions anyway;
 *  - guided when any step is a 'choice' (a qualifying pick from inventory that may differ next visit);
 *  - warm otherwise (every step is a stable route step). */
export function recommendMode(lock: WarmLock): {
  mode: WarmMode;
  reason: string;
  stats: { actions: number; choices: number; notReplayable: number };
} {
  const acts = lock.steps.filter((s): s is ActStep => s.kind === 'act');
  const notReplayable = lock.compile.skipped.filter((s) => /^coordinate/i.test(s.reason)).length;
  const choices = acts.filter((s) => s.selection === 'choice');
  const stats = { actions: acts.length, choices: choices.length, notReplayable };
  if (acts.length < 2 || notReplayable * 2 >= acts.length + notReplayable)
    return {
      mode: 'cold-only',
      reason: `Only ${acts.length} replayable actions; ${notReplayable} cold actions were coordinate/vision steps that cannot be replayed`,
      stats,
    };
  if (choices.length)
    return {
      mode: 'guided',
      reason: `${choices.length} choice step(s) (${choices.map((c) => c.id).join(', ')}) pick qualifying items that can differ between visits; guided warm re-decides them, replays the rest`,
      stats,
    };
  return {
    mode: 'warm',
    reason: 'Every step is a stable route step; replay deterministically',
    stats,
  };
}

/** True when a warm-fallback action targets the same element (identity) with the same action type as the
 * saved identity step: the step is achieved even if the controller reported in-progress. */
export function fallbackHitsSavedElement(
  step: ActStep | CaptureStep | VisualCaptureStep,
  el: ObservedElement | undefined,
  browser: any,
): boolean {
  if (step.kind !== 'act' || step.selection !== 'identity' || !step.target || !el || !browser)
    return false;
  const t = step.target;
  return (
    el.tag === t.tag &&
    (el.role ?? null) === (t.role ?? null) &&
    norm(el.name) === norm(t.name) &&
    norm(el.text) === norm(t.text) &&
    browser.type === step.action.type
  );
}

/** Route of a URL for drift comparison: origin + path with ids and numbers generalised (/p/lagkapten-desk-s79431983/ and
 * /p/alex-desk-s49220495/ are the same route; /au/en/ and /au/en/region-select/ are not). */
export function routeKey(url: string | null | undefined): string | null {
  try {
    if (!url) return null;
    const u = new URL(url);
    return (
      u.origin +
      u.pathname
        .replace(/\/+$/, '')
        .split('/')
        .map((seg) => (/\d/.test(seg) || /^[0-9a-f-]{16,}$/i.test(seg) ? '*' : seg.toLowerCase()))
        .join('/')
    );
  } catch {
    return null;
  }
}

export const DEFAULT_COLD_MS = 150_000;

export type DriftVerdict = {
  big: boolean;
  reasons: string[];
  routeChanged: boolean;
  savedRoute: string | null;
  currentRoute: string | null;
  neighbours: { total: number; missing: number; ids: string[] };
  divergedSteps: string[];
  elapsedMs: number;
  coldMs: number | null;
};

/** Warm replay just failed to replay saved step `cursor` for a diverged reason (control missing, checkpoint not met,
 * action failed). Decide, from the page alone and with no model call, whether this is a SUBTLE change the one-step
 * fallback should repair (an overlay, a renamed label, a moved control: the rest of the saved page is still there) or a
 * BIG change that makes the lock worthless (the page is a different route, most saved controls of this page are gone,
 * a second saved step has already diverged, or the replay already took longer than the cold run it replays). Big means:
 * stop replaying and run the test cold, which also records a fresh lock. */
export function classifyDrift(
  lock: Pick<WarmLock, 'steps' | 'request' | 'coldMs'>,
  cursor: number,
  currentUrl: string | null,
  resolve: (target: StepSignature, selection: ActStep['selection']) => { status: string },
  divergedSteps: string[],
  elapsedMs: number,
): DriftVerdict {
  const steps = lock.steps;
  // The page the saved step ran on: after the nearest earlier navigating step, else the request's start URL.
  let pageStart = 0,
    savedUrl: string | null = lock.request.url;
  for (let j = cursor - 1; j >= 0; j--) {
    const st = steps[j];
    if (st.kind === 'act' && st.expect.navigated) {
      pageStart = j + 1;
      savedUrl = st.expect.urlAfterPath
        ? new URL(st.expect.urlAfterPath, lock.request.url).toString()
        : null;
      break;
    }
  }
  let pageEnd = steps.length;
  for (let j = cursor; j < steps.length; j++) {
    const st = steps[j];
    if (st.kind === 'act' && st.expect.navigated) {
      pageEnd = j + 1;
      break;
    }
  }
  const savedRoute = routeKey(savedUrl),
    currentRoute = routeKey(currentUrl);
  // The step's own action already ran and navigated where the passed run went (a checkpoint mismatch on the landing
  // page, e.g. wrong dates in the URL): the page is the expected one, the state is not — a repair, not a different route.
  const cur = steps[cursor];
  let landedUrl: string | null = null;
  try {
    landedUrl =
      cur?.kind === 'act' && cur.expect.navigated && cur.expect.urlAfterPath
        ? new URL(cur.expect.urlAfterPath, lock.request.url).toString()
        : null;
  } catch {}
  const landed = !!landedUrl && routeKey(landedUrl) === currentRoute;
  const routeChanged = !landed && !!savedRoute && !!currentRoute && savedRoute !== currentRoute;
  // Other saved controls of the same page: do they still resolve on the current page? (Not judged once the step has
  // navigated away from that page.)
  const neighbours = { total: 0, missing: 0, ids: [] as string[] };
  for (let j = landed ? pageEnd : pageStart; j < pageEnd; j++) {
    if (j === cursor) continue;
    const st = steps[j];
    const targets =
      st.kind === 'act'
        ? st.target
          ? [[st.target, st.selection] as const]
          : []
        : st.kind === 'capture'
          ? st.targets.map((t) => [t, 'identity'] as const)
          : [];
    for (const [t, sel] of targets) {
      neighbours.total++;
      const r = resolve(t, sel === 'choice' || sel === 'position' ? 'position' : sel);
      if (r.status !== 'unique' && r.status !== 'blocked') {
        neighbours.missing++;
        neighbours.ids.push(st.id);
      }
    }
  }
  // Locks compiled before the cold time was recorded get a typical cold run's time as their budget.
  const reasons: string[] = [];
  const coldMs = lock.coldMs ?? DEFAULT_COLD_MS;
  const pathOf = (r: string) => {
    const p = r.replace(/^https?:\/\/[^/]+/, '');
    return p || '/';
  };
  if (routeChanged && (neighbours.total === 0 || neighbours.missing >= 1))
    reasons.push(
      'the page is a different route now (' +
        pathOf(savedRoute!) +
        ' when the lock was recorded, ' +
        pathOf(currentRoute!) +
        ' today)',
    );
  if (!routeChanged && neighbours.total >= 2 && neighbours.missing >= 2)
    reasons.push(
      neighbours.missing +
        ' of ' +
        neighbours.total +
        ' other saved controls of this page are gone too',
    );
  if (divergedSteps.length >= 2)
    reasons.push(
      divergedSteps.length + ' saved steps no longer match (' + divergedSteps.join(', ') + ')',
    );
  // (floor of 60 s: a cold run on a tiny fixture can be faster than any replay's browser start)
  if (coldMs && elapsedMs > coldMs && elapsedMs > 60_000)
    reasons.push(
      'the replay has already taken longer than the cold run it replays (' +
        Math.round(elapsedMs / 1000) +
        ' s vs ' +
        Math.round(coldMs / 1000) +
        ' s)',
    );
  return {
    big: reasons.length > 0,
    reasons,
    routeChanged,
    savedRoute,
    currentRoute,
    neighbours,
    divergedSteps,
    elapsedMs,
    coldMs,
  };
}
