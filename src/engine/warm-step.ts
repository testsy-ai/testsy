/** Warm replay, one saved step per turn: find the saved control again, act, and check the page against the checkpoint. */
import { type V12WarmLock } from '../warm/lock.js';
import { type DriftVerdict, classifyDrift, resolveSignature } from '../warm/core.js';
import { join } from 'node:path';
import { persist } from './audit.js';
import { fatal } from './warm-visual.js';
import {
  type Flow,
  type RunBasics,
  type ModelCalls,
  type RunEnvironment,
  type Observation,
  type Evidence,
  type Verdicts,
  type Actors,
  type LoopState,
  type WarmReplay,
  type SurfaceAccess,
} from './context.js';
import { replayActStep } from './warm-step-control.js';
import { replayPointStep, replayVisualCapture } from './warm-step-screen.js';

/** Warm replay: fallback reasons that mean the saved step no longer matches the site, and how many distinct diverged
 * steps make the lock stale. Handing the rest of the run to the controller at that point (QA_WARM_HANDOVER_STEPS=N)
 * is off by default: on a redesigned page it cost more calls than finishing the replay step by step
 * (docs/warm-cost-guard-2026-10-09.md); the saving comes from refreshing a stale lock with a cold run instead. */
export const DIVERGED = new Set([
  'missing',
  'ambiguous',
  'blocked',
  'checkpoint-mismatch',
  'capture-unresolved',
  'Replayed action failed to dispatch',
  'vision-anchor-missing',
  'vision-anchor-offscreen',
]);

/** Replay health of a warm run: stale = the lock no longer matches the site well; the control plane then refreshes it. */
export function divergedStepsOf(fallbacks: any[]): string[] {
  // A step the controller only had to uncover (an overlay dismissed, then the saved control replayed) is not diverged.
  const retried = new Set(
    fallbacks.filter((f: any) => f.reason === 'retry-replayed').map((f: any) => f.step),
  );
  return [
    ...new Set(
      fallbacks
        .filter((f: any) => DIVERGED.has(f.reason) && !retried.has(f.step))
        .map((f: any) => f.step),
    ),
  ];
}
const handover = (
  diverged: (extra: string) => any[],
  step: V12WarmLock['steps'][number],
  run: RunBasics & Observation & LoopState & WarmReplay,
  reason: string,
) => {
  const steps = diverged(step.id),
    at = Number(process.env.QA_WARM_HANDOVER_STEPS || 0);
  if (
    run.policy === 'strict' ||
    !(at > 0) ||
    steps.length < at ||
    run.warm!.steps.length - run.warmState.cursor < 2
  )
    return false;
  run.warmState.handover = {
    atStep: step.id,
    cursor: run.warmState.cursor,
    divergedSteps: steps,
    at: new Date().toISOString(),
  };
  run.warmState.fallbacks.push({
    step: step.id,
    observation: run.view.id,
    reason: 'handover',
    detail: { trigger: reason, divergedSteps: steps },
  });
  const remaining = run
    .warm!.steps.slice(run.warmState.cursor)
    .map((x: any) =>
      x.kind === 'act'
        ? x.id + ': ' + String(x.intent?.description ?? '').slice(0, 120)
        : x.id + ': capture ' + String(x.name ?? '').slice(0, 80),
    );
  run.warmState.cursor = run.warm!.steps.length;
  run.warmFallbackStep = null;
  run.feedback = {
    operation: 'warm-handover',
    divergedSteps: steps,
    remainingSavedSteps: remaining.slice(0, 20),
    instruction:
      'The saved route no longer matches this site (' +
      steps.length +
      ' saved steps had to be redone). Replay has stopped. Complete the remaining requirements yourself from the current page, as in a cold run (the remaining saved steps are only a hint of what the passed run did), capture what the request asks for, then finish.',
  };
  return true;
};

const abandon = (
  run: RunBasics & Observation & Verdicts & WarmReplay,
  drift: () => DriftVerdict,
  step: V12WarmLock['steps'][number],
  reason: string,
) => {
  if (run.policy === 'strict' || process.env.QA_WARM_ABANDON === '0') return false;
  const d = drift();
  if (!d.reasons.some((r) => /longer than the cold run/.test(r))) return false;
  run.warmState.abandoned = {
    atStep: step.id,
    trigger: reason,
    drift: d,
    at: new Date().toISOString(),
  };
  run.recordChange('abandoned', step.id, { why: reason, pageChange: d.reasons }, run.view.id);
  run.warmState.fallbacks.push({
    step: step.id,
    observation: run.view.id,
    reason: 'abandoned',
    detail: { trigger: reason, reasons: d.reasons, neighbours: d.neighbours },
  });
  run.category = 'lock_stale';
  run.error =
    '[lock-stale] The saved path no longer matches the site at step ' +
    step.id +
    ' (' +
    reason +
    '): ' +
    d.reasons.join('; ') +
    '. Replay stopped after ' +
    Math.round(d.elapsedMs / 1000) +
    ' s; the test runs cold and records a fresh path.';
  return true;
};

const unresolved = (
  lastDrift: DriftVerdict | null,
  run: RunBasics & Observation & Verdicts & LoopState & WarmReplay,
  drift: () => DriftVerdict,
  step: V12WarmLock['steps'][number],
  diverged: (extra: string) => any[],
  reason: string,
  detail: any,
) => {
  if (
    DIVERGED.has(reason) &&
    (abandon(run, drift, step, reason) || handover(diverged, step, run, reason))
  )
    return;
  if (DIVERGED.has(reason)) {
    const d =
      lastDrift && lastDrift.elapsedMs > Date.now() - run.started - 5000 ? lastDrift : drift();
    run.recordChange(
      'controller',
      step.id,
      {
        why: reason,
        detail:
          typeof detail === 'string'
            ? detail
            : (detail?.basis ?? detail?.reason ?? detail?.expected ?? null),
        pageChange: d.reasons,
        intent: (step as any).intent?.description ?? (step as any).name ?? null,
      },
      run.view.id,
    );
  }
  run.warmFallbackStep = step;
  run.warmState.fallbackCallsForStep = 0;
  run.warmState.fallbackProgress = 0;
  run.warmState.fallbackSig = '';
  run.warmState.fallbacks.push({ step: step.id, observation: run.view.id, reason, detail });
  run.feedback = { operation: 'warm-unresolved', step: step.id, reason, detail };
};

export const replayWarmStep = async (
  run: RunBasics &
    ModelCalls &
    RunEnvironment &
    Observation &
    Evidence &
    Verdicts &
    Actors &
    LoopState &
    WarmReplay &
    SurfaceAccess,
): Promise<Flow> => {
  const { warm, warmState, policy, started, recordChange, inViewport, out, ask } = run;
  if (warm && !run.warmFallbackStep && warmState.cursor < warm.steps.length) {
    const step = warm.steps[warmState.cursor];
    {
      // the saved step ran as another actor → switch first (its tab/context opens at its start URL on first use)
      const want = warm.v12?.stepActors[step.id];
      const idx = want ? run.actors.findIndex((a) => a.name === want) : -1;
      if (idx >= 0 && idx !== run.active) {
        await run.surface.switchActor(idx, 'warm replay: step ' + step.id + ' belongs to ' + want);
        await persist(run);
      }
    }
    // Divergence handover: once several saved steps no longer match the site (a changed listing, a redesigned flow),
    // replaying the rest step by step costs more than a cold run. Stop replaying and let the controller finish the
    // remaining requirements from the current page; the lock is reported stale so the next run refreshes it cold.
    const diverged = (extra: string) => [
      ...new Set([
        ...warmState.fallbacks.filter((f) => DIVERGED.has(f.reason)).map((f) => f.step),
        extra,
      ]),
    ];
    // Subtle or big change? Subtle (an overlay, a renamed label, one moved control) goes to the one-step fallback below;
    // big (a different page, most saved controls gone, a second diverged step, or already slower than cold) ends the
    // replay now: the test runs cold instead, which also records a fresh lock. No model call either way.
    // What changed on the page, from the DOM alone (no model call): recorded with every takeover; the time bound alone
    // ends the replay (cold restart) — every other change is handled in place: the controller continues from here
    // ("cold from there") and replay resumes when the next saved steps are found again.
    let lastDrift: DriftVerdict | null = null;
    const drift = () =>
      (lastDrift = classifyDrift(
        warm,
        warmState.cursor,
        run.view.url,
        (t, sel) => resolveSignature(run.fullIndex, t, sel),
        [...new Set([...divergedStepsOf(warmState.fallbacks), step.id])],
        Date.now() - started,
      ));
    if (step.kind === 'act' && step.selection === 'choice' && policy === 'guided') {
      // Guided warm: inventory may differ, so a qualifying pick is re-decided against the request, never replayed.
      unresolved(lastDrift, run, drift, step, diverged, 'choice-redecide', {
        historical: { text: step.target?.text, name: step.target?.name },
        instruction: 'Choose afresh on the current page',
      });
    } else if (
      step.kind === 'act' &&
      !step.target &&
      (step.anchor || step.action.type === 'type_text')
    ) {
      // Coordinate/vision step: replay at the same spot of the same host. A canvas click still gets the pre-click
      // target check inside executeAction, so a moved or different target is never clicked; anything that does not
      // resolve or dispatch goes to the fallback controller with the saved intent.
      {
        const r = await replayPointStep(
          run,
          step,
          (a0, a1) => unresolved(lastDrift, run, drift, step, diverged, a0, a1),
          inViewport,
          warmState,
        );
        if (r) return r.done;
      }
    } else if (step.kind === 'vcapture') {
      // Screenshot reading: re-read the same region of the same host afresh (no historical value shown).
      {
        const r = await replayVisualCapture(run, step, out, ask, warmState, (a0, a1) =>
          unresolved(lastDrift, run, drift, step, diverged, a0, a1),
        );
        if (r) return r.done;
      }
    } else if (step.kind === 'act') {
      {
        const r = await replayActStep(
          run,
          step,
          warmState,
          recordChange,
          (a0) => abandon(run, drift, step, a0),
          (a0, a1) => unresolved(lastDrift, run, drift, step, diverged, a0, a1),
        );
        if (r) return r.done;
      }
    } else {
      const refs: string[] = [];
      let failure: string | undefined;
      for (const t of step.targets) {
        let r = resolveSignature(run.fullIndex, t, 'identity');
        if (r.status !== 'unique') r = resolveSignature(run.fullIndex, t, 'position');
        if (r.status !== 'unique') {
          failure = r.status + ': ' + r.basis;
          break;
        }
        refs.push(r.element.ref);
      }
      if (!failure) {
        try {
          const { saved, view: v } = await run.surface.capture(
            [
              {
                refs,
                name: step.name,
                requirements: step.requirements,
                kind: step.captureKind,
                subject: step.subject,
                property: step.property,
                context: step.context,
                originActionId: null,
                ...(step.sourceCaptureIds ? { sourceCaptureIds: step.sourceCaptureIds } : {}),
              },
            ],
            run.view,
          );
          run.view = v;
          for (const c of saved) (c as any).warm = { step: step.id };
          warmState.replayed.push({ step: step.id, captures: saved.map((c) => c.id) });
          warmState.cursor++;
          ({ view: run.view, observation: run.observation } = await run.surface.observe());
          await persist(run);
          return 'continue';
        } catch (e) {
          if (fatal(e)) throw e;
          failure = 'capture rejected: ' + String(e);
        }
      }
      unresolved(lastDrift, run, drift, step, diverged, 'capture-unresolved', failure);
    }
  }
};
