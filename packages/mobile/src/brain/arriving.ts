// Action -> waiting -> result. An action that asks the app for something (sign in, save, pay, search, open) is
// followed by a waiting stage - a spinner, a blank or splash screen, a skeleton, the old screen with a busy button, or
// nothing visible at all - and only then by its result. Evidence recorded or a verdict taken during the waiting stage
// is about the wait, not the result: a sign-in that succeeded was called failed on its ~10 s spinner
// (j_mwct42nl2f43350664), then called passed on the same spinner with a floating debug button as proof
// (j_mwd0adopeb5a585bdd). So while a screen is in its waiting stage the engine holds capture, verify, finish and stop,
// pauses, and has the controller read the screen again. Any one of these says "waiting":
//   - the controller reads its last action's effect as loading (its own eyes: tree and screenshot);
//   - the screen reads as loading to the engine: a progress indicator, or next to nothing on it (stillArriving);
//   - the screen changed since the last look with no action in between (content still coming in);
//   - the controller is about to give a negative reading (unexpected / not observed) within seconds of the action:
//     slow is not failed - one more look first.
// Bounded: three holds per action with growing pauses, none later than ARRIVING_MS after the action; then the verdict
// is taken as asked (a screen that never leaves its spinner is a finding).
import type { UiNode } from '../surface.js';

/** How long after the last action a loading screen is given to finish before a verdict is taken on it anyway. */
export const ARRIVING_MS = 30_000;
/** One pause before the screen is read again. */
export const ARRIVING_PAUSE_MS = 4_000;

/** The app's own elements: the phone's status bar (clock, signal, battery - Android lists it in the same tree) is left
 *  out, by its owner (com.android.systemui) and by its place (the top strip of the screen). */
function appNodes(tree: UiNode): UiNode[] {
  const strip = tree.bounds.y + tree.bounds.h * 0.05,
    out: UiNode[] = [];
  const walk = (n: UiNode) => {
    if (/^com\.android\.systemui:/.test(n.id ?? '')) return;
    if (n !== tree && n.bounds.h > 0 && n.bounds.y + n.bounds.h <= strip) return;
    if (n !== tree) out.push(n);
    n.children?.forEach(walk);
  };
  walk(tree);
  return out;
}
const PROGRESS = /progress|spinner|activity.?indicator|loading|skeleton|shimmer/i;
/** True when the app's screen reads as "still loading": a progress indicator, or next to nothing on it - two different
 *  texts at most (a splash, or a spinner drawn where the tree cannot see it; a debug button floating over every screen
 *  of a development build is one text however many elements carry it). */
export function stillArriving(tree: UiNode): boolean {
  const nodes = appNodes(tree);
  if (
    nodes.some(
      (n) =>
        PROGRESS.test(`${n.role} ${n.id ?? ''}`) ||
        /^(loading|please wait|signing in|logging in)\b/i.test((n.name ?? '').trim()),
    )
  )
    return true;
  return (
    new Set(nodes.map((n) => (n.name ?? n.value ?? '').trim().toLowerCase()).filter(Boolean))
      .size <= 2
  );
}
/** A negative reading sooner than this after the action gets one more look. */
export const EARLY_NEGATIVE_MS = 8_000;
export type WaitSignals = {
  /** The controller's reading of its last action's effect (decision.state.previousActionEffect). */ effect?: string;
  /** The tree differs from the previous look's with no action between the two. */ changedSinceLastLook?: boolean;
};
/** Why this screen is in its waiting stage, or null when it reads as the result. */
export function waitingReason(
  tree: UiNode,
  msSinceLastAction: number,
  held: number,
  sig: WaitSignals = {},
): string | null {
  if (!(msSinceLastAction < ARRIVING_MS)) return null;
  if (sig.effect === 'loading') return 'you read it as still loading';
  if (stillArriving(tree)) return 'a loading indicator, or next to nothing on it';
  if (sig.changedSinceLastLook)
    return 'it changed since the last look with no action in between: content is still coming in';
  if (
    held === 0 &&
    msSinceLastAction < EARLY_NEGATIVE_MS &&
    (sig.effect === 'unexpected' || sig.effect === 'not-observed')
  )
    return 'the result may not have arrived yet: slow is not failed';
  return null;
}
/** How long to pause before reading the screen again, or 0 when the verdict goes ahead. `held` = how many times this
 *  verdict was already held since the last action: the pauses grow (4, 8, 12 s), three at most, so an app whose screens
 *  are drawn where the tree cannot see them (a map, a game) pays three extra looks at worst, not one every few seconds. */
export function holdVerdictMs(
  tree: UiNode,
  msSinceLastAction: number,
  held = 0,
  sig: WaitSignals = {},
): number {
  if (held >= 3 || !waitingReason(tree, msSinceLastAction, held, sig)) return 0;
  return Math.max(500, Math.min(ARRIVING_PAUSE_MS * (held + 1), ARRIVING_MS - msSinceLastAction));
}
