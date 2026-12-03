/** The controller's next step, when it ends its part: stop, hand off to another actor, compare, finish. */
import { actFinish, actStop } from './act-check.js';
import { openAIRedact } from '../common/redact.js';
import { reviewFinalConsistency } from '../evidence/consistency.js';
import { persist, audit } from './audit.js';
import { fatal } from './warm-visual.js';
import { mismatchOutcome } from './warm-outcome.js';
import {
  type TurnContext,
  type Flow,
  type RunBasics,
  type ModelCalls,
  type SiteLog,
  type Services,
  type RunFiles,
  type Observation,
  type Evidence,
  type Verdicts,
  type Actors,
  type LoopState,
  type SurfaceAccess,
} from './context.js';
import { readyWork } from './actors.js';

export const stepStop = async (
  run: RunBasics &
    ModelCalls &
    SiteLog &
    Services &
    RunFiles &
    Observation &
    Evidence &
    Verdicts &
    LoopState,
  turn: TurnContext,
): Promise<Flow> => {
  const {
    warm,
    stopRequests,
    recentSiteError,
    siteErrors,
    checks,
    captures,
    trace,
    contract,
    request,
    views,
    ask,
    consistencyReviews,
  } = run;
  const { next } = turn;
  // An agent.act step that cannot reach its goal ends here, once it has looked at the page (src/engine/act-check.ts).
  if (next.type === 'stop' && request.mode === 'act') return actStop(run as any, next);
  if (next.type === 'stop' && run.finishes === 0 && !warm) {
    // A stop before any final review is turned into one: the verifier decides from stored evidence,
    // and only its gaps (not the controller's own doubt) can justify giving up.
    stopRequests.push({ observation: run.view.id, reason: next.reason });
    run.finishes++;
    // The site itself just failed (engine-measured server error): a final review would only confirm what is missing.
    // Allow one retry from a stable page instead; the next stop ends the run as blocked by the site.
    if (next.blocker === 'site-error' && recentSiteError(5)) {
      run.feedback = {
        operation: 'stop-deferred',
        yourStopReason: next.reason,
        siteErrors: siteErrors.slice(-3),
        instruction:
          'The engine also saw the site error. Retry once from a stable page (revisit an earlier page and repeat the step, or wait and reload). If the error repeats, stop again with blocker site-error and the run ends as blocked by the site.',
      };
      await persist(run);
      return 'continue';
    }
    // Only requirements the run has cited (an action, capture or probe) go to the verifier: an uncited one has no
    // evidence, so reviewing it costs calls and can only answer "missing".
    const citedStop = (id: string) =>
      checks.get(id)?.status === 'verified' ||
      captures.some((c) => c.requirements.includes(id)) ||
      trace.some((t) => t.status !== 'failed' && (t.requirements ?? []).includes(id));
    const ids = contract.obligations.filter((o) => citedStop(o.id)).map((o) => o.id),
      uncited = contract.obligations.filter((o) => !citedStop(o.id));
    if (!ids.length) {
      run.feedback = {
        operation: 'stop-converted-to-review',
        yourStopReason: next.reason,
        noEvidenceYet: uncited.map((o) => ({ id: o.id, requirement: o.requirement })),
        instruction:
          'Nothing in this run cites any requirement yet, so there is nothing to review. Work on the first requirement through the UI and cite its id; stop again only if the site genuinely lacks the functionality (the next stop ends the run).',
      };
      await persist(run);
      return 'continue';
    }
    try {
      await audit(run, ids, run.view);
      if (uncited.length)
        run.feedback = {
          ...run.feedback,
          noEvidenceYet: uncited.map((o) => ({ id: o.id, requirement: o.requirement })),
        };
    } catch (e) {
      if (fatal(e)) throw e;
      run.feedback = {
        verificationError: openAIRedact(String(e)),
        instruction: 'Invalid verification is not a website failure. Recheck the evidence.',
      };
      await persist(run);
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
      if (m === 'reproduce') {
        await persist(run);
        return 'continue';
      }
    }
    if (contract.obligations.every((o) => checks.get(o.id)?.status === 'verified')) {
      const review = await reviewFinalConsistency(
        {
          scenario: request.scenario,
          plan: contract,
          ids,
          captures,
          views,
          trace,
          current: run.view,
          consistencyIssues: run.pendingConsistencyIssues,
        },
        [...checks.values()],
        ask,
        run.pendingUncovered,
      );
      run.pendingConsistencyIssues = review.issues;
      run.pendingUncovered = review.uncoveredRequirements;
      consistencyReviews.push({ at: new Date().toISOString(), revision: run.revision, ...review });
      await persist(run);
      if (!review.issues.length && !review.uncoveredRequirements.length) {
        run.passed = true;
        run.category = 'accepted';
        return 'break';
      }
    }
    run.feedback = {
      ...run.feedback,
      operation: 'stop-converted-to-review',
      yourStopReason: next.reason,
      instruction:
        'Your stop was converted into a final review because every observation (s#) is a stored screenshot the independent verifier can inspect; you do not verify by yourself. The results above list what is verified, missing or agent_error. Recover the specific gaps (capture the needed values, revisit the needed page) and finish, or stop again only if the site genuinely lacks the functionality.',
    };
    await persist(run);
    return 'continue';
  }
};

export const stepHandoff = async (
  run: RunBasics &
    ModelCalls &
    Observation &
    Evidence &
    Verdicts &
    Actors &
    LoopState &
    SurfaceAccess,
  turn: TurnContext,
): Promise<Flow> => {
  const { checks, actorSwitches } = run;
  const { next } = turn;
  if (next.type === 'handoff') {
    // V12
    const to = run.actors.findIndex((a) => a.name === next.to);
    if (run.actors.length < 2 || to < 0 || to === run.active) {
      run.consecutiveInvalid++;
      run.feedback = {
        invalidDecision: [
          'handoff to ' +
            next.to +
            ' is not another actor of this run (' +
            run.actors.map((a) => a.name).join(', ') +
            ')',
        ],
        instruction: 'Continue as the current actor, or finish when its items are done.',
      };
      await persist(run);
      return 'continue';
    }
    if (!readyWork(run, run.actors[to]).length) {
      run.feedback = {
        operation: 'handoff-refused',
        to: next.to,
        instruction:
          next.to +
          ' has no checklist item ready (its items are done or wait on yours). Continue with your own items and finish when they are done; the engine hands over by itself.',
      };
      await persist(run);
      return 'continue';
    }
    // Bounded bounce-back: the same handoff twice with nothing newly verified in between means the other actor has no
    // more to give; the current actor must record what it sees and finish so the verifier judges it.
    const verifiedNow = [...checks.values()].filter((c) => c.status === 'verified').length;
    const repeats = actorSwitches.filter(
      (x) =>
        x.handoff &&
        x.from === run.actors[run.active].name &&
        x.to === next.to &&
        x.verifiedThen === verifiedNow,
    ).length;
    if (repeats >= 2) {
      run.feedback = {
        operation: 'handoff-refused',
        to: next.to,
        instruction:
          'You already handed over to ' +
          next.to +
          ' twice and nothing new was verified since: it has nothing more to do. Capture what this page shows for your items as it is and finish; the verifier decides whether the site did what the request says.',
      };
      await persist(run);
      return 'continue';
    }
    await run.surface.switchActor(
      to,
      'handoff: ' + next.note,
      Object.fromEntries(
        (next.carry ?? []).map((c: { name: string; value: string }) => [c.name, c.value]),
      ),
    );
    actorSwitches.at(-1)!.handoff = true;
    actorSwitches.at(-1)!.verifiedThen = verifiedNow;
    await persist(run);
    return 'continue';
  }
};

export const stepNextActor = async (
  run: RunBasics &
    ModelCalls &
    Services &
    RunFiles &
    Observation &
    Evidence &
    Verdicts &
    Actors &
    LoopState &
    SurfaceAccess,
  turn: TurnContext,
): Promise<Flow> => {
  const { nextActor, obligationsFor } = run;
  const { next } = turn;
  if (next.type === 'finish' && run.actors.length > 1 && nextActor(run.active) >= 0) {
    // this actor's part is done; verify it and hand over
    const ids = obligationsFor(run.actors[run.active])
      .filter((o) => o.kind !== 'constraint')
      .map((o) => o.id);
    try {
      await audit(run, ids, run.view);
    } catch (e) {
      if (fatal(e)) throw e;
      run.feedback = {
        verificationError: openAIRedact(String(e)),
        instruction: 'Invalid verification is not a website failure. Recheck the evidence.',
      };
      await persist(run);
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
    }
    const other = nextActor(run.active);
    if (other >= 0 && readyWork(run, run.actors[run.active]).length === 0) {
      await run.surface.switchActor(
        other,
        'actor ' + run.actors[run.active].name + ' finished its part',
      );
      await persist(run);
      return 'continue';
    }
    if (readyWork(run, run.actors[run.active]).length) {
      run.feedback = {
        ...run.feedback,
        operation: 'actor-work-remaining',
        remaining: readyWork(run, run.actors[run.active]).map((o) => o.id),
        instruction:
          'Verification results above. These items of yours are still open: complete them, then finish again.',
      };
      await persist(run);
      return 'continue';
    }
  }
};

export const stepFinish = async (
  run: RunBasics & ModelCalls & Services & RunFiles & Observation & Evidence & Verdicts & LoopState,
  turn: TurnContext,
): Promise<Flow> => {
  const { checks, captures, trace, contract, request, views, ask, consistencyReviews } = run;
  const { next } = turn;
  // An agent.act step says its goal is reached: one look at the page confirms it (src/engine/act-check.ts).
  if (next.type === 'finish' && run.request.mode === 'act') return actFinish(run);
  if (next.type === 'compare' || next.type === 'finish') {
    if (next.type === 'finish') {
      // Pre-check (no model call): a requirement nothing in the run has cited yet cannot be verified; say so once
      // instead of spending a final review on it. A second finish with the same gaps goes to the verifier as is.
      const cited = (id: string) =>
        checks.get(id)?.status === 'verified' ||
        captures.some((c) => c.requirements.includes(id)) ||
        trace.some((t) => t.status !== 'failed' && (t.requirements ?? []).includes(id));
      const missing = contract.obligations.filter(
        (o) => o.kind !== 'constraint' && o.phase !== 'throughout' && !cited(o.id),
      );
      const k = missing.map((o) => o.id).join(',');
      if (missing.length && k !== run.lastPrecheck) {
        run.lastPrecheck = k;
        run.feedback = {
          operation: 'finish-precheck',
          noEvidenceYet: missing.map((o) => ({ id: o.id, requirement: o.requirement })),
          instruction:
            'No action, capture or probe in this run cites these requirements yet, so the verifier would find no evidence. Do that work now and cite their ids (capture the values the request asks for while on the page that shows them), then finish. If you already did it under another id, finish again and the verifier will judge from the screenshots.',
        };
        await persist(run);
        return 'continue';
      }
      run.finishes++;
    }
    const ids = next.type === 'finish' ? contract.obligations.map((o) => o.id) : next.requirements;
    try {
      await audit(run, ids, run.view);
    } catch (e) {
      if (fatal(e)) throw e;
      run.feedback = {
        verificationError: openAIRedact(String(e)),
        instruction: 'Invalid verification is not a website failure. Recheck the evidence.',
      };
      await persist(run);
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
      if (m === 'reproduce') {
        await persist(run);
        return 'continue';
      }
    }
    if (
      next.type === 'finish' &&
      contract.obligations.every((o) => checks.get(o.id)?.status === 'verified')
    ) {
      const review = await reviewFinalConsistency(
        {
          scenario: request.scenario,
          plan: contract,
          ids,
          captures,
          views,
          trace,
          current: run.view,
          consistencyIssues: run.pendingConsistencyIssues,
        },
        [...checks.values()],
        ask,
        run.pendingUncovered,
      );
      run.pendingConsistencyIssues = review.issues;
      run.pendingUncovered = review.uncoveredRequirements;
      consistencyReviews.push({ at: new Date().toISOString(), revision: run.revision, ...review });
      await persist(run);
      if (!review.issues.length && !review.uncoveredRequirements.length) {
        run.passed = true;
        run.category = 'accepted';
        return 'break';
      }
      if (review.issues.length) {
        // A conflict has two sides: re-check every check it cites, not only the requirement it is filed under (a stale
        // wrong claim in the other check otherwise survives every round and the run ends inconclusive).
        const recheck = [
          ...new Set(
            review.issues
              .flatMap((i: any) => [
                i.requirementId,
                ...(i.conclusionEvidence ?? []).map((c: any) => c.checkId),
              ])
              .filter((id: string) => contract.obligations.some((o) => o.id === id)),
          ),
        ];
        for (const id of recheck) checks.delete(id);
        await audit(run, recheck, run.view, review.issues);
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
          if (m === 'reproduce') {
            await persist(run);
            return 'continue';
          }
        }
      }
      run.feedback = {
        operation: 'final-consistency-recheck',
        ...review,
        results: [...checks.values()],
        instruction:
          'Recover actual missing/agent_error evidence or uncovered work, preserving the original subject and requirements.',
      };
    }
    // Review budget grows with progress: after three final reviews another one is allowed only while the previous
    // review verified more requirements than before (at most six).
    if (next.type === 'finish') {
      const v = [...checks.values()].filter((c) => c.status === 'verified').length;
      if (v > run.bestVerified) {
        run.bestVerified = v;
        run.stuckFinishes = 0;
      } else run.stuckFinishes++;
    }
    if (
      run.finishes >= 6 + run.reproRounds ||
      (run.finishes >= 3 + run.reproRounds && run.stuckFinishes > 0)
    ) {
      run.category = 'evidence_failure';
      run.error = 'Evidence incomplete after ' + run.finishes + ' final reviews';
      return 'break';
    }
    await persist(run);
    return 'continue';
  }
};

/** A stop the controller gives because the site blocks the test (bot check, forced sign-in wall, outage, access
 * denied): reported as blocked by the site, not as a test failure. */
export const stepStopBlocked = async (
  run: SiteLog & Verdicts,
  turn: TurnContext,
): Promise<Flow> => {
  if (!(turn.next.type === 'stop')) return;
  run.category =
    turn.next.blocker === 'tester-limitation'
      ? run.recentSiteError(15)
        ? 'blocked_by_site'
        : 'tester_limitation'
      : turn.next.blocker
        ? 'blocked_by_site'
        : 'evidence_failure';
  if (run.category === 'blocked_by_site' && turn.next.blocker === 'tester-limitation')
    turn.next.blocker = 'site-error' as any;
  run.error = (turn.next.blocker ? '[' + turn.next.blocker + '] ' : '') + turn.next.reason;
  return 'break';
};
