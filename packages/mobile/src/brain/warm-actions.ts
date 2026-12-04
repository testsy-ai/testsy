// A replay's saved steps as the controller's actions (warm.ts): the model-shaped action of a saved one, and typing into
// the field the replay has just tapped.
import type { Observation } from '../surface.js';
import type { ModelAction } from './schemas.js';
import type { LockStep } from './warm.js';

/** A saved Surface action → the model action that replays it (the engine runs it through toAction like a model answer). */
export function modelActionOf(a: Record<string, unknown>, ref: string | null): ModelAction {
  const kind =
    a.kind === 'tap' && a.fingers === 2
      ? 'twoFingerTap'
      : a.kind === 'tap' && Number(a.taps ?? 0) >= 3
        ? 'tripleTap'
        : a.kind === 'tap' && a.double
          ? 'doubleTap'
          : a.kind === 'tap' && a.long
            ? 'longPress'
            : a.kind;
  return {
    kind: kind as ModelAction['kind'],
    ref,
    text: (a.text as string) ?? (a.value as string) ?? null,
    submit: (a.submit as boolean) ?? null,
    direction: (a.direction as ModelAction['direction']) ?? null,
    url: (a.url as string) ?? null,
    ms: (a.ms as number) ?? null,
    credential: (a.credential as string) ?? null,
    field: (a.field as 'username' | 'password') ?? null,
    cell: null,
    to: (a.to as number) ?? null,
    toRef: null,
    toCell: null,
    box: null,
    path: null,
    distance: null,
    hold: (a.hold as boolean) ?? null,
    zoom: (a.zoom as number) ?? null,
    degrees: (a.degrees as number) ?? null,
    edge: (a.edge as ModelAction['edge']) ?? null,
    op: (a.op as ModelAction['op']) ?? null,
  };
}

/** Typing into the field the saved path just tapped, which this run's replay tapped too (the step before was replayed,
 *  not handed to the model): the keyboard is up on it, so the typing replays with no model call. Null otherwise. */
export function typesIntoTapped(
  st: LockStep,
  prev: LockStep | undefined,
  obs: Observation,
  prevReplayed: boolean,
): ModelAction | null {
  if (
    st.kind !== 'act' ||
    !(st.action.kind === 'typeFocused' || (st.action.kind === 'typeCredential' && !st.target))
  )
    return null;
  if (
    !prevReplayed ||
    !obs.keyboardVisible ||
    prev?.kind !== 'act' ||
    prev.action.kind !== 'tap' ||
    prev.action.long ||
    prev.action.double
  )
    return null;
  if (!/field|search|combo/i.test(String(prev.target?.role ?? ''))) return null;
  return modelActionOf(
    st.action.kind === 'typeFocused' ? { ...st.action, kind: 'type' } : st.action,
    null,
  );
}
