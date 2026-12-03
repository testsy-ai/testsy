/** Runs one test: plan, open the browser, let the controller work until it finishes, verify, and write the result. */
import { type RunV12Options, type V12Request, type ControllerTurn } from './engine/request.js';
export { type RunV12Options, type V12Request, type ControllerTurn } from './engine/request.js';
import { playwrightSurface } from './web/playwright-surface.js';
import { initBrowserState, type WebRun } from './web/browser-state.js';
import { rm } from 'node:fs/promises';
import { z } from 'zod';
import { openAIRedact } from './common/redact.js';
import type { Ask } from './model/ask.js';
import { expose, type RunContext, type ActorState } from './engine/context.js';
export { mutationCount, controlState, RETRYABLE_DISPATCH, retryLadder } from './web/retry.js';
import { bootBrowser } from './web/session.js';
import { keepListeners } from './web/attached.js';
export { sameSite, botChallengeOn } from './web/session.js';
import { readyWork } from './engine/actors.js';
export { healSchema, HEAL_PROMPT } from './engine/warm-visual.js';
import { persist } from './engine/audit.js';
import { divergedStepsOf } from './engine/warm-step.js';
export { divergedStepsOf } from './engine/warm-step.js';
export { V12_ENGINE } from './engine/version.js';
export { turnRecord, journalLine, conversationFor } from './engine/conversation.js';
import { preparePlan } from './engine/planning.js';
import { setUpActors } from './engine/actor-setup.js';
import { siteFailureOutcome, pageErrorOutcome } from './engine/outcome.js';
export { SITE_ERROR_SHOWN } from './engine/outcome.js';
export { WARM_HANDOVER_STEPS, warmHealth } from './engine/result.js';
import { controlLoop } from './engine/control-loop.js';
import { v12Request } from './engine/request.js';
export { actorSchema, v12Request } from './engine/request.js';
import { initRun } from './engine/init-run.js';
import { openBrowser } from './web/open-browser.js';
import { openStartPage } from './web/start-page.js';
export { openStartIds } from './web/start-page.js';
import { writeResult } from './engine/report.js';
export async function runV12(raw: unknown, options: RunV12Options) {
  // What the pieces in src/engine/ share with this run: see src/engine/context.ts.
  const run = {} as WebRun;
  const attached = options.attach ? keepListeners(options.attach.context) : null;
  expose(run, {
    options: { get: () => options },
  });
  await initRun(run, options, raw);
  initBrowserState(run);
  run.surface = playwrightSurface(run);
  try {
    run.browserBoot = bootBrowser(run);
    run.browserBoot.catch(() => {});
    await preparePlan(run);
    await run.save('contract.json', run.plan);
    await run.save('planning.json', run.planning);
    run.mark('planned');
    if (!run.plan) throw Error('No contract');
    run.contract = run.plan;
    // actors: one planning call decides who the actors are and which items each carries out, only for
    // requests that look multi-actor (declared actors, several URLs, dashboard/admin/public-site wording). Single-actor
    // runs are exactly V11. Warm runs stay single-actor for now (the lock has no actor order).
    if (run.warm?.v12) {
      // a multi-actor lock replays with the cold run's actors (no planning call)
      run.actors = run.warm.v12.actors.map((a) => ({
        ...a,
        page: null,
        context: null,
        journal: [],
        obligations: [],
      }));
      for (const o of run.contract.obligations) run.actors[0].obligations.push(o.id);
    }
    await setUpActors(run);
    if (!run.actors.length)
      run.actors = [
        {
          name: 'main',
          role: 'the tester',
          startUrl: null,
          isolation: 'tab',
          page: null,
          context: null,
          journal: run.controllerTurns,
          obligations: run.contract.obligations.map((o) => o.id),
        },
      ];
    else {
      run.actors[0].journal = run.controllerTurns;
    }
    await run.save('actors.json', {
      actors: run.actors.map((a) => ({
        name: a.name,
        role: a.role,
        startUrl: a.startUrl,
        isolation: a.isolation,
        obligations: a.obligations,
      })),
      blackboard: run.blackboard,
    });
    run.obligationsFor = (a: ActorState) =>
      run.contract.obligations.filter(
        (o) => a.obligations.includes(o.id) || o.kind === 'constraint',
      );
    run.isVerified = (id: string) => run.checks.get(id)?.status === 'verified';
    run.nextActor = (exclude: number) =>
      run.actors.findIndex((a, i) => i !== exclude && readyWork(run, a).length > 0);
    await openBrowser(run);
    await openStartPage(run);
    run.screenshotRequested = false;
    run.recoveryMode = false;
    run.idleTurns = 0;
    run.signatures = [];
    run.findHistory = [];
    ({ view: run.view, observation: run.observation } = await run.surface.observe());
    run.verifyAfterAct = null;
    run.inViewport = (p: { x: number; y: number }) => {
      const vp = run.surface.viewport()!;
      return p.x >= 0 && p.y >= 0 && p.x < vp.width && p.y < vp.height;
    };
    run.incompleteDecisions = 0;
    run.warmFallbackStep = null;
    await controlLoop(run);
    if (!run.passed && run.category === 'engine_failure' && !run.error) {
      run.category = 'evidence_failure';
      run.error = 'Loop ended without complete evidence';
    }
    siteFailureOutcome(run);
    pageErrorOutcome(run);
  } catch (e) {
    run.error = openAIRedact(String(e));
    run.category = 'engine_failure';
    if (process.env.QA_DEBUG_STACK ?? process.env.V11_DEBUG_STACK) console.error(e);
  } finally {
    await run.awaitEarlyAudit().catch(() => {});
    run.mainEndMs = Date.now();
    run.mark('testEnd');
    // Verdict first: the outcome is final here (UI looks only add warnings; video and report only present it), so the
    // container can publish it before the UI finish, recording stop, review video and report (≈ 20–40 s on 1 vCPU).
    await run
      .save('verdict.json', {
        schema: 'v11-verdict/1',
        status: run.passed ? 'passed' : 'failed',
        category: run.category,
        error: run.error ?? null,
        executionMs: run.mainEndMs - run.started,
        calls: run.calls,
        actions: run.actions,
        requirements: [...run.checks.values()].map((c) => ({ id: c.id, status: c.status })),
        at: new Date(run.mainEndMs).toISOString(),
      })
      .catch(() => {});
    // Background UI inspections still queued get a short grace period, then are reported as not inspected.
    try {
      run.uiResult = await run.ui.finish(12000);
    } catch {}
    run.mark('uiFinished');
    for (const s of run.readiness.values()) await s.dispose();
    run.mark('readinessDisposed');
    run.tearingDown = true;
    for (const a of run.actors)
      if (a.context && a.context !== run.context) await a.context.close().catch(() => {}); // isolated actor contexts
    clearTimeout(run.timeout);
    run.controller.abort();
    run.live?.settleSteps();
    await Promise.allSettled(run.stepFrameWrites);
    await persist(run);
    run.mark('persisted');
    await Promise.allSettled(run.downloadTasks);
    await run.live?.stop().catch(() => {});
    await run.clock?.stop().catch((e) => run.save('recording-error.json', { error: String(e) }));
    run.mark('recordingStopped');
    await run.browserBoot?.catch(() => {});
    if (attached) attached.restore();
    else await run.context?.close().catch(() => {});
    run.mark('contextClosed');
    if (run.profileDir) await rm(run.profileDir, { recursive: true, force: true });
  }
  await writeResult(run);
  return { result: run.result, review: run.review, out: run.out };
}
