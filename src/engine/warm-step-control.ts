/** Replaying a saved step on a control: find the control again, act on it, and check the page against the checkpoint. */
import {
  type Flow,
  type RunBasics,
  type ModelCalls,
  type Observation,
  type Evidence,
  type Verdicts,
  type WarmReplay,
  type SurfaceAccess,
} from './context.js';
import { type ActStep, resolveSignature, type Resolution } from '../warm/core.js';
import { persist } from './audit.js';
import { visualHeal, visualLocate } from './warm-visual.js';
import { replayOnTarget, type ActReplay } from './warm-step-target.js';

export const replayActStep = async (
  run: RunBasics & ModelCalls & Observation & Evidence & Verdicts & SurfaceAccess,
  step: ActStep,
  warmState: WarmReplay['warmState'],
  recordChange: (kind: string, step: string, detail: any, observation?: string) => void,
  abandon: (reason: string) => boolean,
  unresolved: (reason: string, detail: any) => void,
): Promise<{ done: Flow } | undefined> => {
  const replay = {} as ActReplay;
  const needsTarget = !!step.target;
  replay.resolution = needsTarget
    ? resolveSignature(run.fullIndex, step.target!, step.selection)
    : null;
  // An optional saved step (a cookie banner, a promo close) whose control is not on the page this time is simply not
  // needed: skipped without a model call, recorded as a change.
  if (replay.resolution && replay.resolution.status !== 'unique' && step.optional) {
    warmState.replayed.push({ step: step.id, skipped: 'optional-missing' });
    recordChange(
      'optional-skipped',
      step.id,
      { basis: replay.resolution.basis, intent: step.intent?.description ?? null },
      run.view.id,
    );
    warmState.cursor++;
    await persist(run);
    return { done: 'continue' };
  }
  // Out of time (the replay already took longer than the cold run): settled here, before any vision call.
  if (
    replay.resolution &&
    (replay.resolution.status === 'missing' || replay.resolution.status === 'ambiguous') &&
    abandon(replay.resolution.status)
  ) {
    warmState.fallbacks.at(-1)!.detail.basis = replay.resolution.basis;
    return { done: 'continue' };
  }
  const unresolvedBefore: string | undefined = replay.resolution?.status;
  // Vision self-heal: nothing reached the match threshold but near candidates exist; compare the saved look of the
  // control with crops of the candidates. Only a single, high-confidence answer is accepted.
  if (
    replay.resolution &&
    replay.resolution.status === 'missing' &&
    replay.resolution.near?.length &&
    step.visual &&
    step.selection !== 'choice'
  ) {
    const healed = await visualHeal(run, step, replay.resolution.near);
    if (healed) replay.resolution = healed;
  }
  // Equal matches (the same label listed twice) are settled the same way: the saved look picks one, or the controller decides.
  else if (
    replay.resolution &&
    replay.resolution.status === 'ambiguous' &&
    step.visual &&
    step.selection !== 'choice'
  ) {
    const healed = await visualHeal(run, step, replay.resolution.candidates.slice(0, 3));
    if (healed) replay.resolution = healed;
  }
  // Still nothing: look at the whole screen.
  if (
    replay.resolution &&
    (replay.resolution.status === 'missing' || replay.resolution.status === 'ambiguous') &&
    step.visual &&
    step.selection !== 'choice'
  ) {
    const located = await visualLocate(run, step);
    if (located) replay.resolution = located;
  }
  // Covered match: bring it to the centre of the viewport (sticky headers/footers cover edges) and re-test; if it is
  // still covered, use a visible same-label copy of the control (a sticky-footer "Add to Cart" mirrors the main one).
  if (replay.resolution && replay.resolution.status === 'blocked' && step.target) {
    const uncovered = await run.surface.uncover(replay.resolution.element, step.target);
    if (uncovered) replay.resolution = uncovered;
  }
  // One call healed it (the control moved, was renamed or re-styled, or was covered): replay continues.
  if (
    replay.resolution &&
    unresolvedBefore &&
    unresolvedBefore !== 'unique' &&
    (replay.resolution as Resolution).status === 'unique'
  )
    recordChange(
      'healed',
      step.id,
      {
        from: unresolvedBefore,
        basis: (replay.resolution as any).basis,
        intent: step.intent?.description ?? null,
      },
      run.view.id,
    );
  if (!needsTarget || replay.resolution!.status === 'unique') {
    {
      const r = await replayOnTarget(step, run, warmState, unresolved, replay, needsTarget);
      if (r) return r.done;
    }
  }
  unresolved(
    replay.resolution!.status,
    replay.resolution!.status === 'ambiguous'
      ? replay.resolution!.candidates.map((c) => ({ ref: c.ref, text: c.text, name: c.name }))
      : replay.resolution!.status === 'missing'
        ? {
            basis: replay.resolution!.basis,
            hint:
              'The saved control was not matched on this page. It may be absent on this visit, inside a collapsed section or "show all" list, or rendered differently. Use find with its label' +
              (step.target?.name || step.target?.text
                ? ' ("' +
                  String(step.target!.name || step.target!.text)
                    .replace(/\s*\d[\d,.]*\s*/g, ' ')
                    .trim()
                    .slice(0, 60) +
                  '")'
                : '') +
              " before concluding it is missing; complete the step's intent another way only if the request allows.",
          }
        : replay.resolution!.basis,
  );
};
