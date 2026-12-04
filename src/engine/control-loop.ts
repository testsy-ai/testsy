/** The control loop: each turn observes, asks the controller for the next step, checks it, and carries it out, until the run finishes or is stopped. */
import { runStepStages } from './steps.js';
import {
  type TurnContext,
  type RunBasics,
  type ModelCalls,
  type RunEnvironment,
  type SiteLog,
  type Services,
  type RunFiles,
  type Observation,
  type Evidence,
  type Verdicts,
  type Actors,
  type LoopState,
  type WarmReplay,
  type RunReport,
  type RunSetup,
  type SurfaceAccess,
} from './context.js';
import {
  retrySavedStep,
  prepareFallbackTurn,
  fallbackOutcome,
  resumeReplayOnFinish,
} from './warm-fallback.js';
import { replayWarmStep } from './warm-step.js';
import { warmFinish } from './warm-outcome.js';
import { persist, startEarlyAudit } from './audit.js';
import { needsVision } from '../data/observation.js';
import { stallGuard, checkRequirementIds, loadingClaim, loopDetection } from './turn-guards.js';
import { readyWork } from './actors.js';
import { controllerInput } from './turn-input.js';
import { WARM_FALLBACK_PROMPT } from '../warm/core.js';
import {
  v12ControlPrompt,
  roleOf,
  v12DecisionSchema as decisionSchema,
} from '../protocol/decision.js';
import { actDecisionSchema, expandActDecision, ACT_MODE_PROMPT } from './act-decision.js';
import { conversationFor } from './conversation.js';
import { observationFor, feedbackFor, ACT_TRANSCRIPT_NOTE } from './act-transcript.js';
import { splitTurn, turnText } from '../model/run-model.js';

export const controlLoop = async (
  run: RunBasics &
    ModelCalls &
    RunEnvironment &
    SiteLog &
    Services &
    RunFiles &
    Observation &
    Evidence &
    Verdicts &
    Actors &
    LoopState &
    WarmReplay &
    RunReport &
    RunSetup &
    SurfaceAccess,
) => {
  for (;;) {
    const turn = {} as TurnContext;

    run.guard();
    if (run.warmState.abandoned) break; // lock stale: the run ends here and continues cold (v12-auto / control plane)
    retrySavedStep(run);
    {
      const flow = await replayWarmStep(run);
      if (flow === 'continue') continue;
    }
    if (
      run.warm &&
      !run.warmFallbackStep &&
      run.warmState.cursor >= run.warm.steps.length &&
      run.finishes === 0 &&
      !run.warmState.handover
    ) {
      const outcome = await warmFinish(run);
      await persist(run);
      if (outcome === 'break') break;
    }
    // Hybrid rule: DOM-first while progress is being made; vision joins automatically when the
    // page is canvas-dominant, when the controller stalls (two turns without a browser action or
    // capture), when a search found nothing, or when the last dispatch failed.
    const stalled =
      run.idleTurns >= 2 ||
      (run.feedback?.operation === 'find' && !run.feedback.strongMatches) ||
      run.feedback?.operation === 'find-refused' ||
      (run.lastAct()?.status === 'failed' && run.lastAct()?.after === run.view.id);
    run.visionActive =
      run.request.vision === 'always' ||
      (run.request.vision === 'auto' && (needsVision(run.observation) || stalled)) ||
      // A turn that shows the controller the screenshot it asked for accepts actions on what it shows (controls in a
      // cross-origin frame, drawn on a canvas or shown as images are only there).
      (run.request.vision !== 'never' && (run.actLook || run.screenshotRequested));
    turn.visionReason =
      run.request.vision === 'always'
        ? 'always'
        : needsVision(run.observation)
          ? 'canvas-dominant or near-empty page'
          : stalled
            ? 'stalled: no progress, failed search or failed dispatch'
            : run.actLook
              ? 'the step asked to stop without having seen the page'
              : run.screenshotRequested && run.request.vision !== 'never'
                ? 'the controller asked to see the page'
                : null;
    turn.includeImage =
      run.visionActive ||
      run.request.screenshotPolicy === 'always' ||
      run.screenshotRequested ||
      run.observation.elements.length < 4;
    if (run.visionActive) run.visionTurns++;
    // Journal memory: stable content (system prompt, request, checklist) leads; each turn adds the current observation
    // and the engine's feedback. Snapshots history already carries (recentActions, visitedUrls) are not re-sent;
    // captures/checks shrink to one line each.
    // Site instability: three server-error occurrences end the run as blocked by the site (not a test failure).
    if (run.siteErrorCount() >= 3) {
      const e = run.siteErrors.at(-1)!;
      run.category = 'blocked_by_site';
      run.error =
        '[site-error] The site returned server errors ' +
        run.siteErrorCount() +
        ' times (latest: ' +
        (e.text ?? 'HTTP ' + e.status) +
        ' at ' +
        e.url +
        ')';
      break;
    }
    {
      const flow = stallGuard(run);
      if (flow === 'break') break;
    }
    run.decisionsCount++;
    if (run.actors.length > 1 && readyWork(run, run.actors[run.active]).length === 0) {
      const other = run.nextActor(run.active);
      if (other >= 0) {
        await run.surface.switchActor(other, 'no ready work for ' + run.actors[run.active].name);
        await persist(run);
      }
    } // V12
    turn.input = controllerInput(run, turn);
    {
      const flow = await prepareFallbackTurn(run, turn);
      if (flow === 'break') break;
    }
    if (run.warmFallbackStep) {
      turn.input.mode = 'warm-fallback';
      turn.input.modeInstructions = WARM_FALLBACK_PROMPT;
    }
    {
      const {
        conversation: _c,
        originalRequest: _o,
        checklist: _k,
        suppliedFiles: _f,
        responseSchema: _r,
        modeInstructions: _m,
        ...turnInput
      } = turn.input;
      // agent.act keeps a growing transcript the prompt cache can hold, with the page sent as its changes
      // (src/engine/act-transcript.ts); a proof run keeps its journal memory.
      if (run.request.mode === 'act' && !run.warmFallbackStep) {
        turn.input.observation = observationFor(run.actTranscript.last, run.observation);
        turn.input.feedback = feedbackFor(turn.input.feedback);
        turn.input.conversation = {
          transcript: run.actTranscript.pairs,
          note: ACT_TRANSCRIPT_NOTE,
        };
      } else
        turn.input.conversation = conversationFor(run.controllerTurns, {
          observation: run.view.id,
          user: turnInput,
        });
    }
    const controlPrompt = v12ControlPrompt({
      touch: !!run.device.touch,
      gestures: run.gesturesNeeded,
      visionActive: !!run.visionActive,
      services: run.services.catalog.length > 0,
      actors: run.actors.length > 1,
      role:
        run.actors.length > 1
          ? roleOf(run.actors[run.active].role, run.actors[run.active].name)
          : 'tester',
      ...(run.request.mode === 'act' ? { act: ACT_MODE_PROMPT } : {}),
    }); // compact, per turn
    run.promptStats.push({
      turn: run.decisionsCount,
      actor: run.actors.length > 1 ? run.actors[run.active].name : null,
      promptChars: controlPrompt.length,
      inputChars: JSON.stringify(turn.input).length,
      vision: !!run.visionActive,
      recovery: run.recoveryMode,
    });
    if (!run.recoveryMode && !run.warmFallbackStep) startEarlyAudit(run, run.view); // judged while this decision is in flight
    try {
      turn.rawDecision = await run.ask(
        controlPrompt,
        turn.input,
        run.warmFallbackStep ? 'decide' : run.recoveryMode ? 'recover' : 'decide',
        turn.includeImage ? [{ id: run.view.id, path: run.view.screenshot }] : [],
      );
    } catch (e) {
      // A cut-off controller response (degenerate repetition even after the larger retry) executed nothing: ask again
      // with that said, at most twice per run, instead of ending the test as an engine failure.
      if (!/Model output incomplete/.test(String(e)) || run.incompleteDecisions >= 2) throw e;
      run.incompleteDecisions++;
      run.feedback = {
        operation: 'decision',
        error: 'Your previous response was cut off and nothing was executed.',
        instruction: 'Reply with ONE short decision; keep every text field to one sentence.',
      };
      continue;
    }
    if (turn.input.conversation?.transcript) {
      // The turn exactly as the model was sent it, and its reply: the next turn's prefix.
      const { conversation: _t, responseSchema: _s, ...wire } = turn.input;
      run.actTranscript.pairs.push({
        user: turnText(splitTurn(wire).turn),
        assistant: JSON.stringify(turn.rawDecision),
      });
      run.actTranscript.first ??= run.observation;
      run.actTranscript.last = run.observation;
    }
    {
      const {
        conversation: _c,
        originalRequest: _o,
        checklist: _k,
        suppliedFiles: _f,
        responseSchema: _r,
        modeInstructions: _m,
        ...turnInput
      } = turn.input;
      run.controllerTurns.push({
        observation: run.view.id,
        user: turnInput,
        assistant: turn.rawDecision,
      });
    }
    run.screenshotRequested = false;
    if (turn.includeImage) run.imagesSent++;
    turn.fallbackJustCompleted = false;
    {
      const flow = await fallbackOutcome(run, turn);
      if (flow === 'continue') continue;
      if (flow === 'break') break;
    }
    const {
      stepStatus: _s,
      uiChange: _u,
      ...rawBody
    } = (turn.rawDecision && typeof turn.rawDecision === 'object' ? turn.rawDecision : {}) as any;
    // act mode answers in the lean format; the engine expands it into the decision it runs.
    const lean =
      run.request.mode === 'act' && !run.warmFallbackStep
        ? actDecisionSchema.safeParse(rawBody)
        : null;
    const decisionBody = lean?.success ? expandActDecision(lean.data, run) : rawBody;
    run.actClaim =
      lean?.success && lean.data.next.type === 'finish' ? (lean.data.next.parts ?? null) : null;
    // The controller's own narrative (state/goal) is not evidence and drives no browser action; the
    // provider cannot enforce maxLength, so over-long narrative is clipped instead of discarding a
    // valid decision (a benchmark run lost its finish three times on goal.evidence > 400 chars).
    const clipped: string[] = [];
    for (const [obj, key, max] of [
      ['state', 'page', 250],
      ['state', 'subject', 250],
      ['state', 'phase', 250],
      ['state', 'effectEvidence', 500],
      ['goal', 'goal', 250],
      ['goal', 'evidence', 400],
    ] as const) {
      const o = decisionBody?.[obj];
      if (o && typeof o[key] === 'string' && o[key].length > max) {
        o[key] = o[key].slice(0, max - 1) + '…';
        clipped.push(obj + '.' + key);
      }
    }
    turn.parsed = lean && !lean.success ? (lean as any) : decisionSchema.safeParse(decisionBody);
    if (!turn.parsed.success) {
      run.consecutiveInvalid++;
      run.feedback = {
        invalidDecision: turn.parsed.error.issues
          .map((i) => i.path.join('.') + ': ' + i.message)
          .slice(0, 8),
        instruction:
          'Return a valid decision for the CURRENT observation. Refs must come from observation.elements.',
      };
      run.decisions.push({ observation: run.view.id, raw: turn.rawDecision, invalid: true });
      await persist(run);
      if (run.consecutiveInvalid >= 3)
        throw Error('Three consecutive invalid controller decisions');
      continue;
    }
    {
      const flow = await checkRequirementIds(run, turn);
      if (flow === 'continue') continue;
    }
    run.consecutiveInvalid = 0;
    turn.decision = turn.parsed.data;
    run.decisions.push({
      observation: run.view.id,
      mode: run.recoveryMode ? 'recovery' : 'normal',
      decision: turn.decision,
      ...(clipped.length ? { clippedNarrative: clipped } : {}),
    });
    run.recoveryMode = false;
    const previous = run.lastAct();
    if (previous && previous.op === 'act' && !previous.effect)
      previous.effect = {
        observation: run.view.id,
        assessment: turn.decision.state.previousActionEffect,
        evidence: turn.decision.state.effectEvidence,
      };
    {
      const flow = await resumeReplayOnFinish(run, turn);
      if (flow === 'continue') continue;
    }
    run.loadingAssessment = null;
    {
      const flow = await loadingClaim(run, turn);
      if (flow === 'continue') continue;
    }
    {
      const flow = await loopDetection(run, turn);
      if (flow === 'continue') continue;
    }
    turn.next = turn.decision.next;
    const flow = await runStepStages(run, turn);
    if (flow === 'continue') continue;
    if (flow === 'break') break;
  }
};
