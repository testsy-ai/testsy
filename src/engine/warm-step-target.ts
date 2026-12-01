/** Replaying a saved step on a control once the control is found again: act on it, then check the page against the checkpoint. */
import { type ActStep, resolveSignature, type Resolution } from '../warm/core.js';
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
import { checkpointDiff } from './checkpoint.js';
import { persist } from './audit.js';

/** What replaying one saved control step shares between its parts. */
export interface ActReplay {
  resolution: Resolution | null;
}

export const replayOnTarget = async (
  step: ActStep,
  run: RunBasics & ModelCalls & Observation & Evidence & Verdicts & SurfaceAccess,
  warmState: WarmReplay['warmState'],
  unresolved: (reason: string, detail: any) => void,
  replay: ActReplay,
  needsTarget: boolean,
): Promise<{ done: { done: Flow } | undefined } | undefined> => {
  const ref =
    replay.resolution && replay.resolution.status === 'unique'
      ? replay.resolution.element.ref
      : null;
  // A toggle (checkbox/switch filter) whose saved result is already on the page — applied earlier by a fallback, or
  // remembered by the site — must not be clicked again: the click would switch it OFF.
  const toggle =
    step.action.type === 'click' &&
    !!step.target &&
    (/^(checkbox|switch)$/.test(step.target.role ?? '') || step.target.sig?.type === 'checkbox');
  if (
    toggle &&
    ref &&
    (Object.keys(step.expect?.params ?? {}).length ||
      Object.keys(step.expect?.state ?? {}).length) &&
    !(await checkpointDiff(
      run,
      { ...step, expect: { ...step.expect, navigated: false } } as ActStep,
      { receipt: { navigated: true }, resolvedRef: ref },
    ))
  ) {
    warmState.replayed.push({ step: step.id, skipped: 'already-applied' });
    warmState.cursor++;
    await persist(run);
    return { done: { done: 'continue' } };
  }
  let browser: any = { ...step.action, ...(ref ? { ref } : {}) };
  if (browser.type === 'drag_ref' && browser.to) {
    const to = { ...browser.to };
    let missing: string | undefined;
    for (const [sigKey, refKey] of [
      ['refSig', 'ref'],
      ['trackSig', 'track'],
    ] as const) {
      const sig = to[sigKey];
      if (!sig) continue;
      let r = resolveSignature(run.fullIndex, sig, 'identity');
      if (r.status !== 'unique') r = resolveSignature(run.fullIndex, sig, 'position');
      if (r.status === 'unique') to[refKey] = r.element.ref;
      else {
        missing =
          (refKey === 'ref' ? 'drop target' : 'slider track') + ' ' + r.status + ': ' + r.basis;
        break;
      }
    }
    if (missing) {
      unresolved('missing', {
        basis: missing,
        hint:
          'The saved drag could not find its ' +
          (missing.startsWith('drop') ? 'drop target' : 'slider track') +
          ' on this page. Redo the drag with drag_ref from the current observation.',
      });
      return { done: { done: 'continue' } };
    }
    browser.to = to;
  }
  const op = {
    type: 'act',
    browser,
    requirements: step.requirements,
    fact: step.intent,
    checkpoint: step.checkpoint,
  };
  let executed = await run.surface.act(op, run.view);
  executed.warm = {
    step: step.id,
    selection: step.selection,
    basis: replay.resolution?.status === 'unique' ? replay.resolution.basis : 'no-element-action',
  };
  ({ view: run.view, observation: run.observation } = await run.surface.observe());
  await persist(run);
  // The element re-rendered between matching and the click: match it again once on the fresh page and retry.
  if (
    executed.status === 'failed' &&
    needsTarget &&
    /not attached|Stale or unknown ref|detached/i.test(String(executed.error))
  ) {
    const again = resolveSignature(run.fullIndex, step.target!, step.selection);
    if (again.status === 'unique') {
      executed = await run.surface.act(
        { ...op, browser: { ...step.action, ref: again.element.ref } },
        run.view,
      );
      executed.warm = {
        step: step.id,
        selection: step.selection,
        basis: again.basis,
        retry: 're-resolved after detach',
      };
      ({ view: run.view, observation: run.observation } = await run.surface.observe());
      await persist(run);
    }
  }
  if (executed.status === 'failed') {
    unresolved('Replayed action failed to dispatch', executed.receipt);
    return { done: { done: 'continue' } };
  }
  // Replay checkpoint: the saved step recorded what it achieved in the passed cold run (URL parameters it set,
  // the control's state afterwards). Choice/position picks legitimately differ, so only identity and
  // not-applicable steps are checked. Idempotent inputs (fill/select) are retried once; otherwise the fallback
  // controller completes the step with the expected values in hand.
  let diff =
    step.selection === 'choice' || step.selection === 'position'
      ? null
      : await checkpointDiff(run, step, executed);
  if (diff && ['fill', 'select'].includes(String(step.action.type)) && executed.resolvedRef) {
    const redo = await run.surface.act(
      { ...op, browser: { ...step.action, ref: executed.resolvedRef } },
      run.view,
    );
    redo.warm = { step: step.id, selection: step.selection, basis: 'checkpoint retry' };
    ({ view: run.view, observation: run.observation } = await run.surface.observe());
    await persist(run);
    diff = redo.status === 'failed' ? diff : await checkpointDiff(run, step, redo);
    if (redo.status !== 'failed') executed = redo;
  }
  warmState.replayed.push({
    step: step.id,
    action: executed.id,
    basis: executed.warm.basis,
    navigated: executed.receipt?.navigated,
    expectedNavigated: step.expect.navigated,
    ...(diff
      ? { checkpoint: 'mismatch' }
      : step.expect.params || step.expect.state
        ? { checkpoint: 'ok' }
        : {}),
  });
  if (diff) {
    warmState.checkpointMisses++;
    unresolved('checkpoint-mismatch', {
      expected: diff.expected,
      actual: diff.actual,
      savedOutcome: step.expect.outcome
        ? 'HISTORY from the passed run (not the current page): ' + step.expect.outcome
        : undefined,
      instruction:
        "The replayed action ran but the page does not show what this step achieved in the passed run. Bring the page to the expected values through the site's own controls (for example re-select a date or option and re-submit), then report stepStatus done.",
    });
    return { done: { done: 'continue' } };
  }
  warmState.cursor++;
  return { done: { done: 'continue' } };
};
