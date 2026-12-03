/** What the controller is shown each turn. */
import { zodToJsonSchema } from 'zod-to-json-schema';
import { v12DecisionSchema as decisionSchema } from '../protocol/decision.js';
import { fileSummary } from '../files/inspect.js';
import { catalogueItem } from '../files/library.js';
import { pageErrorsForController } from '../evidence/page-errors.js';
import { RECOVERY_PROMPT } from '../protocol/controller.js';
import { compactTrace } from './compact.js';
import { actDecisionResponseSchema } from './act-decision.js';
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
} from './context.js';

export const decisionResponseSchema = zodToJsonSchema(decisionSchema);

export const controllerInput = (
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
    LoopState,
  turn: TurnContext,
) => {
  const {
    request,
    obligationsFor,
    blackboard,
    requestUrls,
    originals,
    serviceErrors,
    pageErrors,
    siteErrors,
    siteErrorCount,
    downloads,
    captures,
    checks,
    trace,
    signatures,
  } = run;
  const { includeImage, visionReason } = turn;
  // act mode: the goal is originalRequest itself, and nothing is saved for a verifier (src/engine/act-decision.ts).
  const act = request.mode === 'act';
  return {
    originalRequest: request.scenario,
    ...(act ? {} : { checklist: obligationsFor(run.actors[run.active]) }),
    ...(run.actors.length > 1
      ? {
          actor: {
            name: run.actors[run.active].name,
            role: run.actors[run.active].role,
            isolation: run.actors[run.active].isolation,
            others: run.actors
              .filter((_, i) => i !== run.active)
              .map((a) => ({ name: a.name, role: a.role })),
          },
          blackboard,
        }
      : {}),
    ...(requestUrls.length > 1 ? { requestUrls } : {}),
    ...(request.credentials.length
      ? {
          credentials: request.credentials.map((c) => ({
            name: c.name,
            username: c.username,
            ...(c.site ? { site: c.site } : {}),
          })),
        }
      : {}),
    suppliedFiles: [
      ...originals
        .filter((o) => o.kind === 'original')
        .map((o) => ({ file: o.file, name: o.name, summary: fileSummary(o) })),
      ...(run.offerLibrary
        ? run.library!.files.map((e, j) => catalogueItem(e, run.libBase + j))
        : []),
    ],
    turn: run.controllerTurns.length + 1,
    observation: run.observation,
    screenshotIncluded: includeImage ? run.view.id : null,
    visionActive: run.visionActive,
    visionReason,
    device: {
      name: run.device.name,
      width: run.device.viewport.width,
      height: run.device.viewport.height,
      touch: run.device.touch,
    },
    ...(serviceErrors.some((e) => e.decision >= run.decisionsCount - 2)
      ? {
          siteServiceErrors: {
            recent: serviceErrors
              .filter((e) => e.decision >= run.decisionsCount - 2)
              .slice(-3)
              .map((e) => ({ status: e.status || e.error, url: e.url })),
            instruction:
              'The site\'s own background requests just failed. If the page shows an error or "unavailable / try again later" message where the requested information should be, retry once (reload or repeat the step). If it persists, stop with blocker site-error: the site is failing, not the test.',
          },
        }
      : {}),
    ...(pageErrorsForController(pageErrors, run.decisionsCount - 1)
      ? { pageErrors: pageErrorsForController(pageErrors, run.decisionsCount - 1) }
      : {}),
    ...(siteErrors.length
      ? {
          siteErrors: {
            occurrences: siteErrorCount(),
            allowed: 3,
            recent: siteErrors
              .slice(-3)
              .map((e) => ({ kind: e.kind, status: e.status, url: e.url, text: e.text })),
            instruction:
              'The site returned a server error page. Wait a few seconds and retry the same step once (reload or repeat the action). The engine reports the site as blocked after 3 occurrences; do not stop with tester-limitation for a site error.',
          },
        }
      : {}),
    ...(downloads.length
      ? {
          files: downloads.map((d) => ({
            id: d.id,
            name: d.name,
            status: d.status,
            pageUrl: d.pageUrl,
            summary: fileSummary(d),
            ...(d.mismatch ? { mismatch: d.mismatch } : {}),
            ...(d.preview ? { preview: String(d.preview).slice(0, 300) } : {}),
          })),
        }
      : {}),
    ...(act
      ? {}
      : {
          saved: {
            captures: captures.map(
              (c) =>
                c.id +
                ' ' +
                c.name +
                ': ' +
                (c.value.length > 80 ? c.value.slice(0, 80) + '…' : c.value),
            ),
            checks: [...checks.values()].map((c) => c.id + ': ' + c.status),
          },
        }),
    ...(run.services.catalog.length
      ? {
          serviceTools: run.services.tools,
          serviceIdentities: run.services.identities,
          ...(run.services.exchanges.length ? { services: run.services.summaries() } : {}),
        }
      : {}), // V12
    feedback: run.feedback,
    ...(run.loadingAssessment ? { loadingAssessment: run.loadingAssessment } : {}),
    ...(run.recoveryMode
      ? {
          mode: 'recovery',
          modeInstructions: RECOVERY_PROMPT,
          recoveryMemory: {
            failedActions: trace
              .filter((t) => t.status === 'failed')
              .slice(-6)
              .map((t) => compactTrace(t, false)),
            repeatedStates: signatures.slice(-6),
          },
        }
      : {}),
    conversation: null as any,
    responseSchema: act ? actDecisionResponseSchema : decisionResponseSchema,
  };
};
