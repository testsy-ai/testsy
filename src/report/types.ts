/** The QA report's shape: its schema version, steps, captures, requirements and the inputs it is built from. */
/** Standard QA report object (schema "qa-report/1"). One JSON document per run, written next to the run as
 * report.json: the verdict, the request, metrics, media, requirement verdicts with their evidence, captured values with
 * the screenshot region they were read from, the step timeline, UI warnings, warm-replay details and observations.
 * Every path is relative to the run directory, so the object travels with the run (local disk, R2, a container).
 * report.html is rendered from this object only (src/report/html.ts); other consumers (the QA AI worker) read it too.
 * Built locally from the run's records: zero model calls.
 *
 * One model for every engine (owner, 2026-10-13): the web engine and the mobile engine (v11-mobile) both write
 * this object; request.platform says which. Fields that do not apply to a platform are null/empty, never re-purposed.
 * Every media path in the object matches REPORT_FILE — the single list of run files a report may link to and a
 * customer may open, shared by both engines and the QA AI worker. Dependency-free (no node: imports) so the worker,
 * the mobile package and the web engine can all import it. */
export const QA_REPORT_SCHEMA = 'qa-report/1';

export type Verdict = 'passed' | 'failed' | 'blocked' | 'inconclusive' | 'error';

export type Platform = 'web' | 'ios' | 'android';

/** Run files a report may link to and a customer may open (screenshots, crops, videos, the report data, files the run
 * downloaded or uploaded) — never engine internals (model inputs, traces, locks, device logs).
 * Web: screen-N.png, focus/, step-shots/, ui/, customer/review.mp4, video/native-tab-N.mp4.
 * Mobile: evidence/<observation|step>.png, video/run.mp4. */
export const REPORT_FILE =
  /^(customer\/[\w.-]+|screen-\d+\.png|focus\/[\w.-]+\.png|ui\/[\w.-]+\.png|step-shots\/[\w.-]+\.jpg|evidence\/[\w.-]+\.png|video\/(native-tab-\d+|run|review)\.mp4|video\/run\.vtt|report\.json|downloads\/[\w .()-]+|uploads\/[\w .()-]+)$/;

export const isReportFile = (p: unknown): p is string =>
  typeof p === 'string' && !p.includes('..') && REPORT_FILE.test(p);

export type Shot = { path: string; width: number; height: number; viewId: string; url?: string };

/** A box in percent of the image it sits on (for an outline drawn over a responsive image). */
export type PctBox = { left: number; top: number; width: number; height: number };

export type EvidenceRef = {
  ref: string;
  kind: 'step' | 'screenshot' | 'capture' | 'probe' | 'other';
  label: string;
  anchor?: string;
  path?: string;
};

export type ReportRequirement = {
  id: string;
  kind: string;
  requirement: string;
  status: string;
  outcome: 'pass' | 'fail' | 'open';
  reason: string;
  evidence: EvidenceRef[];
};

export type ReportCapture = {
  id: string;
  name: string;
  requirements: string[];
  subject: string;
  property: string;
  value: string;
  /** page-text: the web page's text; ui-tree: the app's accessibility tree; screenshot: read from the image. */ readBy:
    'page-text' | 'ui-tree' | 'screenshot';
  url: string;
  shot: Shot | null;
  region: PctBox | null;
};

export type ReportStep = {
  id: string;
  index: number;
  status: string;
  kind: string;
  label: string;
  detail: string | null;
  requirements: string[];
  url: string | null;
  action: unknown;
  targetCheck: { status: string; observed: string; fullScreen: boolean } | null;
  effect: { assessment: string; evidence: string } | null;
  receipt: Record<string, unknown> | null;
  before: (Shot & { marker: { left: number; top: number } | null }) | null;
  after: Shot | null;
  focus: { path: string; box: PctBox | null } | null;
  warmStep: string | null;
  at: string | null;
  /** Seconds into media.reviewVideo where this step happens (the report links the step to that moment); null when unknown. */
  videoAt?: number | null;
  /** What the action changed, computed by the engine (screen/page moved to, elements appeared or gone, values changed). */
  changes?: {
    screen: string | null;
    appeared: string[];
    disappeared: string[];
    values: { element: string; from: string; to: string }[];
  } | null;
};

export type ReportUiWarning = {
  id: string;
  kind: string;
  severity: string;
  description: string;
  control: string;
  evidence: string;
  source: string;
  atRisk: boolean;
  requirementIds: string[];
  seenOn: string[];
  crop: string | null;
  url: string | null;
};

export type QaReport = {
  schema: typeof QA_REPORT_SCHEMA;
  generatedAt: string;
  engine: { name: string; mode: 'cold' | 'warm'; runId: string | null };
  verdict: Verdict;
  status: string;
  category: string;
  headline: string;
  error: string | null;
  egress: { mode: 'direct' | 'proxy'; reason: string; exit: string | null } | null;
  /** Where the checklist came from: approved (confirmed by the customer), engine (an earlier run's), planned (from the text), warm-lock. */
  planning: {
    source: string;
    rejected: { source: string; reason: string } | null;
    coverageRounds: number | null;
  } | null;
  /** platform: web, ios or android. url: the start URL (web) or app://<appId> (mobile). app: the app under test (mobile). */
  request: {
    platform: Platform;
    url: string;
    app: { id: string; build: string | null } | null;
    scenario: string;
    device: { name: string; width: number; height: number; touch: boolean } | null;
    options: Record<string, unknown>;
  };
  metrics: {
    durationMs: number;
    modelCalls: number | null;
    browserActions: number | null;
    costUsd: number | null;
    costBasis: string | null;
    observations: number | null;
    screenshotsToModel: number | null;
    finds: number | null;
    requirements: { total: number; verified: number; failed: number; open: number };
  };
  media: {
    reviewVideo: { path: string; durationSec: number } | null;
    reviewUnavailable: string | null;
    rawVideos: string[];
    /** WebVTT captions for reviewVideo (one cue per step). */ captions?: string | null;
  };
  requirements: ReportRequirement[];
  captures: ReportCapture[];
  steps: ReportStep[];
  uiWarnings: {
    enabled: boolean;
    statesChecked: number;
    visionLooks: number;
    notInspected: number;
    items: ReportUiWarning[];
  };
  warm: null | {
    policy: string;
    steps: number;
    completed: boolean | null;
    checkpointMisses: number;
    visionCheckRate: string;
    locateRate: string;
    replay: { step: string; intent: string; basis: string; checkpoint: string }[];
    handedToController: { step: string; observation: string; reason: string; detail: string }[];
    visionChecks: {
      step: string;
      kind: string;
      saved: string | null;
      current: string | null;
      candidates: string[];
      accepted: string | null;
      note: string;
    }[];
  };
  observations: {
    id: string;
    url: string;
    listed: number | null;
    total: number | null;
    canvases: number | null;
    iframes: number | null;
    shadowRoots: number | null;
    dialogs: string[];
  }[];
  siteErrors: number;
  /** What the site or app reported while the run worked (redacted, capped): web console errors and warnings and failed or
   * erroring requests; the app's device log lines (mobile). at = ms since the run started (null when unknown). */
  logs?: ReportLogs | null;
  notes: string[];
};

export type ReportLogs = {
  console: { at: number | null; level: string; text: string; url: string | null }[];
  network: {
    at: number | null;
    method: string;
    url: string;
    status: number | null;
    error: string | null;
  }[];
  device: { at: number | null; level: string; text: string }[];
};

export type ReportInputs = {
  result: any;
  trace: any[];
  views: any[];
  captures: any[];
  observations: any[];
  review?: any;
  heals?: any[];
};
