// Mobile run result (result.json). Mirrors V11's status/category vocabulary so the worker and report treat both alike.
import type { MobileRequest } from './request.js';
import { verdictOf, type Verdict } from '../kit.js';

export type RunCategory =
  | 'passed'
  | 'assertion_failure'
  | 'evidence_failure'
  | 'engine_failure'
  | 'limit_reached'
  | 'app_unavailable'
  | 'network';
export type Shot = { path: string; width: number; height: number };
export type StepRecord = {
  id: string;
  index: number;
  kind: string;
  label: string;
  detail?: string;
  status: 'done' | 'failed' | 'skipped';
  requirements: string[];
  /** Multi-actor runs: which actor performed the step (actors.ts). */ actor?: string;
  /** kind 'service': the service-agent exchange (V12 services) this step made. */ service?: {
    exchange: string;
    service: string;
    action: string;
    prompt: string;
    ok: boolean;
    answer: string;
    extracted: { links?: string[]; codes?: string[]; fields?: Record<string, string> };
    evidence?: { id: string; kind: string; summary: string };
    error?: string;
  };
  screen?: string;
  target?: string;
  signature?: unknown;
  source?: 'model' | 'warm';
  warmStep?: string;
  warmBasis?: string;
  action?: unknown;
  receipt?: Record<string, unknown>;
  /** The controller's judgement of this action's effect, made on the next screen (as web's effect). */ effect?: {
    assessment: string;
    evidence: string;
  };
  /** What the action changed in the tree (screen, elements, values), computed by the engine. */ changes?: import('../brain/observe.js').TreeChanges;
  before?: Shot;
  after?: Shot;
  marker?: { left: number; top: number };
  tree?: string;
  at: string;
  ms: number;
  /** Epoch ms when the device action was dispatched (tap animation timing). */ actAt?: number;
  /** Epoch ms when the touch visibly happened on the recording (first screen change after the dispatch); the report's video links and captions use it. */ touchedAt?: number;
};
export type RequirementRecord = {
  id: string;
  requirement: string;
  status: 'verified' | 'failed' | 'open';
  reason: string;
  evidence: Array<{ step: string; label: string; path?: string }>;
  observed?: string;
};
export type RunResult = {
  schemaVersion: 1;
  engine: 'v11-mobile';
  runId: string;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  /** A test file's step: the texts its finish quoted that showed the goal done on the screen (brain/act-step.ts). */
  shown?: string[];
  verdict: Verdict;
  status: Verdict;
  category: RunCategory;
  error: string | null;
  request: MobileRequest;
  device: {
    platform: 'ios' | 'android';
    id: string;
    name: string;
    adapter: string;
    viewport: { w: number; h: number; scale: number };
  };
  tools: Record<string, string>;
  steps: StepRecord[];
  requirements: RequirementRecord[];
  screens: Array<{ id: string; screenKey: string; nodes: number; step: string }>;
  actions: number;
  observations: number;
  video: {
    path: string;
    durationSec: number;
    /** Epoch ms the recording started (step → video time). */ startedAt?: number;
    /** WebVTT with one cue per step. */ captions?: string | null;
    /** Review video made from the recording: the full recording, its length, and the still stretches shortened (recording seconds). */ original?: string;
    originalDurationSec?: number;
    cuts?: { start: number; end: number }[];
  } | null;
  logs: string | null;
  /** Rendering after the verdict (overlay, review video, captions): pending until `render` ran (on the Mac, or in a container). */
  render?: { status: 'pending' | 'done' | 'failed'; ms?: number; at?: string; error?: string };
  modelCalls: number;
  usage: { calls: number; costUsd: number; basis: string; [k: string]: unknown };
  /** Brain runs: the planner's checklist and the verifier's checks. */
  plan?: unknown;
  checks?: unknown[];
  journal?: string[];
  /** Multi-actor runs (brain/actors.ts): the actors, their items and turns, the switches, and prompt sizes per actor. */
  actors?: Array<{
    name: string;
    role: string;
    kind: string;
    isolation: string;
    obligations: string[];
    turns: number;
    steps: number;
  }>;
  /** Simulators booted for instance-isolated actors. */ extraDevices?: Array<{
    actor: string;
    deviceId: string;
    name: string;
  }>;
  actorSwitches?: Array<{ at: string; from: string; to: string; why: string; step: number }>;
  prompting?: {
    /** The prompt edition (brain/actors.ts promptSet). */ set?: 'v1' | 'v2';
    turns: number;
    avgPromptChars: number;
    avgInputChars: number;
    byActor: Record<string, { turns: number; avgPromptChars: number; avgInputChars: number }>;
  };
  /** Brain runs: screen templates discovered in this run (the mobile "URL"): structural parts, how often seen, the controller's names. */
  screenTemplates?: Array<{
    id: string;
    seen: number;
    names: string[];
    parts: string[];
    firstObservation: string;
  }>;
  /** Warm runs: which lock drove the run and how much of it replayed without the model. */
  warm?: {
    lockId: string;
    coldRunId: string;
    coldBuild: string | null;
    steps: number;
    replayed: number;
    fallbacks: number;
    completed: boolean;
    events: string[];
    /** Every departure from the saved path (brain/warm.ts WarmChange): shown on the customer's run page. */ changes?: {
      kind: string;
      step: string;
      detail: Record<string, unknown>;
      at: string;
    }[];
  };
  /** How the device reached the internet and the exit's fingerprint (proxy manager); never an address or password. */
  egress?: import('../device/egress.js').EgressRecord | null;
  /** Crashes, hangs, exceptions and unexpected exits of the app under test the device reported (device/app-errors.ts), with the step before each. */
  appErrors?: import('../device/app-errors.js').AppError[];
  /** Unusual things that happened (device offline, retries …): posted to the job timeline as incidents by the runner. */
  incidents?: Array<{ type: string; at: string; data: Record<string, unknown> }>;
  /** Where the checklist came from: approved (customer, composer), planned (from the text), warm-lock. */
  planning?: { source: string; rejected: { source: string; reason: string } | null } | null;
  /** Hash of the installed build (sha256 of the .apk, or of every file in the .app) — the lock records the build it came from. */
  build?: { path: string; hash: string } | null;
  /** iOS slim phones (device/ios-slim.ts): the simslim categories the phone had on, daemons the app looked up that slimming
   * had disabled, and whether that taints the verdict (the CLI then reruns on a stock phone). */
  slim?: import('../device/ios-slim.js').SlimReport;
  limitations: string[];
};

/** The shared report mapping (src/report/model.ts verdictOf), so web and mobile runs get the same verdict for the same category. */
export function verdictFor(category: RunCategory): Verdict {
  return verdictOf(category === 'passed' ? 'passed' : 'failed', category);
}
