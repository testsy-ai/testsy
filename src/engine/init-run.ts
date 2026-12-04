/** The state a run starts with. */
import { newActTranscript } from './act-transcript.js';
import { validateWarmLockV12 } from '../warm/lock.js';
import { type DriftVerdict } from '../warm/core.js';
import { resolve, join, dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { runModel } from '../model/run-model.js';
import { type Check } from '../evidence/evidence.js';
import { urlsInRequest } from '../services/egress.js';
import { resolveDevice } from '../data/device.js';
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
  type LoopState,
  type WarmReplay,
  type RunReport,
  type RunSetup,
} from './context.js';
import { type CredentialSecret } from '../services/credentials.js';
import { ServiceClient } from '../services/client.js';
import { needsGestures } from '../protocol/decision.js';
import { openAIRedact } from '../common/redact.js';
import { makeAsk } from './model-calls.js';
import { RunAudit } from '../evidence/audit.js';
import { type RunV12Options } from './request.js';
import { v12Request } from './request.js';

export const initRun = async (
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
    RunSetup,
  options: RunV12Options,
  raw: unknown,
) => {
  run.request = v12Request.parse(raw);
  run.warm = options.warm ? validateWarmLockV12(options.warm, run.request) : undefined; // actors in the lock
  run.policy = options.policy ?? 'adaptive';
  if (options.policy && !run.warm) throw Error('A UI change policy requires a warm lock');
  run.warmState = {
    cursor: 0,
    replayed: [] as any[],
    fallbacks: [] as any[],
    uiWarnings: [] as any[],
    fallbackCallsForStep: 0,
    checkpointMisses: 0,
    fallbackProgress: 0,
    fallbackSig: '' as string,
    fallbackDecisions: 0,
    handover: null as null | {
      atStep: string;
      cursor: number;
      divergedSteps: string[];
      at: string;
    },
    abandoned: null as null | { atStep: string; trigger: string; drift: DriftVerdict; at: string },
    changes: [] as { kind: string; step: string; detail: any; at: string; observation?: string }[],
  };
  // Every departure from the saved path, for the run record and the customer's run page (docs/warm-drift-2026-11-04.md).
  run.recordChange = (kind: string, step: string, detail: any, observation?: string) => {
    run.warmState.changes.push({
      kind,
      step,
      detail,
      at: new Date().toISOString(),
      ...(observation ? { observation } : {}),
    });
  };
  run.out = resolve(options.out);
  run.runId = 'v12-' + randomUUID();
  run.started = Date.now();
  await mkdir(dirname(run.out), { recursive: true });
  await mkdir(run.out, { recursive: false }); // a run never writes into an existing run's directory
  run.controller = new AbortController();
  run.timeout = setTimeout(
    () => run.controller.abort(Error('Run deadline reached')),
    run.request.timeoutMs,
  );
  // External stop (container agent / CLI signal): the run ends at its next guard and still writes its result and report.
  if (options.signal) {
    const stop = () => run.controller.abort(Error('Stopped by request'));
    if (options.signal.aborted) stop();
    else options.signal.addEventListener('abort', stop, { once: true });
  }
  run.session = runModel(
    run.out,
    run.runId,
    run.request.maxCostUsd,
    run.request.maxModelCalls,
    run.controller.signal,
  );
  run.underlying = options.ask ?? run.session.ask;
  run.usage = options.usage ?? run.session.usage;
  run.calls = 0;
  run.actions = 0;
  run.revision = 0;
  run.imagesSent = 0;

  run.heals = [];
  run.views = [];
  run.captures = [];
  run.trace = [];
  run.decisions = [];
  run.audits = [];
  run.consistencyReviews = [];
  run.stopRequests = [];
  run.observations = [];
  run.finds = [];
  run.batches = [];
  run.recoveries = [];
  run.events = [];
  run.checks = new Map<string, Check>();
  // URLs the request names: the start URL and every URL written in the scenario. The controller may open these (and other
  // pages of the same sites, and pages already visited); anything else is an invented destination and is refused.
  run.requestUrls = urlsInRequest(run.request.url, run.request.scenario);
  run.controllerTurns = [];
  /* swapped per actor */ run.originals = [];
  run.downloads = [];
  run.downloadTasks = [];
  run.library = null;
  run.libBase = 0;
  run.offerLibrary = false;
  run.fileAbs = new Map<number, string>();
  run.viewers = new Map<string, string>();

  run.visionActive = false;
  run.visionTurns = 0;
  run.device = resolveDevice('desktop', '');
  run.mainEndMs = 0;
  // Phase marks (ms since start) → timings.json: planning, browser launch, test, UI finish, cleanup (incl. video
  // recording stop), result, review-video render, report. Written last, so it measures the report too.
  run.marks = {};
  run.mark = (k: string) => {
    run.marks[k] = Date.now() - run.started;
  };
  // Site instability: server error pages seen during the run (HTTP 5xx/429 navigations and pages that say so).
  run.siteErrors = [];
  // The site's own background requests (fetch/XHR to the same site) that failed: server errors, rate limits, network
  // failures. Not counted as site errors by themselves (sites have noisy APIs); they explain an error the page shows.
  run.serviceErrors = [];
  // What the site reported while the run worked (customer report: console and network tabs). Redacted on save, capped.
  // uncaught JS errors / unhandled rejections of the site, with stack and the step before them (src/evidence/page-errors.ts).
  run.pageErrors = [];
  run.failingPageError = null;
  run.lastActId = () => {
    for (let i = run.trace.length - 1; i >= 0; i--)
      if (run.trace[i].op === 'act') return String(run.trace[i].id);
    return null;
  };
  run.siteLog = { console: [], network: [] };
  // Where observation time goes (per-run totals): load wait, video overlay, screenshot, site-error scan, UI checks, DOM collect.
  // Third-party trackers blocked inside Chromium (request.trackers, default block): count and top hosts for the result.
  run.trackerStats = { mode: run.request.trackers, blocked: 0, hosts: {} };
  run.obsTiming = {
    count: 0,
    loadMs: 0,
    videoMs: 0,
    screenshotMs: 0,
    siteErrorMs: 0,
    uiMs: 0,
    collectMs: 0,
    maxMs: 0,
  };
  run.lastErrorPageKey = '';
  // One occurrence per error load: an HTTP 5xx navigation and the error page it shows (same URL, within 5 s) count once.
  run.siteErrorCount = () =>
    run.siteErrors.filter(
      (e) =>
        e.kind === 'page' ||
        !run.siteErrors.some(
          (p) => p.kind === 'page' && p.url === e.url && Math.abs(p.at - e.at) < 5000,
        ),
    ).length;
  run.recentSiteError = (withinDecisions: number) => {
    const cut = run.decisionsCount - withinDecisions;
    return run.siteErrors.some((e) => (e as any).decision >= cut);
  };
  run.decisionsCount = 0;
  run.progressDecision = 0;
  run.lastProgressKey = '';
  run.lastPrecheck = '';
  run.bestVerified = 0;
  run.stuckFinishes = 0;

  run.secrets = new Map<string, CredentialSecret>();
  run.services = new ServiceClient('unset', [], resolve(options.out), null);
  run.serviceOrigin = 'none';
  run.serviceFailures = 0;
  run.lastService = null;
  run.modelTimeoutRetries = 0; // actors
  // browser prompts are answered as part of the act that raises them (dialog accept/dismiss + prompt text; permissions
  // granted per origin and kept, as a browser remembers them). Tabs remember their opener so a tab that closes itself
  // (window.close) hands the run back to the page that opened it.
  run.actors = [];
  run.active = 0;
  run.blackboard = {};
  run.actorSwitches = [];
  run.finishExpected = 0; // navigations refused after every item is verified
  run.promptStats = [];
  run.gesturesNeeded = needsGestures(run.request.scenario); // prompt size per turn
  run.stepFrameWrites = [];
  run.navigatingSince = 0;
  run.plan = run.warm?.contract;
  run.feedback = null;

  run.category = 'engine_failure';
  run.passed = false;
  run.pendingConsistencyIssues = [];
  run.pendingUncovered = [];
  run.save = (name: string, v: any) =>
    writeFile(join(run.out, name), openAIRedact(JSON.stringify(v, null, 2)), { mode: 0o600 });
  run.guard = () => {
    if (run.controller.signal.aborted)
      throw run.controller.signal.reason instanceof Error
        ? run.controller.signal.reason
        : Error('Run deadline reached');
    if (Date.now() - run.started >= run.request.timeoutMs) throw Error('Run deadline reached');
  };
  run.uiCalls = 0;
  run.ask = makeAsk(run);
  run.auditSession = new RunAudit(run.checks, 6);
  // Early verification (owner, 2026-11-04: faster without losing quality). A checkpoint requirement the actor has moved
  // past, with evidence that cites it, is judged in the background while the actor's next decision is in flight; the
  // finish audit then reuses that verdict (same fingerprint) and judges only what is left. Same verifier, same evidence,
  // same rules; the result never reaches the actor mid-run (no feedback), only the report. One batch at a time; a batch
  // needs QA_EARLY_VERIFY_MIN (default 3) candidates; the same evidence is not tried twice. Off with QA_EARLY_VERIFY=0.
  // Tuned on the competitor web cases (wt1104c/d): every batch costs a verify call's fixed overhead, so a batch needs three
  // candidates, at most two batches a run, and at least two requirements still uncited (the finish is not imminent);
  // warm replays are too short to overlap (verify went from 5 to 8 calls there), so cold runs only.
  run.earlyEnabled = process.env.QA_EARLY_VERIFY !== '0' && !run.warm && run.request.mode !== 'act';
  run.earlyMin = Math.max(1, Number(process.env.QA_EARLY_VERIFY_MIN ?? 3) || 3);
  run.earlyMaxBatches = Math.max(1, Number(process.env.QA_EARLY_VERIFY_BATCHES ?? 2) || 2);
  run.earlyRemaining = Number(process.env.QA_EARLY_VERIFY_REMAINING ?? 2);
  run.earlyAudit = null;
  run.actChecks = [];
  run.actLook = false;
  run.actTranscript = newActTranscript();
  run.actClaim = null;
  run.earlyTried = new Map<string, string>();
  run.earlyStats = {
    batches: 0,
    ids: [] as string[],
    verified: [] as string[],
    errors: 0,
    calls: 0,
  };
  run.citedBy = (id: string) =>
    run.captures.some((c) => c.requirements.includes(id)) ||
    run.trace.some((t) => t.status !== 'failed' && (t.requirements ?? []).includes(id));
  run.awaitEarlyAudit = async () => {
    while (run.earlyAudit) await run.earlyAudit;
  };
  run.planning = { source: 'planned', coverage: null };
  run.browserBoot = null;
  run.visited = new Set<string>();
};
