/**
 * What the pieces of the engine share with the run they belong to (docs/open-source-plan-2026-11-30.md, step 2b).
 *
 * `runV12` used to keep all of this in local variables, which is why it could only be one function. While the split
 * is under way each field is still backed by that local variable (`expose`), so a piece in another file reads and
 * writes exactly what the code inside `runV12` reads and writes, at the moment it does so: the run moves between tabs
 * and actors, and a field read after an `await` can differ from the same field read before it.
 *
 * Fields are in the order the run creates them. A `readonly` field is one no piece outside `runV12` assigns.
 */
import type { ActorTab, WebSurface } from './surface.js';
import type { ActTranscript } from './act-transcript.js';
import { type runModel } from '../model/run-model.js';
import { type buildResult } from './result.js';
import { type RunReview } from '../report/review.js';
import { type PlanningRecord } from '../protocol/planning.js';
import { type ObservedElement, type PageObservation } from '../data/observation.js';
import { type View, type VisualCapture, type Check } from '../evidence/evidence.js';
import { type Plan } from '../protocol/controller.js';
import { type Ask } from '../model/ask.js';
import { type RunAudit } from '../evidence/audit.js';
import { type V12Request, type ControllerTurn } from './request.js';
import { type ServiceClient } from '../services/client.js';
import { type Device } from '../data/device.js';
import { type CredentialSecret } from '../services/credentials.js';
import { type EgressDecision } from '../services/egress.js';
import { type Library } from '../files/library.js';
import {
  type ActStep,
  type DriftVerdict,
  type CaptureStep,
  type VisualCaptureStep,
} from '../warm/core.js';
import { type PageError } from '../evidence/page-errors.js';
import { type TrackerStats } from '../data/trackers.js';
import { type V12WarmLock } from '../warm/lock.js';
import { type V12Decision as Decision } from '../protocol/decision.js';
import { type z } from 'zod';

/** One actor of a run. What the browser keeps for it (its tab) is ActorTab, which the browser implementation defines. */
export type ActorState = {
  name: string;
  role: string;
  startUrl: string | null;
  isolation: 'tab' | 'context';
  journal: ControllerTurn[];
  obligations: string[];
} & ActorTab;

/** The request, its limits, and where the run's output goes. Fixed for the run. */
export interface RunBasics {
  readonly options: {
    out: string;
    ask?: Ask;
    usage?: () => any;
    headless?: boolean;
    warm?: unknown;
    policy?: 'strict' | 'adaptive' | 'guided';
    signal?: AbortSignal;
    fetch?: typeof fetch;
    attach?: { context: import('playwright').BrowserContext; page: import('playwright').Page };
    /** Sign-in accounts given in memory: the controller sees name and username, types the password with fill_credential. */
    secrets?: { name: string; username: string; password: string }[];
  };
  request: V12Request;
  warm: V12WarmLock | undefined;
  policy: 'strict' | 'adaptive' | 'guided';
  out: string;
  runId: string;
  started: number;
  controller: AbortController;
  requestUrls: string[];
  earlyEnabled: boolean;
  earlyMin: number;
  earlyMaxBatches: number;
  save: (name: string, v: any) => Promise<void>;
  guard: () => void;
  mark: (k: string) => void;
}

/** The model: how it is asked, and how much it has been asked. */
export interface ModelCalls {
  underlying: Ask;
  calls: number;
  uiCalls: number;
  modelTimeoutRetries: number;
  ask: Ask;
  promptStats: {
    turn: number;
    actor: string | null;
    promptChars: number;
    inputChars: number;
    vision: boolean;
    recovery: boolean;
  }[];
  controllerTurns: ControllerTurn[];
}

/** What the run's browser is set up as: the device it emulates, its viewport, which sites it may reach, the credentials it may type. */
export interface RunEnvironment {
  effectiveProfile: any;
  device: Device;
  viewport: any;
  egress: EgressDecision | undefined;
  secrets: Map<string, CredentialSecret>;
  inViewport: (p: { x: number; y: number }) => boolean;
  visited: Set<string>;
}

/** What the site did on its own: errors, console, network, trackers. */
export interface SiteLog {
  siteErrors: {
    at: number;
    kind: 'http' | 'page';
    status: number;
    url: string;
    observation?: string;
    text?: string;
  }[];
  pageErrors: PageError[];
  siteLog: {
    console: { at: number; level: string; text: string; url: string | null }[];
    network: {
      at: number;
      method: string;
      url: string;
      status: number | null;
      error: string | null;
    }[];
  };
  trackerStats: TrackerStats;
  lastErrorPageKey: string;
  siteErrorCount: () => number;
  recentSiteError: (withinDecisions: number) => boolean;
}

/** Services the run may call outside the page (email, SMS, HTTP). */
export interface Services {
  services: ServiceClient;
  serviceOrigin: 'platform' | 'request' | 'none';
  serviceFailures: number;
  lastService: { key: string; acts: number; refused: boolean } | null;
  serviceErrors: {
    at: number;
    status: number;
    url: string;
    error?: string;
    decision: number;
  }[];
}

/** Files the request supplied and files the site produced. */
export interface RunFiles {
  originals: any[];
  downloads: any[];
  downloadTasks: Promise<void>[];
  library: Library | null;
  libBase: number;
  offerLibrary: boolean;
  fileAbs: Map<number, string>;
  viewers: Map<string, string>;
}

/** What the run sees now: the latest observation, its elements and its screenshot. */
export interface Observation {
  views: View[];
  observations: any[];
  fullIndex: ObservedElement[];
  view: View;
  observation: PageObservation;
  obsTiming: {
    count: number;
    loadMs: number;
    videoMs: number;
    screenshotMs: number;
    siteErrorMs: number;
    uiMs: number;
    collectMs: number;
    maxMs: number;
  };
  visionActive: boolean;
  revision: number;
}

/** The record of what was done and what was read. */
export interface Evidence {
  captures: VisualCapture[];
  trace: any[];
  decisions: any[];
  heals: any[];
  finds: any[];
  batches: any[];
  recoveries: any[];
  events: any[];
  stopRequests: any[];
  actions: number;
  lastActId: () => string | null;
  lastAct: () => any;
  citedBy: (id: string) => boolean;
  probeCount: number;
  normText: (t: string) => string;
}

/** The plan, its checks, and how far they are verified. */
export interface Verdicts {
  plan: Plan | undefined;
  contract: Plan;
  checks: Map<string, Check>;
  audits: any[];
  consistencyReviews: any[];
  auditSession: RunAudit;
  earlyRemaining: number;
  earlyAudit: Promise<void> | null;
  /** act mode: the goal checks before a finish was accepted (src/engine/act-check.ts). */
  actChecks: {
    at: string;
    observation: string;
    reached: boolean;
    reason: string;
    /** quotes: the finish's own quotes were on the page; look: the goal check looked at it. */
    by?: 'quotes' | 'look';
  }[];
  /** act mode: the parts and quotes the last finish gave (src/engine/act-check.ts quotedProof). */
  actClaim: { part: string; shown: string }[] | null;
  /** act mode: the step asked to stop without having seen the page; vision stays on for the rest of the step. */
  actLook: boolean;
  /** act mode: the turns as sent, the growing prefix of the next turn (src/engine/act-transcript.ts). */
  actTranscript: ActTranscript;
  earlyTried: Map<string, string>;
  earlyStats: {
    batches: number;
    ids: string[];
    verified: string[];
    errors: number;
    calls: number;
  };
  awaitEarlyAudit: () => Promise<void>;
  isVerified: (id: string) => boolean;
  obligationsFor: (a: ActorState) => {
    kind: 'action' | 'observation' | 'comparison' | 'constraint';
    id: string;
    requirement: string;
    sourceQuote: string;
    phase: 'checkpoint' | 'final' | 'throughout';
    dependsOn: string[];
    preconditions?: string[] | undefined;
  }[];
  bestVerified: number;
  pendingConsistencyIssues: { requirementId: string; reason: string }[];
  pendingUncovered: string[];
  verifyAfterAct: { step: ActStep; cursorAt: number } | null;
  lastPrecheck: string;
  error: string | undefined;
  category: string;
  passed: boolean;
  finishes: number;
  stuckFinishes: number;
  reproduceAsked: Set<string>;
  reproRounds: number;
}

/** Runs with several actors: who they are and whose turn it is. */
export interface Actors {
  actors: ActorState[];
  active: number;
  blackboard: Record<string, string>;
  actorSwitches: any[];
  nextActor: (exclude: number) => number;
}

/** Where the control loop stands: feedback for the next turn and the counters its guards watch. */
export interface LoopState {
  feedback: any;
  decisionsCount: number;
  progressDecision: number;
  consecutiveInvalid: number;
  loadingStreak: number;
  quietLoadingReports: number;
  loadingAssessment: any;
  recoveryMode: boolean;
  idleTurns: number;
  signatures: string[];
  findHistory: string[];
  round: (p: { x: number; y: number }) => { x: number; y: number };
}

/** Warm replay: where it is in the saved steps. */
export interface WarmReplay {
  warmState: {
    cursor: number;
    replayed: any[];
    fallbacks: any[];
    uiWarnings: any[];
    fallbackCallsForStep: number;
    checkpointMisses: number;
    fallbackProgress: number;
    fallbackSig: string;
    fallbackDecisions: number;
    handover: null | { atStep: string; cursor: number; divergedSteps: string[]; at: string };
    abandoned: null | { atStep: string; trigger: string; drift: DriftVerdict; at: string };
    changes: { kind: string; step: string; detail: any; at: string; observation?: string }[];
  };
  recordChange: (kind: string, step: string, detail: any, observation?: string) => void;
  warmFallbackStep: ActStep | CaptureStep | VisualCaptureStep | null;
}

/** Everything that lasts for the whole run. Only `runV12` holds all of it; a piece asks for the parts it uses. */
export interface RunContext
  extends
    RunBasics,
    ModelCalls,
    RunEnvironment,
    SiteLog,
    Services,
    RunFiles,
    Observation,
    Evidence,
    Verdicts,
    Actors,
    LoopState,
    WarmReplay,
    RunReport,
    RunSetup,
    SurfaceAccess {}

/** What belongs to one turn of the control loop: the decision being handled and what was worked out for it. */
export interface TurnContext {
  visionReason:
    | 'always'
    | 'canvas-dominant or near-empty page'
    | 'stalled: no progress, failed search or failed dispatch'
    | 'the step asked to stop without having seen the page'
    | 'the controller asked to see the page'
    | null;
  includeImage: boolean;
  input: any;
  decision: Decision;
  rawDecision: any;
  fallbackJustCompleted: boolean;
  parsed: z.SafeParseReturnType<
    {
      state: {
        subject: string;
        phase: string;
        page: string;
        previousActionEffect:
          'not-applicable' | 'confirmed' | 'loading' | 'not-observed' | 'unexpected';
        effectEvidence: string;
      };
      goal: {
        requirementIds: string[];
        goal: string;
        progress: 'unknown' | 'none' | 'advanced' | 'complete';
        evidence: string;
      };
      next?: any;
    },
    {
      state: {
        subject: string;
        phase: string;
        page: string;
        previousActionEffect:
          'not-applicable' | 'confirmed' | 'loading' | 'not-observed' | 'unexpected';
        effectEvidence: string;
      };
      goal: {
        requirementIds: string[];
        goal: string;
        progress: 'unknown' | 'none' | 'advanced' | 'complete';
        evidence: string;
      };
      next?: any;
    }
  >;
  next: Decision['next'];
}

/** What a stage of the control loop tells the loop to do next; nothing means carry on with the turn. */
export type Flow = 'continue' | 'break' | void;

/** Backs fields of a context with the run's own variables. */
export function expose<T extends object>(
  target: T,
  fields: { [K in keyof T]?: { get: () => T[K]; set?: (value: T[K]) => void } },
) {
  for (const [name, accessors] of Object.entries(fields))
    Object.defineProperty(target, name, {
      ...(accessors as object),
      configurable: true,
      enumerable: true,
    });
}

/** Counters and timings the run gathers for its result, and what its setup hands on to the loop. */
export interface RunReport {
  usage: () => any;
  imagesSent: number;
  visionTurns: number;
  mainEndMs: number;
  uiResult: any;
  failingPageError: PageError | null;
  planning: PlanningRecord;
  uiWaitMs: number;
  executionMs: number;
  prompting: {
    turns: number;
    avgPromptChars: number;
    avgInputChars: number;
    v11PromptChars: number;
    byActor: { [k: string]: { turns: number; avgPromptChars: number; avgInputChars: number } };
  } | null;
  stepFrameWrites: Promise<unknown>[];
  navigatingSince: number;
  finishExpected: number;
  gesturesNeeded: boolean;
  browserBoot: Promise<{ profile: any; viewport: any }> | null;
  screenshotRequested: boolean;
  incompleteDecisions: number;
  marks: Record<string, number>;
}

/** What starting and ending a run leaves for other pieces: the model session, the deadline timer, the start page, the result. */
export interface RunSetup {
  timeout: ReturnType<typeof setTimeout>;
  session: ReturnType<typeof runModel>;
  lastProgressKey: string;
  startIds: string[];
  profile: any;
  result: Awaited<ReturnType<typeof buildResult>>;
  review: RunReview;
}

/** The browser, as the rest of the engine reaches it (src/engine/surface.ts). */
export interface SurfaceAccess {
  surface: WebSurface;
}
