/**
 * agent.act's memory of its turns, built so the provider's prompt cache can hold it. The proof run's memory (the last
 * three turns in full, older ones folded into a journal) is rebuilt every turn, so everything after the instructions is
 * new input each time; on a provider that charges for writing to its cache, every one of those tokens is paid again
 * (measured on e2e's benchmark, 2026-12-03: 2,600 new tokens a turn, 69 % of the step's cost). In act mode the
 * conversation only grows: each turn's message is kept exactly as it was sent, and the next turn adds one message.
 * Within a page the observation is sent as what changed since the turn before (refs are stable per element), so a
 * turn's new tokens are its changes, its feedback and the reply.
 */
import { type PageObservation } from '../data/observation.js';
import { compactReceipt } from './compact.js';

export interface ActTranscript {
  /** The messages already sent, exactly as sent: user (the turn) and assistant (the reply), in order. */
  pairs: { user: string; assistant: string }[];
  /** The observation the last turn was given, to send the next one as its changes. */
  last: PageObservation | null;
  /** The observation the step began with: a finish's quotes must show something the step brought about. */
  first: PageObservation | null;
}

export const newActTranscript = (): ActTranscript => ({ pairs: [], last: null, first: null });

/** The header the transcript starts with (after the instructions), for act mode. */
export const ACT_TRANSCRIPT_NOTE =
  'Task header. Every later user message is one turn: the observation of the page, then feedback on your previous reply. On a new page (or when most of it changed) the observation is complete; otherwise it lists only what changed since the turn before: elements added or changed (in full), refs removed, and page fields that changed. Refs are stable: an element keeps its ref for as long as it stays on the page, so the latest record of each ref is current. Feedback gives the receipt of each action (dispatched or why not) and changes: what the engine saw change after it. Dispatched is not success: if nothing relevant changed, the action may not have taken effect yet or was undone; skipped batch operations did not run.';

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/**
 * The observation for this turn: complete on a new page or the first turn, else what changed. A change list larger
 * than half of the complete observation is sent complete instead.
 */
export function observationFor(last: PageObservation | null, now: PageObservation): unknown {
  if (!last || last.url !== now.url) return now;
  const before = new Map(last.elements.map((e) => [e.ref, JSON.stringify(e)]));
  const changed = now.elements.filter((e) => before.get(e.ref) !== JSON.stringify(e));
  const present = new Set(now.elements.map((e) => e.ref));
  const removed = last.elements.filter((e) => !present.has(e.ref)).map((e) => e.ref);
  const fields: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(now))
    if (k !== 'elements' && !same(v, (last as any)[k])) fields[k] = v;
  const delta = {
    changesSincePreviousTurn: true,
    ...fields,
    changed,
    removed,
    unchanged: now.elements.length - changed.length,
  };
  return JSON.stringify(delta).length > JSON.stringify(now).length / 2 ? now : delta;
}

/** The engine's standard reminders, said once in the transcript header instead of in every turn. */
const STANDING = /^(Dispatch is not QA success|Only saved\/dispatched operations ran)/;

/**
 * Feedback for an act-mode turn: each receipt as its outcome facts (dispatched, error, navigation, dialogs, effect),
 * without the target's box, the readiness diagnostics and full URLs a proof run keeps for its verifier, and without
 * the standing reminders the header already states. Measured: 1,335 characters a turn on average before.
 */
export function feedbackFor(feedback: unknown): unknown {
  if (Array.isArray(feedback)) return feedback.map(feedbackFor);
  if (!feedback || typeof feedback !== 'object') return feedback;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(feedback)) {
    if (k === 'instruction' && typeof v === 'string' && STANDING.test(v)) continue;
    out[k] =
      k === 'receipt' && v && typeof v === 'object' ? compactReceipt(v, false) : feedbackFor(v);
  }
  return out;
}
