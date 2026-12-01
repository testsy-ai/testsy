/** Finishing a run: the result, the review video, the report and the timings. */
import { promptingSummary, buildResult } from './result.js';
import { type RunReview, renderRunReview } from '../report/review.js';
import { writeV12Report } from '../report/report.js';
import {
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
  type WarmReplay,
  type RunReport,
  type RunSetup,
  type SurfaceAccess,
} from './context.js';

export const writeResult = async (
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
    WarmReplay &
    RunReport &
    RunSetup &
    SurfaceAccess,
) => {
  run.mark('cleanedUp');
  run.executionMs = (run.mainEndMs || Date.now()) - run.started;
  run.uiWaitMs = run.mainEndMs ? Date.now() - run.mainEndMs : 0;
  if (run.uiResult) await run.save('ui-inspections.json', run.uiResult);
  run.prompting = promptingSummary(run); // V12
  run.result = await buildResult(run);
  await run.save('result.json', run.result);
  run.mark('resultWritten');
  // Customer review video: the shared V8/V10 native-motion renderer, actual speed, zero model calls.
  const reviewTrace = run.trace.map((t) => ({
    ...t,
    reviewTarget: t.intent ? { text: t.intent.description, attributes: {} } : undefined,
  }));
  run.review = run.request.recordVideo
    ? await renderRunReview(run.out, run.result, reviewTrace, run.views)
    : {
        status: 'unavailable',
        reason: 'Recording disabled',
        renderMs: 0,
        aiCalls: 0,
        aiCostUsd: 0,
        computeCostUsd: null,
      };
  run.mark('videoRendered');
  await writeV12Report(
    run.out,
    run.result,
    run.trace,
    run.views,
    run.captures,
    run.observations,
    run.review,
    run.heals,
    run.actors.length > 1
      ? {
          list: run.actors.map((a) => ({
            name: a.name,
            role: a.role,
            isolation: a.isolation,
            turns: a.journal.length,
          })),
          switches: run.actorSwitches,
        }
      : undefined,
  );
  run.mark('reportWritten');
  const span = (a: string | null, b: string) =>
    run.marks[b] != null && (a === null || run.marks[a] != null)
      ? run.marks[b] - (a === null ? 0 : run.marks[a])
      : null;
  await run.save('timings.json', {
    schema: 'v11-timings/1',
    startedAt: new Date(run.started).toISOString(),
    mode: run.warm ? 'warm' : 'cold',
    marks: run.marks,
    durations: {
      planningMs: run.warm ? 0 : span(null, 'planned'),
      browserLaunchMs: span(run.warm ? null : 'planned', 'browserReady'),
      testMs: span('browserReady', 'testEnd') ?? span(null, 'testEnd'),
      uiFinishMs: span('testEnd', 'uiFinished'),
      cleanupMs: span('uiFinished', 'cleanedUp'),
      resultMs: span('cleanedUp', 'resultWritten'),
      videoRenderMs: span('resultWritten', 'videoRendered'),
      videoRenderInternalMs: (run.review as any)?.renderMs ?? null,
      reportMs: span('videoRendered', 'reportWritten'),
      executionMs: run.executionMs,
      totalMs: run.marks.reportWritten,
    },
  });
};
