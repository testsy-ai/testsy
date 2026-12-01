/** Verifying checks while the run goes on and at its end, and saving the run's state. */
import {
  type RunBasics,
  type ModelCalls,
  type Services,
  type RunFiles,
  type Observation,
  type Evidence,
  type Verdicts,
  type LoopState,
} from './context.js';
import { dataDependencyIds } from '../protocol/controller.js';
import { type View } from '../evidence/evidence.js';
import { join } from 'node:path';
import { openAIRedact } from '../common/redact.js';

export const persist = (run: RunBasics & ModelCalls & Observation & Evidence & Verdicts) =>
  Promise.all([
    run.save('heals.json', run.heals),
    run.save('trace.json', run.trace),
    run.save('observations.json', run.views),
    run.save('captures.json', run.captures),
    run.save('decisions.json', run.decisions),
    run.save('prompting.json', run.promptStats),
    run.save('audits.json', run.audits),
    run.save('consistency-reviews.json', run.consistencyReviews),
    run.save('finds.json', run.finds),
    run.save('batches.json', run.batches),
    run.save('recoveries.json', run.recoveries),
    run.save('stop-requests.json', run.stopRequests),
    run.save('events.json', run.events),
    run.save('checks.json', [...run.checks.values()]),
  ]);

export const evidenceKey = (run: Evidence & Verdicts, id: string) => {
  const related = dataDependencyIds(run.plan!, [id]);
  return JSON.stringify({
    c: run.captures
      .filter((c) => c.requirements.some((r) => related.has(r)))
      .map((c) => c.id + ':' + c.value),
    t: run.trace
      .filter((t) => (t.requirements ?? []).some((r: string) => related.has(r)))
      .map((t) => t.id + ':' + t.status + ':' + (t.after ?? '')),
  });
};

// Evidence is complete once the actor has left the screens it was gathered on: a capture or an after-shot on the page
// the actor is still on may be joined by another capture there, which would change the verifier's fingerprint and have
// the finish audit judge the requirement again (one wasted call). So a candidate's cited steps and captures all sit on
// views whose URL differs from the current one.
export const leftScreen = (run: Observation & Evidence & Verdicts, id: string, view: View) => {
  const related = dataDependencyIds(run.plan!, [id]);
  const urlOf = (vid: string | undefined) => run.views.find((v) => v.id === vid)?.url;
  const steps = run.trace.filter((t) => (t.requirements ?? []).some((r: string) => related.has(r))),
    caps = run.captures.filter((c) => c.requirements.some((r) => related.has(r)));
  // A step inside a batch has no after-shot of its own (the batch's last operation has it): its before-view stands in.
  return (
    steps.every((t) => urlOf(t.after ?? t.before) !== view.url) &&
    caps.every((c) => urlOf(c.observation) !== view.url)
  );
};

export const earlyCandidates = (run: Observation & Evidence & Verdicts, view: View) => {
  if (!run.plan) return [];
  const last = run.decisions.at(-1)?.decision as any,
    goalIds = new Set<string>(last?.goal?.requirementIds ?? []),
    complete = last?.goal?.progress === 'complete';
  return run.plan.obligations
    .filter(
      (o) =>
        o.phase === 'checkpoint' &&
        o.kind !== 'constraint' &&
        run.checks.get(o.id)?.status !== 'verified' &&
        run.citedBy(o.id) &&
        (!goalIds.has(o.id) || complete) &&
        leftScreen(run, o.id, view) &&
        run.earlyTried.get(o.id) !== evidenceKey(run, o.id),
    )
    .map((o) => o.id);
};

export const startEarlyAudit = (
  run: RunBasics & ModelCalls & Services & RunFiles & Observation & Evidence & Verdicts,
  view: View,
) => {
  if (
    !run.earlyEnabled ||
    run.earlyAudit ||
    !run.plan ||
    run.earlyStats.batches >= run.earlyMaxBatches ||
    [...run.checks.values()].some((c) => c.status === 'mismatch')
  )
    return;
  const ids = earlyCandidates(run, view);
  if (ids.length < run.earlyMin) return;
  if (
    run.plan.obligations.filter((o) => o.kind !== 'constraint' && !run.citedBy(o.id)).length <
    run.earlyRemaining
  )
    return; // the actor is nearly done: the finish audit is about to run anyway
  for (const id of ids) run.earlyTried.set(id, evidenceKey(run, id));
  run.earlyStats.batches++;
  run.earlyStats.ids.push(...ids);
  run.earlyAudit = (async () => {
    try {
      await Promise.all(run.downloadTasks);
      const counted: typeof run.ask = (p, i, purpose, images) => {
        run.earlyStats.calls++;
        return run.ask(p, i, purpose, images);
      };
      await run.auditSession.run(
        {
          scenario: run.request.scenario,
          plan: run.plan!,
          ids,
          captures: run.captures,
          views: run.views,
          trace: run.trace,
          current: view,
          consistencyIssues: [],
          uiWarnings: [],
          evidenceDir: join(run.out, 'review-evidence'),
          files: [...run.originals, ...run.downloads, ...run.services.evidence()],
        },
        counted,
        async (round) => {
          run.audits.push({
            at: new Date().toISOString(),
            revision: run.revision,
            early: true,
            ...round,
          });
          await persist(run);
        },
      );
      for (const id of ids)
        if (run.checks.get(id)?.status === 'verified') run.earlyStats.verified.push(id);
    } catch (e) {
      run.earlyStats.errors++;
      run.recoveries.push({
        at: new Date().toISOString(),
        reason: 'early-verify-error',
        requirements: ids,
        error: openAIRedact(String(e)).slice(0, 300),
      });
    } finally {
      run.earlyAudit = null;
    }
  })();
};

export const audit = async (
  run: RunBasics & ModelCalls & Services & RunFiles & Observation & Evidence & Verdicts & LoopState,
  ids: string[],
  view: View,
  consistencyIssues = run.pendingConsistencyIssues.filter((i) => ids.includes(i.requirementId)),
) => {
  await run.awaitEarlyAudit();
  await Promise.all(run.downloadTasks);
  const recovery = await run.auditSession.run(
    {
      scenario: run.request.scenario,
      plan: run.plan!,
      ids,
      captures: run.captures,
      views: run.views,
      trace: run.trace,
      current: view,
      consistencyIssues,
      uiWarnings: [],
      evidenceDir: join(run.out, 'review-evidence'),
      files: [...run.originals, ...run.downloads, ...run.services.evidence()],
    },
    run.ask,
    async (round) => {
      run.audits.push({ at: new Date().toISOString(), revision: run.revision, ...round });
      await persist(run);
    },
  );
  const answered = new Set(run.audits.flatMap((a) => a.checks.map((c: any) => c.id)));
  run.pendingConsistencyIssues = run.pendingConsistencyIssues.filter(
    (q) =>
      !(
        ids.includes(q.requirementId) &&
        answered.has(q.requirementId) &&
        run.checks.get(q.requirementId)?.status === 'verified'
      ),
  );
  const recover = ids.some((id) =>
    ['agent_error', 'missing'].includes(run.checks.get(id)?.status ?? ''),
  );
  run.feedback = {
    operation: 'verification-completed',
    requested: ids,
    results: ids.map((id) => run.checks.get(id) ?? { id, status: 'unchecked' }),
    reused: recovery.reused,
    reviewIssues: recovery.issues,
    unchecked: run.plan!.obligations.filter((o) => !run.checks.has(o.id)).map((o) => o.id),
    instruction: recovery.issues.length
      ? 'Listed reviewIssues remain structurally invalid after targeted repair; other valid checks are saved. This is not a website failure.'
      : recover
        ? 'Use each missing or agent_error check and its cited evidence to acquire the specifically missing evidence or correct target. Preserve the original subject and expected outcome.'
        : 'Results are saved. finish checks every original requirement, reusing valid conclusions while their evidence is unchanged.',
  };
};
