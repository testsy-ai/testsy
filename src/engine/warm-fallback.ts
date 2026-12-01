/** Warm replay when a saved step no longer fits: the controller takes over that one step, within a budget, and replay resumes. */
import { zodToJsonSchema } from 'zod-to-json-schema';
import { v12DecisionSchema as decisionSchema } from '../protocol/decision.js';
import {
  warmFallbackSchema,
  type ActStep,
  type CaptureStep,
  type VisualCaptureStep,
  resolveSignature,
  routeGuide,
  fallbackHitsSavedElement,
} from '../warm/core.js';
import {
  type TurnContext,
  type Flow,
  type RunBasics,
  type ModelCalls,
  type SiteLog,
  type Observation,
  type Evidence,
  type Verdicts,
  type LoopState,
  type WarmReplay,
  type SurfaceAccess,
} from './context.js';
import { persist } from './audit.js';
import { reverify } from './warm-outcome.js';

export const warmFallbackResponseSchema = zodToJsonSchema(
  decisionSchema.innerType().extend(warmFallbackSchema.shape),
);

// Warm re-try: after the fallback controller has acted once (e.g. dismissed an overlay that covered the
// saved element), re-resolve the saved step before consulting the controller again; if it now resolves
// cleanly the engine replays it deterministically.
export const retrySavedStep = (run: RunBasics & Observation & WarmReplay): Flow => {
  const { warm, warmState, policy, recordChange } = run;
  if (warm && run.warmFallbackStep && warmState.fallbackCallsForStep > 0) {
    const pending = run.warmFallbackStep as ActStep | CaptureStep | VisualCaptureStep;
    // Not for a step whose checkpoint failed: its problem is the page state (e.g. dates), not locating the control, so
    // re-clicking the saved element would only repeat the wrong outcome; the controller must restore the state first.
    const lastReason = warmState.fallbacks.filter((f) => f.step === pending.id).at(-1)?.reason;
    const resolves = (st: ActStep | CaptureStep | VisualCaptureStep, lookahead: boolean) => {
      if (st.kind === 'act')
        return (
          !!st.target &&
          !(st.selection === 'choice' && policy === 'guided') &&
          (!lookahead || st.selection === 'identity') &&
          resolveSignature(run.fullIndex, st.target, st.selection).status === 'unique'
        );
      if (st.kind === 'capture')
        return st.targets.every((t) => {
          let r = resolveSignature(run.fullIndex, t, 'identity');
          if (r.status !== 'unique') r = resolveSignature(run.fullIndex, t, 'position');
          return r.status === 'unique';
        });
      return false;
    };
    if (lastReason !== 'checkpoint-mismatch' && resolves(pending, false)) {
      warmState.fallbacks.push({
        step: pending.id,
        observation: run.view.id,
        reason: 'retry-replayed',
        detail: 'saved control found again',
      });
      recordChange(
        'resumed',
        pending.id,
        {
          at: pending.id,
          note: 'the saved control was found again after the controller acted (e.g. an overlay dismissed)',
        },
        run.view.id,
      );
      run.warmFallbackStep = null;
      warmState.fallbackCallsForStep = 0;
    } else if (lastReason === 'missing' || lastReason === 'ambiguous') {
      // Cold-warm: the saved control was not found and the controller took over; it may have carried the run past the
      // saved step (a search submitted its own way, a product opened). When one of the next saved identity controls is on
      // the current page, the steps in between are done and deterministic replay resumes from there. Only for a control
      // that was not found — a step whose checkpoint failed is a state problem the controller must repair first — and
      // only on controls, never captures (a value's text can match on the wrong page).
      for (
        let j = warmState.cursor + 1;
        j < Math.min(warm.steps.length, warmState.cursor + 4);
        j++
      ) {
        if (warm.steps[j].kind !== 'act' || !resolves(warm.steps[j], true)) continue;
        for (let k = warmState.cursor; k < j; k++)
          warmState.replayed.push({ step: warm.steps[k].id, skipped: 'done-by-controller' });
        warmState.fallbacks.push({
          step: pending.id,
          observation: run.view.id,
          reason: 'resumed',
          detail: 'replay resumed at ' + warm.steps[j].id,
        });
        recordChange(
          'resumed',
          warm.steps[j].id,
          {
            after: pending.id,
            skippedSteps: warm.steps.slice(warmState.cursor, j).map((x) => x.id),
          },
          run.view.id,
        );
        warmState.cursor = j;
        run.warmFallbackStep = null;
        warmState.fallbackCallsForStep = 0;
        break;
      }
    }
  }
};

export const prepareFallbackTurn = async (
  run: RunBasics &
    ModelCalls &
    SiteLog &
    Observation &
    Evidence &
    Verdicts &
    LoopState &
    WarmReplay &
    SurfaceAccess,
  turn: TurnContext,
): Promise<Flow> => {
  const { warmState, policy, siteErrors, recentSiteError, siteErrorCount, warm } = run;
  const { input } = turn;
  if (run.warmFallbackStep) {
    // Budget grows while the fallback keeps changing the page (a step that now opens a drawer or a sub-form needs more
    // actions than the saved one), up to a hard limit; decisions that change nothing use up the base budget.
    let h = 0;
    for (const ch of run.fullIndex
      .map((e) => (e.text || e.name || '') + (e.state ?? []).join(',') + (e.value ?? ''))
      .join('¦'))
      h = (h * 31 + ch.charCodeAt(0)) | 0;
    const sig = run.view.url + '|' + run.fullIndex.length + '|' + h;
    if (
      warmState.fallbackCallsForStep > 0 &&
      warmState.fallbackSig &&
      sig !== warmState.fallbackSig
    )
      warmState.fallbackProgress++;
    warmState.fallbackSig = sig;
    const baseCap =
      ((run.warmFallbackStep as any).selection === 'choice' && policy === 'guided') ||
      warmState.fallbacks.at(-1)?.reason === 'checkpoint-mismatch'
        ? 8
        : 4;
    const fallbackCap = Math.min(12, baseCap + warmState.fallbackProgress);
    if (warmState.fallbackCallsForStep >= fallbackCap) {
      const msg =
        'Warm step ' +
        (run.warmFallbackStep as ActStep | CaptureStep | VisualCaptureStep).id +
        ' could not be completed after ' +
        warmState.fallbackCallsForStep +
        ' fallback decisions (' +
        warmState.fallbackProgress +
        ' changed the page)';
      // The site itself was failing during this step (server error pages): blocked by the site, not an engine error.
      if (siteErrors.length && recentSiteError(fallbackCap + 4)) {
        const e = siteErrors.at(-1)!;
        run.category = 'blocked_by_site';
        run.error =
          '[site-error] ' +
          msg +
          ' while the site returned server errors (' +
          siteErrorCount() +
          '; latest: ' +
          (e.text ?? 'HTTP ' + e.status) +
          ' at ' +
          e.url +
          ')';
        await persist(run);
        return 'break';
      }
      {
        const bot = await run.surface.botChallenge();
        if (bot) {
          run.category = 'blocked_by_site';
          run.error = '[bot-check] ' + msg + ' — ' + bot;
          await persist(run);
          return 'break';
        }
      }
      throw Error(msg);
    }
    warmState.fallbackCallsForStep++;
    warmState.fallbackDecisions++;
    const { visual: _v, expect: _x, anchor: _a, ...stepForModel } = run.warmFallbackStep as any;
    // The saved outcome is history from the passed run; label it so it is never read as the current page's state.
    input.warmStep = {
      ...stepForModel,
      ...(_x
        ? {
            expect: { ..._x, outcome: undefined },
            passedRunShowedAfterThisStep: _x.outcome
              ? 'HISTORY (not the current page; confirm it yourself): ' + _x.outcome
              : undefined,
          }
        : {}),
      policy,
      unresolved: run.feedback?.operation === 'warm-unresolved' ? run.feedback : undefined,
      ...(policy === 'guided' ? { routeGuide: routeGuide(warm!, warmState.cursor) } : {}),
    };
    input.responseSchema = warmFallbackResponseSchema;
  }
};

export const fallbackOutcome = async (
  run: RunBasics &
    ModelCalls &
    SiteLog &
    Observation &
    Evidence &
    Verdicts &
    LoopState &
    WarmReplay &
    SurfaceAccess,
  turn: TurnContext,
): Promise<Flow> => {
  const { policy, warmState, siteErrors, recentSiteError, siteErrorCount } = run;
  if (run.warmFallbackStep) {
    const extra = warmFallbackSchema.safeParse({
      stepStatus: (turn.rawDecision as any)?.stepStatus,
      uiChange: (turn.rawDecision as any)?.uiChange ?? null,
    });
    if (extra.success) {
      const { stepStatus, uiChange } = extra.data;
      const step = run.warmFallbackStep as ActStep | CaptureStep | VisualCaptureStep;
      if (uiChange) {
        if (policy === 'strict') {
          run.category = 'ui_change_failure';
          run.error = 'Strict policy: ' + uiChange + ' (step ' + step.id + ')';
          warmState.uiWarnings.push({ step: step.id, observation: run.view.id, uiChange, policy });
          await persist(run);
          return 'break';
        }
        const known = warmState.uiWarnings.find((w) => w.uiChange === uiChange);
        if (known) known.steps = [...new Set([...(known.steps ?? [known.step]), step.id])];
        else
          warmState.uiWarnings.push({
            step: step.id,
            steps: [step.id],
            observation: run.view.id,
            uiChange,
            policy,
          });
      }
      if (stepStatus === 'blocked') {
        const why =
          'Warm step ' +
          step.id +
          ' blocked: ' +
          (uiChange ?? 'requested functionality not reachable');
        // The site was returning server errors (e.g. a 502 page where the saved step's control should be): blocked by the site.
        if (siteErrors.length && recentSiteError(8)) {
          const e = siteErrors.at(-1)!;
          run.category = 'blocked_by_site';
          run.error =
            '[site-error] ' +
            why +
            ' while the site returned server errors (' +
            siteErrorCount() +
            '; latest: ' +
            (e.text ?? 'HTTP ' + e.status) +
            ' at ' +
            e.url.slice(0, 120) +
            ')';
        } else {
          const bot = await run.surface.botChallenge();
          if (bot) {
            run.category = 'blocked_by_site';
            run.error = '[bot-check] ' + why + ' — ' + bot;
          } else {
            run.category = 'evidence_failure';
            run.error = why;
          }
        }
        await persist(run);
        return 'break';
      }
      if (stepStatus === 'not-needed') {
        if (!(step.kind === 'act' && step.optional) && policy === 'strict') {
          run.category = 'ui_change_failure';
          run.error = 'Strict policy: required step ' + step.id + ' reported not needed';
          await persist(run);
          return 'break';
        }
        warmState.replayed.push({ step: step.id, skipped: 'not-needed' });
        warmState.cursor++;
        run.warmFallbackStep = null;
        run.feedback = { operation: 'warm-step-skipped', step: step.id };
        await persist(run);
        return 'continue';
      }
      // Cursor resync: the fallback controller sometimes completes the saved step but reports in-progress and
      // carries on with later steps itself. If its action targets the very element the saved identity step used,
      // that step is done; the engine resumes deterministic replay from the next step.
      const nb =
        (turn.rawDecision as any)?.next?.type === 'act'
          ? (turn.rawDecision as any).next.browser
          : null;
      const hitEl = nb?.ref ? run.fullIndex.find((e) => e.ref === nb.ref) : undefined;
      const sameElement = fallbackHitsSavedElement(step, hitEl, nb);
      if (stepStatus !== 'done' && sameElement)
        warmState.fallbacks.push({
          step: step.id,
          observation: run.view.id,
          reason: 'resync',
          detail: 'fallback acted on the saved element; step treated as done',
        });
      if (stepStatus === 'done' || sameElement) {
        // A step handed over because its checkpoint failed is only done when the page shows the saved values: check after
        // the controller's action has run (below), and re-open the step if they are still missing.
        if (
          step.kind === 'act' &&
          warmState.fallbacks.filter((f) => f.step === step.id).at(-1)?.reason ===
            'checkpoint-mismatch'
        )
          run.verifyAfterAct = { step: step as ActStep, cursorAt: warmState.cursor };
        warmState.cursor++;
        run.warmFallbackStep = null;
        turn.fallbackJustCompleted = true;
      }
    }
  }
};

// A fallback controller that completes its step and then says "finish" has only finished ITS step: saved steps remain,
// so replay resumes instead of ending the run (a run once spent ~50 verifier calls on premature finishes).
export const resumeReplayOnFinish = async (
  run: RunBasics &
    ModelCalls &
    Observation &
    Evidence &
    Verdicts &
    LoopState &
    WarmReplay &
    SurfaceAccess,
  turn: TurnContext,
): Promise<Flow> => {
  const { warm, warmState } = run;
  if (
    warm &&
    turn.decision.next.type === 'finish' &&
    turn.fallbackJustCompleted &&
    warmState.cursor < warm.steps.length
  ) {
    warmState.fallbacks.push({
      step: warm.steps[warmState.cursor - 1]?.id ?? '',
      observation: run.view.id,
      reason: 'finish-resumed',
      detail: 'fallback reported its step done with finish; replay resumes',
    });
    if (await reverify(run)) {
      await persist(run);
      return 'continue';
    }
    run.feedback = {
      operation: 'warm-resume',
      instruction: 'Your step is done; the engine resumes the saved route.',
    };
    await persist(run);
    return 'continue';
  }
};
