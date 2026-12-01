/** The result of a run, as written to result.json. */
import { divergedStepsOf } from './warm-step.js';
import { CONTROL_PROMPT } from '../protocol/controller.js';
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
  type SurfaceAccess,
} from './context.js';
import { reportPageErrors } from '../evidence/page-errors.js';
import { screenshotStats } from '../data/screenshot-stats.js';
import { topHosts } from '../data/trackers.js';
import { readdir } from 'node:fs/promises';
import { V12_ENGINE } from './version.js';

export const WARM_HANDOVER_STEPS = 3;

export function warmHealth(w: {
  steps: number;
  replayed: any[];
  fallbacks: any[];
  checkpointMisses: number;
  fallbackDecisions: number;
  handover: any;
  abandoned?: any;
  changes?: any[];
}) {
  const divergedSteps = [
    ...new Set([...divergedStepsOf(w.fallbacks), ...(w.handover?.divergedSteps ?? [])]),
  ];
  const reasons: string[] = [];
  // The page itself changed (a different route, most of its saved controls gone): the lock describes a page that is no
  // longer there, however cheaply the tester got through this time.
  const pageChanged = (w.changes ?? []).filter(
    (c: any) =>
      c.kind === 'controller' && Array.isArray(c.detail?.pageChange) && c.detail.pageChange.length,
  );
  if (pageChanged.length)
    reasons.push(
      'the page changed at ' +
        pageChanged.map((c: any) => c.step).join(', ') +
        ': ' +
        pageChanged[0].detail.pageChange[0],
    );
  if (w.abandoned)
    reasons.push(
      'replay abandoned at ' +
        w.abandoned.atStep +
        ': ' +
        (w.abandoned.drift?.reasons ?? []).join('; '),
    );
  if (w.handover) reasons.push('replay handed over at ' + w.handover.atStep);
  // Repaired steps pass this run, but the lock still describes the old page. A cheap single repair (an element that moved)
  // is repeated next time for less than a cold run costs; two diverged steps, or one that took several decisions to repair,
  // mean the next run should record a fresh lock.
  if (divergedSteps.length >= WARM_HANDOVER_STEPS)
    reasons.push(divergedSteps.length + ' saved steps diverged');
  else if (divergedSteps.length >= 2 || (divergedSteps.length === 1 && w.fallbackDecisions >= 4))
    reasons.push(
      divergedSteps.length +
        ' saved step' +
        (divergedSteps.length > 1 ? 's' : '') +
        ' repaired by the controller (' +
        divergedSteps.join(', ') +
        ', ' +
        w.fallbackDecisions +
        ' decisions); the lock refreshes on the next run',
    );
  if (w.checkpointMisses >= 2) reasons.push(w.checkpointMisses + ' checkpoint misses');
  if (w.fallbackDecisions >= 10) reasons.push(w.fallbackDecisions + ' fallback decisions');
  return {
    replayedSteps: w.replayed.filter((r: any) => !r.skipped).length,
    divergedSteps,
    checkpointMisses: w.checkpointMisses,
    fallbackDecisions: w.fallbackDecisions,
    handover: w.handover,
    abandoned: w.abandoned ?? null,
    changes: (w.changes ?? []).length,
    stale: reasons.length > 0,
    staleReasons: reasons,
  };
}

export const promptingSummary = (run: ModelCalls & Actors) =>
  run.promptStats.length
    ? {
        turns: run.promptStats.length,
        avgPromptChars: Math.round(
          run.promptStats.reduce((a, b) => a + b.promptChars, 0) / run.promptStats.length,
        ),
        avgInputChars: Math.round(
          run.promptStats.reduce((a, b) => a + b.inputChars, 0) / run.promptStats.length,
        ),
        v11PromptChars: CONTROL_PROMPT.length,
        byActor: Object.fromEntries(
          run.actors.map((a) => {
            const t = run.promptStats.filter(
              (x) => x.actor === (run.actors.length > 1 ? a.name : null),
            );
            return [
              a.name,
              {
                turns: t.length,
                avgPromptChars: t.length
                  ? Math.round(t.reduce((p, q) => p + q.promptChars, 0) / t.length)
                  : 0,
                avgInputChars: t.length
                  ? Math.round(t.reduce((p, q) => p + q.inputChars, 0) / t.length)
                  : 0,
              },
            ];
          }),
        ),
      }
    : null;

export const buildResult = async (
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
    SurfaceAccess,
) => ({
  engine: V12_ENGINE,
  inherits: 'v11-dom-first',
  mode: run.warm ? 'warm' : 'cold',
  planning: run.planning,
  ...(run.pageErrors.length
    ? {
        appErrors: reportPageErrors(run.pageErrors, run.failingPageError),
        pageErrors: {
          own: run.pageErrors.filter((e) => e.firstParty).length,
          thirdParty: run.pageErrors.filter((e) => !e.firstParty).length,
          mode: run.request.jsErrors,
        },
      }
    : {}),
  ...(run.prompting ? { prompting: run.prompting } : {}),
  ...(run.actors.length > 1
    ? {
        actors: run.actors.map((a) => ({
          name: a.name,
          role: a.role,
          isolation: a.isolation,
          obligations: a.obligations,
          turns: a.journal.length,
          steps: run.trace.filter((t) => t.actor === a.name).length,
        })),
        actorSwitches: run.actorSwitches.length,
        blackboard: run.blackboard,
      }
    : {}),
  ...(run.services.catalog.length || run.serviceOrigin !== 'none'
    ? {
        services: {
          origin: run.serviceOrigin,
          tools: run.services.tools.map((t) => t.service + '.' + t.action),
          calls: run.services.exchanges.length,
          failed: run.services.exchanges.filter((x) => !x.response.ok).length,
        },
      }
    : {}),
  ...(run.actors.length === 1 && run.request.actors.length
    ? { declaredActors: run.request.actors }
    : {}),
  ...(run.egress ? { egress: run.egress } : {}),
  ...(run.surface.liveStats() ? { live: run.surface.liveStats() } : {}),
  ...(run.siteErrors.length
    ? { siteErrors: { occurrences: run.siteErrorCount(), list: run.siteErrors.slice(0, 20) } }
    : {}),
  ...(run.serviceErrors.length
    ? {
        serviceErrors: {
          occurrences: run.serviceErrors.length,
          list: run.serviceErrors.slice(0, 20),
        },
      }
    : {}),
  ...(run.siteLog.console.length || run.siteLog.network.length ? { siteLog: run.siteLog } : {}),
  earlyVerification: { enabled: run.earlyEnabled, ...run.earlyStats },
  observeTiming: { ...run.obsTiming, screenshots: { ...screenshotStats } },
  trackers: {
    mode: run.trackerStats.mode,
    blocked: run.trackerStats.blocked,
    hosts: topHosts(run.trackerStats),
    ...((run.trackerStats as any).error ? { error: (run.trackerStats as any).error } : {}),
  },
  uiWarnings: (run.uiResult?.warnings ?? []).map(({ screenshot: _s, ...w }: any) => w),
  ui: {
    enabled: run.request.uiInspection !== 'off',
    visionCalls: run.uiResult?.visionCalls ?? 0,
    states: run.uiResult?.states?.length ?? 0,
    notInspected: (run.uiResult?.states ?? []).filter((x: any) => x.status === 'not-inspected')
      .length,
    waitMs: run.uiWaitMs,
    domChecks: run.uiResult?.domChecks ?? 0,
    domMs: run.uiResult?.domMs ?? 0,
    affectsResult: false,
  },
  device: { name: run.device.name, ...run.device.viewport, touch: run.device.touch },
  ...(run.warm
    ? {
        warm: {
          lockId: run.warm.id,
          coldRunId: run.warm.coldRunId,
          policy: run.policy,
          steps: run.warm.steps.length,
          replayed: run.warmState.replayed,
          fallbacks: run.warmState.fallbacks,
          checkpointMisses: run.warmState.checkpointMisses,
          visionHeals: {
            asked: run.heals.filter((h) => h.kind !== 'locate').length,
            accepted: run.heals.filter((h) => h.kind !== 'locate' && h.accepted).length,
          },
          visionLocates: {
            asked: run.heals.filter((h) => h.kind === 'locate').length,
            accepted: run.heals.filter((h) => h.kind === 'locate' && h.accepted).length,
          },
          uiWarnings: run.warmState.uiWarnings,
          completed:
            run.warmState.cursor >= run.warm.steps.length &&
            !run.warmState.handover &&
            !run.warmState.abandoned,
          fallbackDecisions: run.warmState.fallbackDecisions,
          handover: run.warmState.handover,
          abandoned: run.warmState.abandoned,
          changes: run.warmState.changes,
          health: warmHealth({ steps: run.warm.steps.length, ...run.warmState }),
        },
      }
    : {}),
  runId: run.runId,
  status: run.passed ? 'passed' : 'failed',
  category: run.category,
  error: run.error,
  executionMs: run.executionMs,
  actions: run.actions,
  calls: run.calls,
  usage: run.usage(),
  contract: run.plan,
  audit: {
    passed: run.passed,
    consistencyReviews: run.consistencyReviews,
    checks: [...run.checks.values()],
    coverageGaps: run.plan
      ? run.plan.obligations.filter((o) => !run.checks.has(o.id)).map((o) => o.id)
      : ['No valid plan'],
  },
  captures: run.captures,
  videos: await readdir(run.out + '/video').catch(() => []),
  driver: 'playwright',
  captureSource: 'dom-text-with-screenshot-crop',
  screenshotPolicy: run.request.screenshotPolicy,
  controllerMemory: 'journal',
  observationSummary: {
    observations: run.observations.length,
    screenshotsToModel: run.imagesSent,
    visionTurns: run.visionTurns,
    finds: run.finds.length,
    batches: run.batches.length,
  },
  originals: run.originals,
  downloads: run.downloads,
  vision: run.request.vision,
  browserProfile: run.effectiveProfile,
  request: { ...run.request, scenario: run.request.scenario },
  basis: 'Cost is provider-token accounting, not invoice confirmation',
});
