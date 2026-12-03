/** Warm replay: checking that a replayed run still shows what the passed run showed, and finishing it. */
import { type View } from '../evidence/evidence.js';
import {
  type RunBasics,
  type ModelCalls,
  type Services,
  type RunFiles,
  type Observation,
  type Evidence,
  type Verdicts,
  type LoopState,
  type WarmReplay,
  type SurfaceAccess,
} from './context.js';
import { openAIRedact } from '../common/redact.js';
import { reviewFinalConsistency } from '../evidence/consistency.js';
import { audit, persist } from './audit.js';
import { fatal } from './warm-visual.js';
import { checkpointDiff } from './checkpoint.js';

export const mismatchOutcome = async (
  run: Evidence & Verdicts & LoopState,
  view: View,
): Promise<'none' | 'reproduce' | 'fail' | 'intermittent'> => {
  await run.awaitEarlyAudit();
  const mism = [...run.checks.values()].filter((c) => c.status === 'mismatch');
  if (!mism.length) return 'none';
  const fresh = mism.filter((c) => !run.reproduceAsked.has(c.id));
  if (!fresh.length)
    return mism.every((c) => /^\s*INTERMITTENT:/i.test(String(c.reason))) ? 'intermittent' : 'fail';
  for (const c of fresh) {
    run.reproduceAsked.add(c.id);
    run.recoveries.push({
      at: new Date().toISOString(),
      observation: view.id,
      reason: 'reproduce-mismatch',
      requirement: c.id,
      firstVerdict: String(c.reason).slice(0, 600),
      firstSources: (c as any).sources,
    });
    run.pendingConsistencyIssues = [
      ...run.pendingConsistencyIssues.filter((q) => q.requirementId !== c.id),
      {
        requirementId: c.id,
        reason:
          'Reproduction check for a mismatch. Earlier verdict (from evidence up to ' +
          view.id +
          '): ' +
          JSON.stringify(String(c.reason).slice(0, 500)) +
          '. The tester was then asked to reproduce it on the live page and re-record the evidence (screenshots and captures after ' +
          view.id +
          '). Judge from ALL evidence. If the reproduced evidence shows the same contradiction again, return mismatch and begin the reason with "REPRODUCED:" (the defect is confirmed). Only when the reproduced evidence SATISFIES the requirement: return verified when you can name the tester-side cause of the earlier reading (for example an input typed but not committed, an interruption or support page, a wrong navigation, a page that had not settled) and begin the reason with "TESTER-CAUSE:"; if you cannot name such a cause, return mismatch and begin the reason with "INTERMITTENT:" (the contradiction appeared once and not again).',
      },
    ];
    run.checks.delete(c.id);
  }
  run.reproRounds++;
  run.feedback = {
    operation: 'reproduce-mismatch',
    requirements: fresh.map((c) => ({
      id: c.id,
      verifierSaid: String(c.reason).slice(0, 500),
    })),
    instruction:
      "The verifier judged these requirements a mismatch: the application appears to contradict them. Before this is reported as a bug, reproduce it faithfully on the live page: re-establish the state the requirement depends on through the site's own UI (re-enter values and make sure they are committed, reach pages through the site's navigation rather than a URL, close interruption or support pages, let the page settle), capture the relevant values again, then finish. Never change what the request expects. If the same contradiction appears, it is a confirmed bug and finishing will report it.",
  };
  return 'reproduce';
};

export const warmFinish = async (
  run: RunBasics & ModelCalls & Services & RunFiles & Observation & Evidence & Verdicts & LoopState,
) => {
  if (run.request.mode === 'act') {
    // An agent.act step replayed to its end: the test's own checks judge the outcome.
    run.passed = true;
    run.category = 'accepted';
    return 'break';
  }
  // Lock exhausted: reconcile every obligation exactly as a cold finish would.
  run.finishes++;
  const ids = run.contract.obligations.map((o) => o.id);
  try {
    await audit(run, ids, run.view);
  } catch (e) {
    if (fatal(e)) throw e;
    run.feedback = {
      verificationError: openAIRedact(String(e)),
      instruction: 'Invalid verification is not a website failure. Recheck the evidence.',
    };
    return 'continue';
  }
  {
    const m = await mismatchOutcome(run, run.view);
    if (m === 'fail') {
      run.category = 'assertion_failure';
      return 'break';
    }
    if (m === 'intermittent') {
      run.category = 'intermittent_mismatch';
      run.error = 'A mismatch did not reproduce and no tester-side cause was identified';
      return 'break';
    }
    if (m === 'reproduce') return 'continue';
  }
  if (run.contract.obligations.every((o) => run.checks.get(o.id)?.status === 'verified')) {
    const review = await reviewFinalConsistency(
      {
        scenario: run.request.scenario,
        plan: run.contract,
        ids,
        captures: run.captures,
        views: run.views,
        trace: run.trace,
        current: run.view,
        consistencyIssues: run.pendingConsistencyIssues,
      },
      [...run.checks.values()],
      run.ask,
      run.pendingUncovered,
    );
    run.pendingConsistencyIssues = review.issues;
    run.pendingUncovered = review.uncoveredRequirements;
    run.consistencyReviews.push({
      at: new Date().toISOString(),
      revision: run.revision,
      ...review,
    });
    await persist(run);
    if (!review.issues.length && !review.uncoveredRequirements.length) {
      run.passed = true;
      run.category = 'accepted';
      return 'break';
    }
    run.feedback = {
      operation: 'final-consistency-recheck',
      ...review,
      results: [...run.checks.values()],
      instruction:
        'Warm replay finished but reconciliation found gaps. Recover actual missing evidence or uncovered work with ordinary operations.',
    };
  }
  return 'continue';
};

export const reverify = async (
  run: Observation & Verdicts & LoopState & WarmReplay & SurfaceAccess,
): Promise<boolean> => {
  if (!run.verifyAfterAct) return false;
  const v = run.verifyAfterAct;
  run.verifyAfterAct = null;
  const diff = await checkpointDiff(run, v.step, { receipt: { navigated: true } });
  if (diff) {
    run.warmState.cursor = v.cursorAt;
    run.warmFallbackStep = v.step;
    run.warmState.checkpointMisses++;
    run.warmState.fallbacks.push({
      step: v.step.id,
      observation: run.view.id,
      reason: 'checkpoint-mismatch',
      detail: { ...diff, note: 'reported done, but the page still lacks the saved values' },
    });
    run.feedback = {
      operation: 'warm-unresolved',
      step: v.step.id,
      reason: 'checkpoint-mismatch',
      detail: {
        ...diff,
        savedOutcome: v.step.expect.outcome
          ? 'HISTORY from the passed run (not the current page): ' + v.step.expect.outcome
          : undefined,
        instruction:
          "You reported this step done, but the page still does not show the expected values. Bring the page to them through the site's own controls, then report stepStatus done.",
      },
    };
    return true;
  }
  return false;
};
