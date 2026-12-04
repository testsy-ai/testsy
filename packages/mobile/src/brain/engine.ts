// The mobile brain: plan → observe → decide → act / capture / verify → finish; a warm run replays a lock compiled from a
// passed cold run and falls back to the controller per step (brain/warm.ts). Device access only through Surface; model
// access only through V11's Tier-1 client. The prompts are in brain/prompts.ts and brain/actors.ts.
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { appendSafe, forModel, redact, writeSafe } from '../util/redact.js';
import { loadCredentials, ServiceClient, loadServiceCatalog, serviceSource } from '../kit.js';
import { applyFingerprint, loadPublicEgress } from '../device/egress.js';
import { placeFiles } from '../device/files.js';
import { fingerPaths, type FingerPath } from '../report/gesture-trail.js';
import { rawVideo, renderInputOf, renderRun } from '../report/render.js';
import { MobileLive, liveConfig, pngFileToJpeg } from './live.js';
import { tapMode } from '../util/flags.js';
import {
  FULL_GRID,
  GRID,
  cellAt,
  cellCenter,
  gridShot,
  screenDiff,
  screenDiffNear,
  zoomAround,
  type GridSpec,
} from './grid.js';
import type { CredentialSecrets, SentImage } from './schemas.js';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import {
  dragEnd,
  dragStart,
  edgeSwipePoints,
  OUTSIDE_MODE,
  pointOf,
  slidePoint,
  type Action,
  type Observation,
  type Surface,
  type UiNode,
} from '../surface.js';
import { findText, ocr } from '../device/ocr.js';
import type { MobileRequest } from '../run/request.js';
import {
  verdictFor,
  type RequirementRecord,
  type RunCategory,
  type RunResult,
  type Shot,
  type StepRecord,
} from '../run/result.js';
import {
  applyStartOrientation,
  createSurface,
  ensureDevice,
  resetApp,
  toolVersions,
  type ReadyDevice,
} from '../device/manager.js';
import * as ios from '../device/ios-sim.js';
import * as iosPool from '../device/ios-pool.js';
import {
  appExecutable,
  currentCategories,
  scanFailedLookups,
  slimOn,
  type SlimReport,
} from '../device/ios-slim.js';
import * as android from '../device/android.js';
import * as androidPool from '../device/snapshots.js';
import { buildMobileReport, renderHtml } from '../report/qa-report.js';
import { run } from '../util/exec.js';
import {
  assertRepoRootCwd,
  loadModel,
  modelImageHeight,
  modelImageSize,
  modelImages,
  type Ask,
} from './model.js';
import { planSchema, requestValidPlan, validatePlan, type Plan } from './plan.js';
import {
  decisionJsonSchema,
  decisionSchema,
  labelOf,
  planJsonSchema,
  tapChain,
  toAction,
  verifyJsonSchema,
  verifySchema,
  type Check,
  type Decision,
} from './schemas.js';
import {
  captureNudge,
  describeForModel,
  elementLines,
  elementAtPoint,
  hasOverlappingActionables,
  holdsControls,
  offScreenLabel,
  treeChanges,
  treeContentKey,
  treeIsThin,
} from './observe.js';
import { occludedRefs } from './layers.js';
import { pickVerifyImages } from './verify-images.js';
import { snapCellToText } from './text-snap.js';
import { MOBILE_PLAN_PROMPT, MOBILE_VERIFY_PROMPT, NAMES_OTHER_APP } from './prompts.js';
import { MOBILE_VERIFY_PROMPT_V2, situationalGuidance } from './prompts-v2.js';
import { ARRIVING_MS, holdVerdictMs, waitingReason } from './arriving.js';
import {
  planActors,
  promptSet,
  reachesPhone,
  looksTwoParty,
  mobileControlPrompt,
  phoneToday,
  deviceFormOf,
  osVersionOf,
  type ActorState,
} from './actors.js';
import { ScreenIndex } from './screen.js';
import { isAppFailure, type AppError } from '../device/app-errors.js';
import { WarmReplayer, buildHash, loadMobileLock, resolveSignature, signatureOf } from './warm.js';

const flat = (n: UiNode): UiNode[] => [n, ...(n.children ?? []).flatMap(flat)];
/** An element whose centre is not on the screen at all (a row below the bottom edge, a carousel page beside it). */
export const offScreen = (b: UiNode['bounds'], vp: { w: number; h: number }): boolean => {
  const cx = b.x + b.w / 2,
    cy = b.y + b.h / 2;
  return b.w > 0 && b.h > 0 && (cy < 0 || cy > vp.h || cx < 0 || cx > vp.w);
};
/** An action aimed at an element of the observed tree (a position read off a stale tree is the risk; grid and text taps are not). */
const usesRef = (a: Action): boolean =>
  ('ref' in a && typeof (a as { ref?: unknown }).ref === 'string') ||
  (a.kind === 'drag' && ('ref' in a.from || (!!a.to && 'ref' in a.to)));
/** A checklist item that asks to open or tap a notification ("open the notification", "tap it when it arrives"): the only items for which tapNotification — which opens — is the right operation (the guard below). */
/** A counted action's target, for "the same one again": its ref, cell or text. */
// (the target only: a long press is recorded as a tap with long=true, so the kind would not match the next answer's)
const sameTargetOf = (a: {
  kind?: string;
  ref?: string | null;
  cell?: number | null;
  text?: string | null;
}) => a.ref ?? (a.cell != null ? `cell${a.cell}` : (a.text ?? ''));
/** Actions whose every occurrence counts (a tap counter, a long-press counter): repeated only on evidence. */
const COUNTED_KINDS = new Set([
  'tap',
  'tapAt',
  'tapBox',
  'tapCell',
  'tapText',
  'doubleTap',
  'longPress',
  'tripleTap',
  'twoFingerTap',
]);
/** A file's content hash, or null when it cannot be read (the image is then sent as is). */
const fileHash = (p: string): string | null => {
  try {
    return createHash('sha1').update(readFileSync(p)).digest('hex');
  } catch {
    return null;
  }
};
const OPENS_OR_TAPS_NOTIFICATION =
  /\b(open|tap|press|touch)(s|es|ed|ing)?\b[^.]{0,80}\bnotifications?\b|\bnotifications?\b[^.]{0,60}\b(open|tap|press|touch)(s|es|ed|ing)?\b/i;
/** The model client's and the spend ledger's refusals (src/model/ledger.ts, src/model.ts, src/openai-model.ts, the model gateway). */
export const MODEL_LIMIT =
  /\b(ledger|budget)\b|model-call limit|paid calls|cost reservation|in-flight charge|\bmodel (catalog|pricing|did not return|returned invalid)|\bopenai\b|model gateway|run timeout reached before model call/i;
type Capture = {
  id: string;
  observation: string;
  requirementIds: string[];
  subject: string;
  property: string;
  value: string;
  ref: string;
  element: string;
  signature?: unknown;
  screenshot?: string;
  /** The step before which this element was already on screen, unchanged (no evidence of that step's outcome). */ unchangedSince?: string;
  /** Element bounds in viewport units (the report outlines the region on the screenshot). */ bounds?: {
    x: number;
    y: number;
    w: number;
    h: number;
  };
};
type TurnRecord = { user: unknown; assistant: unknown };

export type BrainOptions = {
  out: string;
  log?: (m: string) => void;
  adapterOverride?: 'axe' | 'maestro' | 'adb';
  /** Warm run: path to a lock compiled from a passed cold run (`compile-lock`). */ lock?: string;
  /** External stop (SIGINT from the runner): the run ends after the current step with the evidence so far. */ signal?: AbortSignal;
  /** Leave rendering (overlay, review video, captions) for `render --run <dir>` (a container, after the runner uploaded the run). */ renderLater?: boolean;
};

export async function runBrain(req: MobileRequest, opts: BrainOptions): Promise<RunResult> {
  assertRepoRootCwd();
  const out = path.resolve(opts.out);
  for (const d of ['evidence', 'trees', 'video', 'model'])
    mkdirSync(path.join(out, d), { recursive: true });
  const logFile = path.join(out, 'run.log');
  // Incidents for the admin (job timeline, source 'runner'): recognised from the engine's and device layer's own log lines.
  const incidents: Array<{ type: string; at: string; data: Record<string, unknown> }> = [];
  const INCIDENT_LINES: Array<[RegExp, string]> = [
    [/^device \S+ is (offline|unauthorized)/, 'device_offline'],
    [/^launch: .* retrying/, 'launch_retry'],
    [/^starting emulator /, 'emulator_started'],
    [/(insufficient storage|INSTALL_FAILED).*retr|retrying install/i, 'install_retry'],
    [/recommends cold-only/, 'lock_cold_only'],
    // Video tools (ffmpeg): the run keeps the plain recording, but the Mac needs fixing (mobile-host.sh setup / check).
    [
      /^(tap overlay|review video: (normalising|part \d+|join)) failed|^tap overlay: |^review video: .*(ENOENT|spawn)/,
      'video_tools_failed',
    ],
    [/^video missing: /, 'video_missing'],
  ];
  const log = (m: string) => {
    const line = `${new Date().toISOString()} ${m}`;
    appendSafe(logFile, line + '\n');
    opts.log?.(redact(line));
    for (const [re, type] of INCIDENT_LINES)
      if (re.test(m) && !incidents.some((i) => i.type === type))
        incidents.push({
          type,
          at: new Date().toISOString(),
          data: { reason: redact(m).slice(0, 300) },
        });
  };
  writeSafe(path.join(out, 'request.json'), req);
  const runId = 'm' + randomUUID().slice(0, 8);
  const startedAt = new Date();
  const steps: StepRecord[] = [];
  const screens: RunResult['screens'] = [];
  const captures: Capture[] = [];
  const checks = new Map<string, Check>();
  let journal: string[] = [];
  let turns: TurnRecord[] = []; // swapped per actor (actors.ts)
  let actors: ActorState[] = [];
  let active = 0;
  const blackboard: Record<string, string> = {};
  const actorSwitches: Array<{ at: string; from: string; to: string; why: string; step: number }> =
    [];
  const promptStats: Array<{
    turn: number;
    actor: string | null;
    promptChars: number;
    inputChars: number;
  }> = [];
  const extraDevices: Array<{ actor: string; deviceId: string; name: string }> = [];
  let allocated: Array<{ runner: string; poolDevice: string | null }> = [];
  let main: { dev: ReadyDevice; s: NonNullable<typeof s> } = null as any;
  let category: RunCategory = 'passed';
  let error: string | null = null;
  let actions = 0;
  let observations = 0;
  let obsSerial = 0;
  let dev: ReadyDevice | null = null;
  let s: (Surface & { timings: Array<{ op: string; ms: number }> }) | null = null;
  let plan: Plan | null = null;
  let slim: SlimReport | null = null;
  const deviceLog = path.join(out, 'device.log');
  const tools = await toolVersions().catch(() => ({}));
  const abort = new AbortController();
  const deadline = setTimeout(() => abort.abort(), req.limits.maxMs);
  let stopRequested = false;
  opts.signal?.addEventListener(
    'abort',
    () => {
      stopRequested = true;
      log('stop requested: finishing after the current step');
      abort.abort();
    },
    { once: true },
  );

  // Model: V11's budgeted Luna client (shared ledger in development, per-run ledger in production), receipts in out/.
  const models = await loadModel();
  const preflight = models.budgetPreflight();
  log(
    `budget: ${JSON.stringify(preflight)}; run cap $${req.limits.maxCostUsd}, ${req.limits.maxModelCalls} calls`,
  );
  const model = models.runModel(
    out,
    runId,
    req.limits.maxCostUsd,
    req.limits.maxModelCalls,
    abort.signal,
  );
  // Sign-in accounts: passwords from the runner (QA_CREDENTIALS_FILE) only, registered for redaction before any model call;
  // the controller sees names and usernames and types them with typeCredential.
  const secrets: CredentialSecrets = await loadCredentials(
    (req.credentials ?? []).map((c) => ({
      name: c.name,
      username: c.username,
      site: c.site ?? null,
    })),
  );
  if (secrets.size)
    log(
      `credentials: ${[...secrets.keys()].join(', ')} (values redacted from every file and model input)`,
    );
  // V12 services (src/services/client.ts, shared with the web engine): the run's catalog from the platform (QA_SERVICES_URL, set
  // by the runner from the job claim) or the request's own list; each (service, action) is a controller tool. A failure to
  // load the platform's catalog is a run error, as on web; no catalog means no services and an unchanged controller.
  const svcSource = serviceSource();
  const svcLoaded = await loadServiceCatalog(runId, req.services ?? [], svcSource).catch((e) => {
    throw new Error(`services: ${(e as Error).message}`);
  });
  const services = new ServiceClient(runId, svcLoaded.catalog, out, svcSource, abort.signal);
  writeSafe(path.join(out, 'services.json'), {
    origin: svcLoaded.origin,
    catalog: svcLoaded.catalog,
    source: svcSource ? svcSource.base : null,
  });
  if (services.catalog.length)
    log(
      `services (${svcLoaded.origin}): ${services.tools.map((t) => t.service + '.' + t.action).join(', ')}`,
    );
  /** Await re-call guard (owner note 2026-10-18): the same service.action asked again right after a successful answer, with no
   *  action in between, is refused once — the controller already has what it asked for. */
  let lastService: { key: string; stepCount: number; refused: boolean } | null = null;
  let namedBefore = 0,
    emptyReads = 0,
    treeCollapseNoted = false; // (the app's tree emptying under the tester: see the observe loop)
  // Every model input is redacted (a screen can echo a typed secret back); images are screenshots, where secure fields are masked.
  // (engine:* timings: where a turn's seconds go besides the device — fin1102 measured 5.2 s between model calls against 2.9 s of device ops)
  const timed = async <T>(op: string, f: () => Promise<T>): Promise<T> => {
    const t = Date.now();
    try {
      return await f();
    } finally {
      s?.timings.push({ op, ms: Date.now() - t });
    }
  };
  const ask: Ask = async (prompt, input, purpose, images) => {
    const im =
      images &&
      (await timed('engine:model-images', () =>
        modelImages(images, undefined, dev?.viewport.scale),
      ));
    return timed(`model:${purpose}`, () =>
      model.ask(prompt, forModel(input, [...secrets.keys()]), purpose, im),
    );
  };
  const calls = () => Number(model.usage().calls ?? 0);

  const shot = async (name: string): Promise<Shot | undefined> => {
    try {
      const sc = await s!.screenshot();
      const p = `evidence/${name}.png`;
      writeFileSync(path.join(out, p), sc.bytes);
      return { path: p, width: sc.w ?? 0, height: sc.h ?? 0 };
    } catch (e) {
      log(`screenshot ${name} failed: ${(e as Error).message}`);
      return undefined;
    }
  };
  const screenIndex = new ScreenIndex();
  const resolveTapText = async (
    a: { kind: 'tapText'; text: string; long?: boolean },
    obs: Observation,
    png: string | null,
  ): Promise<Action> => {
    const q = a.text
      .normalize('NFKC')
      .replace(/[’‘]/g, "'")
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase();
    const onTop = !obs.app.foreground || req.platform === 'android' || !obs.outside; // the tree is the screen's top layer
    const named = onTop
      ? flat(obs.tree).filter(
          (n) =>
            n.bounds.w > 0 &&
            n.bounds.h > 0 &&
            (n.name ?? '')
              .normalize('NFKC')
              .replace(/[’‘]/g, "'")
              .replace(/\s+/g, ' ')
              .trim()
              .toLowerCase() === q,
        )
      : [];
    const pct = (x: number, y: number) => ({
      kind: 'tapAt' as const,
      x: Math.round(x * 1000) / 10,
      y: Math.round(y * 1000) / 10,
      ...(a.long ? { long: true } : {}),
    });
    // One element with those words: tapped as that element (the adapter can then press it through accessibility, which
    // reaches menus a touch at its position goes through — the Home Screen's Edit menu, 2026-10-21).
    if (named.length === 1)
      return { kind: 'tap', ref: named[0]!.ref, ...(a.long ? { long: true } : {}) };
    if (!png) throw new Error('tapText: no screenshot this turn to find the text on');
    const hit = findText(await ocr(png), a.text);
    if ('error' in hit) throw new Error(`tapText: ${hit.error}`);
    log(
      `tapText "${a.text}" → "${hit.matched}" at ${Math.round((hit.box.x + hit.box.w / 2) * 100)}%,${Math.round((hit.box.y + hit.box.h / 2) * 100)}%`,
    );
    return pct(hit.box.x + hit.box.w / 2, hit.box.y + hit.box.h / 2);
  };
  // The log drain after an action (device/app-errors: app state, logs) runs while the next observation is read, and is
  // awaited before that observation is used, so a crash still lands on the step it followed (opt1: 450 ms per action).
  let pendingDrain: Promise<unknown> | null = null;
  const observe = async (): Promise<{
    id: string;
    obs: Observation;
    shotPath?: string;
    template: string;
    templateSeen: number;
    templateNew: boolean;
  }> => {
    const o = await s!.observe();
    observations++;
    if (pendingDrain) {
      await pendingDrain;
      pendingDrain = null;
    }
    const id = `o${++obsSerial}`;
    const t0 = Date.now();
    const t = screenIndex.assign(o, id);
    s!.timings.push({ op: 'engine:template', ms: Date.now() - t0 });
    writeSafe(path.join(out, `trees/${id}.json`), {
      ...o,
      template: t.template.id,
      templateSimilarity: Math.round(t.similarity * 100) / 100,
      parts: [...t.parts].sort(),
    });
    screens.push({
      id,
      screenKey: `${o.screenKey} @${t.template.id}`,
      nodes: flat(o.tree).length,
      step: id,
    });
    liveScreen = `${o.screenKey.split('#')[0]} · ${t.template.id}`;
    const sc = await shot(id);
    return {
      id,
      obs: o,
      shotPath: sc?.path,
      template: t.template.id,
      templateSeen: t.template.seen,
      templateNew: t.isNew,
    };
  };
  // App crashes, hangs, exceptions and unexpected exits the device reported (device/app-errors.ts), each tied to the step
  // whose action came before it. New ones wait in pendingAppErrors for the next turn: a crash or hang ends the run as a
  // FAIL there; the rest is told to the controller.
  const appErrors: AppError[] = [];
  let pendingAppErrors: AppError[] = [];
  const appPids = new Set<number>(); // every pid the app under test ran as (the slim guard asks launchd.log about them)
  const drainLogs = async (
    step: string | null = steps.filter((x) => x.kind === 'act').at(-1)?.id ?? null,
    expectExit = false,
  ) => {
    try {
      const ev = await s!.evidence({ expectExit });
      if (ev.logs?.length) appendSafe(deviceLog, ev.logs.join('\n') + '\n');
      if (typeof ev.process?.pid === 'number') appPids.add(ev.process.pid);
      for (const e of ev.appErrors ?? []) {
        const r = { ...e, step, at: new Date().toISOString() };
        appErrors.push(r);
        pendingAppErrors.push(r);
        log(`app ${e.kind}${step ? ` after ${step}` : ''}: ${e.summary}`);
      }
      return ev.process;
    } catch {
      return undefined;
    }
  };
  const appFailureText = (e: AppError) => {
    const st = steps.find((x) => x.id === e.step);
    return `[app-${e.kind}] The app ${e.kind === 'hang' ? 'stopped responding' : 'crashed'}${st ? ` after ${st.id} (${st.label})` : ''}: ${e.summary.replace(/^App (crashed|killed for not responding \(watchdog\)): /, '')}`.slice(
      0,
      600,
    );
  };
  const nodeOf = (obs: Observation, ref: string) => flat(obs.tree).find((n) => n.ref === ref);
  const describe = (n?: UiNode) =>
    n
      ? `${n.role}${n.name ? ` "${n.name}"` : ''}${n.value !== undefined ? ` = "${n.value}"` : ''}${n.id ? ` #${n.id}` : ''}`
      : '(unknown)';

  const verify = async (
    ids: string[],
    current: { id: string; shotPath?: string },
    again = false,
  ): Promise<Check[]> => {
    const assigned = plan!.obligations.filter((o) => ids.includes(o.id));
    // Evidence (brain/verify-images.ts): each assigned id's capture screenshots and the screens after and before its
    // tagged actions, shared out fairly; then the other captures (the verifier decides relevance). Up to 12 images for a
    // few ids when the model's copies are shrunk (brain/model.ts: 12 at 1400 px cost less than 4 did at native size), 8 at
    // native; a final check of many ids gets two per id, up to twice that.
    const done = steps.filter((st) => st.kind === 'act' && st.status === 'done');
    const pick = pickVerifyImages({
      ids,
      current: current.id,
      base: modelImageHeight() > 0 && modelImageHeight() <= 1600 ? 12 : 8,
      captures,
      steps: done.map((st) => ({
        id: st.id,
        tree: st.tree,
        after: !!st.after,
        requirements: st.requirements,
      })),
    });
    const picked = pick.map((id) => {
      const st = id.endsWith('-after') ? done.find((x) => `${x.id}-after` === id) : undefined;
      return {
        id,
        path: st ? path.join(out, st.after!.path) : path.join(out, `evidence/${id}.png`),
      };
    });
    // The same picture under two ids (a capture's observation is the screen an action just left, step-02-after = o3) goes
    // once; the verifier is told the other ids it stands for. fin1102: 35% of the images a verify call sent were
    // pixel-identical to another in the same call (17.4 → 11.3 images).
    const byHash = new Map<string, string>();
    const sameAs: Record<string, string> = {};
    const images = picked.filter((i) => {
      const h = fileHash(i.path);
      if (!h) return true;
      const first = byHash.get(h);
      if (first) {
        sameAs[i.id] = first;
        return false;
      }
      byHash.set(h, i.id);
      return true;
    });
    if (Object.keys(sameAs).length)
      log(
        `verify: ${picked.length} images, ${images.length} sent (${Object.entries(sameAs)
          .map(([a, b]) => `${a}=${b}`)
          .join(', ')})`,
      );
    const raw = await ask(
      promptSet() === 'v2' ? MOBILE_VERIFY_PROMPT_V2 : MOBILE_VERIFY_PROMPT,
      {
        originalRequest: req.scenario,
        assigned,
        allObligations: plan!.obligations.map((o) => ({ id: o.id, requirement: o.requirement })),
        captures: captures.map(({ screenshot: _s, ...c }) => c),
        trace: steps
          .filter((st) => st.kind === 'act')
          .map((st) => ({
            id: st.id,
            label: st.label,
            requirements: st.requirements,
            screenBefore: st.tree,
            screenshotAfter: st.after ? `${st.id}-after` : null,
            status: st.status,
            detail: st.detail ?? null,
            // What the action visibly did (controller's judgement on the next screen; tree changes): a tap that missed shows no effect.
            ...(st.effect
              ? { effect: `${st.effect.assessment}: ${st.effect.evidence}`.slice(0, 240) }
              : {}),
            ...(st.changes ? { treeChanged: !st.changes.none } : {}),
            ...(st.receipt && 'process' in st.receipt ? { processAfter: st.receipt.process } : {}),
            ...(st.receipt && 'fact' in st.receipt ? { deviceFact: st.receipt.fact } : {}),
          })),
        ...(steps.some((st) => st.kind === 'service')
          ? {
              services: steps
                .filter((st) => st.kind === 'service')
                .map((st) => ({ id: st.id, requirements: st.requirements, ...(st.service ?? {}) })),
              servicesNote:
                'services are the service-agent exchanges of this run (email, sms, call, http): what the tester asked, what the agent answered and the values it extracted, with an evidence reference on the platform. Cite a service record by its id like a step: an email or SMS that arrived is proven by its exchange, not by a screenshot.',
            }
          : {}),
        ...(appErrors.length
          ? {
              appErrors: appErrors.map((e) => ({
                kind: e.kind,
                summary: e.summary,
                afterStep: e.step,
              })),
              appErrorsNote:
                'appErrors are errors the device reported for the app under test (an exception it logged, its process ending): facts about the app. A requirement that the app work without errors is not met when one is listed.',
            }
          : {}),
        traceIsComplete: true,
        phoneToday: phoneToday(),
        device: `${req.platform}${osVersionOf(dev?.name) ? ` ${req.platform === 'android' ? 'API' : 'iOS'} ${osVersionOf(dev?.name)}` : ''}`,
        note: "phoneToday is the phone's date now: tomorrow, next Monday and the like count from it. deviceFact is what the phone itself reported during that action, read from the system (the notifications listed, the notification opened with its title and text): evidence of what arrived. processAfter on launch/terminate steps are device facts (installed/running/pid/foreground) read right after the action: judge app lifecycle from them. After a terminate, the screen shows whatever was behind the app (another app or the launcher); that screenshot is not evidence about the app under test.",
        screenshots: images.map((i) => i.id),
        ...(Object.keys(sameAs).length
          ? {
              sameScreenshot: sameAs,
              sameScreenshotNote:
                'sameScreenshot: id → the attached image it is pixel-identical to (not attached twice); cite either id',
            }
          : {}),
        currentObservation: current.id,
        responseSchema: verifyJsonSchema(),
      },
      'verify',
      images,
    );
    const parsed = verifySchema.parse(raw);
    for (const c of parsed.checks) {
      if (!ids.includes(c.id)) continue;
      const prev = checks.get(c.id);
      if (prev?.status === 'mismatch') continue;
      checks.set(c.id, c);
      log(`verifier ${c.id}: ${c.status} — ${c.reason.slice(0, 160)}`);
    }
    void live?.step(null, liveChecks(), null);
    // An assigned id the verifier left out of its answer (g1103 Android 13 tablet gestures: 18 of 19 ids in the final
    // check, dropped_verify missing, the run ended "unchecked" with every item evidenced) is asked about once more, on
    // its own; a second omission stands.
    const left = ids.filter((id) => !parsed.checks.some((c) => c.id === id));
    if (left.length && !again && left.length < ids.length) {
      log(
        `verifier left ${left.length} of ${ids.length} assigned id(s) unanswered (${left.join(', ')}): asked again for those`,
      );
      const more = await verify(left, current, true);
      return [...parsed.checks, ...more];
    }
    return parsed.checks;
  };

  let replay: WarmReplayer | null = opts.lock
    ? new WarmReplayer(loadMobileLock(opts.lock, req))
    : null;
  // Run mode decided when the lock was compiled: a cold-only lock is not replayed (the run plans and drives cold).
  let modeNote: string | null = null;
  if (replay && replay.lock.mode.recommend === 'cold-only') {
    modeNote = `warm lock ${replay.lock.id} recommends cold-only: ${replay.lock.mode.reason}`;
    log(modeNote);
    replay = null;
  }
  let warmSummary: RunResult['warm'] | undefined;
  const summarizeWarm = (): RunResult['warm'] | undefined =>
    replay
      ? {
          lockId: replay.lock.id,
          coldRunId: replay.lock.coldRunId,
          coldBuild: replay.lock.build
            ? `${replay.lock.build.path} ${replay.lock.build.hash.slice(0, 12)}`
            : null,
          steps: replay.lock.steps.length,
          replayed: replay.replayed,
          fallbacks: replay.fallbacks,
          completed: replay.cursor >= replay.lock.steps.length,
          events: replay.events,
          changes: replay.changes,
        }
      : warmSummary;
  let build: RunResult['build'] = null;
  let egress: RunResult['egress'] = null;
  let videoStartedAt = 0;
  let videoZero = 0;
  const fingerTrails = new Map<string, FingerPath[]>();
  const actDoneAt = new Map<string, number>();
  let startViewport: { w: number; h: number; scale: number } | null = null;
  let planningSource: RunResult['planning'] = null;
  let gridSpec: GridSpec | null = null;
  let sentImage: SentImage | null = null;
  let gridWanted = false;
  let zoomNext: GridSpec | null = null;
  let lastCell: number | null = null;
  let lastActObs: { obs: Observation; template: string } | null = null;
  let placedFiles: Array<{ name: string; where: string | null; note?: string }> = [];
  let live: MobileLive | null = null;
  let livePhase = 'starting';
  let liveScreen = '';
  const liveState = () => ({
    phase: livePhase,
    step: steps.length,
    label: steps[steps.length - 1]?.label ?? null,
    url: liveScreen,
    calls: calls(),
    actions,
    costUsd: Number(model.usage().knownCostUsd ?? model.usage().costUsd ?? 0) || null,
    checks: {
      verified: [...checks.values()].filter((c) => c.status === 'verified').length,
      total: plan?.obligations.length ?? 0,
    },
    captures: captures.length,
    elapsedMs: Date.now() - startedAt.getTime(),
    device: dev?.name,
  });
  const liveChecks = () =>
    (plan?.obligations ?? []).slice(0, 30).map((o) => {
      const c = checks.get(o.id);
      return {
        id: o.id,
        text: o.requirement.slice(0, 160),
        status:
          c?.status === 'verified'
            ? ('verified' as const)
            : c?.status === 'mismatch'
              ? ('failed' as const)
              : ('open' as const),
        reason: c?.reason?.slice(0, 300) ?? null,
      };
    });
  if (req.build) {
    try {
      build = { path: path.basename(req.build), hash: buildHash(req.build) };
      log(`build ${build.path} sha256 ${build.hash.slice(0, 12)}…`);
    } catch (e) {
      log(`build hash failed: ${(e as Error).message}`);
    }
  }
  if (replay?.lock.build && build && replay.lock.build.hash !== build.hash) {
    log(
      `warm: lock came from build ${replay.lock.build.path} ${replay.lock.build.hash.slice(0, 12)}; this run installs ${build.path} ${build.hash.slice(0, 12)} — steps that no longer resolve fall back to the controller`,
    );
    replay.events.push(
      `build differs from the lock's (${replay.lock.build.hash.slice(0, 12)} → ${build.hash.slice(0, 12)})`,
    );
  }
  const lockInfo = replay
    ? { lockId: replay.lock.id, coldRunId: replay.lock.coldRunId, steps: replay.lock.steps.length }
    : null;
  try {
    dev = await ensureDevice({ ...req, adapter: opts.adapterOverride ?? req.adapter }, log);
    log(`device ${dev.name} (${dev.deviceId}) via ${dev.adapter}`);
    // 1. Plan from the request only (no screen yet).
    if (replay) {
      plan = replay.lock.plan;
      log(
        `warm: lock ${replay.lock.id} from cold run ${replay.lock.coldRunId} — ${replay.lock.steps.length} steps, plan reused (${plan.obligations.length} obligations)`,
      );
    } else if (req.contract) {
      // The customer's approved checklist (composer): judged exactly as confirmed; a contract that no longer validates
      // against the text falls back to planning (recorded).
      try {
        plan = validatePlan(
          {
            obligations: req.contract.obligations.map(
              ({ id, kind, requirement, sourceQuote, phase, dependsOn, preconditions }) => ({
                id,
                kind,
                requirement,
                sourceQuote,
                phase,
                dependsOn: dependsOn ?? [],
                ...(preconditions ? { preconditions } : {}),
              }),
            ),
          },
          req.scenario,
        );
        planningSource = { source: 'approved', rejected: null };
        log(`plan: approved checklist (${plan.obligations.length} obligations)`);
      } catch (e) {
        planningSource = {
          source: 'planned',
          rejected: { source: 'approved', reason: (e as Error).message.slice(0, 300) },
        };
        log(
          `approved checklist rejected: ${(e as Error).message.slice(0, 160)}; planning from the text`,
        );
        plan = await requestValidPlan(ask, MOBILE_PLAN_PROMPT, req.scenario, {
          originalRequest: req.scenario,
          responseSchema: planJsonSchema(planSchema),
        });
      }
    } else
      plan = await requestValidPlan(ask, MOBILE_PLAN_PROMPT, req.scenario, {
        originalRequest: req.scenario,
        responseSchema: planJsonSchema(planSchema),
      });
    writeSafe(path.join(out, 'plan.json'), plan);
    log(`plan: ${plan.obligations.length} obligations`);
    // Actors (actors.ts): one planning call when the request reaches outside the app; cold runs only (a warm lock
    // carries its own actors). Single-actor runs are unchanged.
    if (
      !replay &&
      (process.env.QA_SYSTEM_ACTOR === '1'
        ? reachesPhone(req.scenario)
        : looksTwoParty(req.scenario))
    ) {
      // An app actor and a system actor on the same phone cost a handover (two or three model calls) every time the
      // turn passes, for no gain: one controller knows the app and the phone (device ops, recipes, howTo) and did the
      // same requests in half the calls (canary 2026-10-22: 117 s / 11 calls single vs 208 s / 21 calls split). Actors
      // stay for a second person or a second phone (QA_SYSTEM_ACTOR=1 keeps the split for comparison).
      const keep = (p: ActorState[] | null) =>
        p &&
        (process.env.QA_SYSTEM_ACTOR === '1' ||
          p.some((a) => a.kind === 'user' || a.isolation === 'instance'))
          ? p
          : (p && log(`actors: ${p.map((a) => a.kind).join(' + ')} on one phone → one controller`),
            null);
      try {
        const planned = keep(await planActors(ask, req.scenario, plan, log));
        if (planned) {
          actors = planned;
          actors[0]!.journal = journal;
          actors[0]!.turns = turns;
          log(
            `actors: ${actors.map((a) => `${a.name} (${a.kind}: ${a.obligations.join(',')})`).join('; ')}`,
          );
        }
      } catch (e) {
        log(`actor planning failed: ${(e as Error).message.slice(0, 200)}; single actor`);
      }
    } else if (replay?.lock.actors?.length) {
      actors = replay.lock.actors.map((a) => ({ ...a, journal: [], turns: [] }));
      actors[0]!.journal = journal;
      actors[0]!.turns = turns;
      log(`actors (warm): ${actors.map((a) => a.name).join(', ')}`);
    }
    if (!actors.length)
      actors = [
        {
          name: 'app',
          role: 'the tester',
          kind: 'app',
          isolation: 'device',
          obligations: plan.obligations.map((o) => o.id),
          journal,
          turns,
        },
      ];
    writeSafe(path.join(out, 'actors.json'), {
      actors: actors.map(({ journal: _j, turns: _t, ...a }) => a),
      blackboard,
      switches: actorSwitches,
    });
    const isVerified = (id: string) => checks.get(id)?.status === 'verified';
    // Items an actor said it finished (handed over): enough for the turn order. They are verified once, at the end, with
    // everything else — a verifier call at every handover doubled the model calls and the run time (2026-10-22).
    const claimed = new Set<string>();
    const isDone = (id: string) => isVerified(id) || claimed.has(id);
    // The checklist is in the request's order: with several actors, an item waits for the earlier items of the other
    // actors (turn Airplane mode on → the app shows offline → turn it off), even when the planner left dependsOn empty.
    const ownerOf = (id: string) => actors.find((a) => a.obligations.includes(id))?.name;
    const earlierOthers = (o: Plan['obligations'][number]) => {
      const me = ownerOf(o.id),
        i = plan!.obligations.findIndex((x) => x.id === o.id);
      return actors.length > 1
        ? plan!.obligations
            .slice(0, Math.max(0, i))
            .filter((x) => x.kind !== 'constraint' && ownerOf(x.id) !== me)
            .map((x) => x.id)
        : [];
    };
    const waitingFor = (o: Plan['obligations'][number]) =>
      earlierOthers(o).filter((id) => !isDone(id));
    // Items that wait for other actors are left out of an actor's checklist (a model told to wait still did them: Airplane
    // mode on and straight off again before the app had looked, 2026-10-21) — except, while the screen is outside the app,
    // the actor's first open item (the permission prompt it answers shows before the app's tap is verified).
    const obligationsFor = (a: ActorState, outsideNow = false) => {
      const first = plan!.obligations.find(
        (o) => a.obligations.includes(o.id) && o.kind !== 'constraint' && !isDone(o.id),
      )?.id;
      return plan!.obligations
        .filter(
          (o) =>
            (a.obligations.includes(o.id) || o.kind === 'constraint') &&
            (o.kind === 'constraint' ||
              isDone(o.id) ||
              !waitingFor(o).length ||
              (outsideNow && o.id === first)),
        )
        .map((o) =>
          o.kind !== 'constraint' && !isDone(o.id) && waitingFor(o).length
            ? { ...o, waitingFor: waitingFor(o) }
            : o,
        );
    };
    /** How many of this actor's items wait for the other actors (left out of its checklist for now). */
    const laterFor = (a: ActorState, outsideNow = false) => {
      const shown = new Set(obligationsFor(a, outsideNow).map((o) => o.id));
      return a.obligations.filter((id) => !shown.has(id) && !isDone(id)).length;
    };
    const readyWork = (a: ActorState) =>
      plan!.obligations.filter(
        (o) =>
          a.obligations.includes(o.id) &&
          o.kind !== 'constraint' &&
          !isDone(o.id) &&
          [...o.dependsOn, ...(o.preconditions ?? []), ...earlierOthers(o)].every(isDone),
      );
    const nextActor = (exclude: number) =>
      actors.findIndex((a, i) => i !== exclude && readyWork(a).length > 0);
    // Instance isolation: an actor with its own simulator (a fresh clone of the golden iPhone, the build installed, the app
    // launched the same way). Set up on first use; the active surface `s` and device `dev` are swapped on every switch.
    const mainDevice = () => ({ dev: dev!, s: s! });
    // Where a second phone comes from: the slots the control plane held for this job (QA_EXTRA_DEVICES, their pool
    // devices), else — development only, QA_ALLOW_ADHOC_INSTANCE=1 (mobile-job.sh) — a fresh clone of the golden phone.
    // A fleet job that was allocated one phone never boots another one: capacity is the allocator's, not the engine's.
    allocated = (() => {
      try {
        return JSON.parse(process.env.QA_EXTRA_DEVICES ?? '[]');
      } catch {
        return [];
      }
    })();
    const lentOut = new Set<string>(); // allocated phones already given to an actor
    const ensureInstance = async (a: ActorState) => {
      if (a.isolation !== 'instance' || a.surface) return;
      const lent = allocated.find((d) => d.poolDevice && !lentOut.has(d.poolDevice));
      if (lent?.poolDevice) lentOut.add(lent.poolDevice);
      let udid: string;
      if (req.platform === 'android') {
        // Android: the sibling slot's pool emulator (allocated by the control plane; its serial is the slot's poolDevice)
        // is reset in place to "clean + this build" (snapshots.resetToBuild) and used as the actor's phone. The slot starts
        // a fresh emulator for its own next job, so nothing is left to restore. No ad-hoc second emulator: a fleet job
        // declares "devices: 2" instead.
        if (!lent?.poolDevice)
          throw new Infra(
            `actor ${a.name} needs its own phone but this job was allocated ${1 + allocated.length}: set the test's "devices" to 2 so the allocator lends a sibling slot's emulator`,
          );
        const serial = lent.poolDevice;
        if (!(await android.listDevices()).some((x) => x.serial === serial && x.state === 'device'))
          throw new Infra(
            `actor ${a.name}: the allocated emulator ${serial} (slot ${lent.runner}) is not running on this host`,
          );
        log(`actor ${a.name}: allocated emulator ${serial} (slot ${lent.runner})`);
        if (req.build) {
          try {
            log(`actor ${a.name}: ${await androidPool.resetToBuild(serial, req.build, log)}`);
          } catch (e) {
            log(
              `actor ${a.name}: snapshot reset failed (${(e as Error).message}); installing ${req.build} in place`,
            );
            await android.install(serial, req.build);
            await android.waitOnline(serial);
          }
        }
        await android.prepareForRun(serial);
        const model = (
            await android.adb(serial, ['shell', 'getprop', 'ro.product.model'], 10_000)
          ).stdout.trim(),
          sdk = (
            await android.adb(serial, ['shell', 'getprop', 'ro.build.version.sdk'], 10_000)
          ).stdout.trim();
        const d: ReadyDevice = {
          platform: 'android',
          deviceId: serial,
          name: `${model} · API ${sdk}`,
          adapter: dev!.adapter,
          viewport: dev!.viewport,
        };
        const sf = createSurface(req, d);
        await sf.ready();
        const l = await sf.act({
          kind: 'launch',
          appId: req.appId,
          reset: false,
          permissions: req.launch.permissions,
          args: req.launch.args,
          env: req.launch.env,
          extras: req.launch.extras,
          activity: req.launch.activity,
        });
        if (!l.applied)
          throw new Infra(`actor ${a.name}: launch on its emulator failed: ${l.error}`);
        await new Promise((r) => setTimeout(r, 1500));
        a.device = d;
        a.surface = sf;
        extraDevices.push({ actor: a.name, deviceId: serial, name: d.name });
        return;
      }
      if (lent?.poolDevice) {
        const sim = (await ios.listSimulators()).find(
          (x) => x.name === lent.poolDevice && x.isAvailable,
        );
        if (!sim)
          throw new Infra(
            `actor ${a.name}: the allocated phone ${lent.poolDevice} (slot ${lent.runner}) is not on this host`,
          );
        udid = sim.udid;
        log(`actor ${a.name}: allocated phone ${lent.poolDevice} (slot ${lent.runner})`);
        iosPool.markUsed(udid); // that slot replaces its phone before its next job
      } else if (process.env.QA_ALLOW_ADHOC_INSTANCE === '1') {
        const name = `qa-actor-${a.name}`;
        log(`actor ${a.name}: fresh simulator ${name} (ad-hoc instance; development only)`);
        udid = await iosPool.freshPhone(name, log, { scenario: req.scenario, build: req.build });
      } else
        throw new Infra(
          `actor ${a.name} needs its own phone but this job was allocated ${1 + allocated.length}: set the test's "devices" to 2 so the allocator holds a second slot`,
        );
      const sim = (await ios.listSimulators()).find((x) => x.udid === udid);
      if (!sim) throw new Infra(`simulator ${udid} for actor ${a.name} is not listed`);
      if (sim.state !== 'Booted') await ios.boot(udid);
      const d: ReadyDevice = {
        platform: 'ios',
        deviceId: udid,
        name: `${sim.name} · ${sim.runtime.split('.').pop()}`,
        adapter: dev!.adapter,
        viewport: dev!.viewport,
      };
      if (req.build) {
        log(`actor ${a.name}: installing ${req.build}`);
        await ios.install(udid, req.build);
      }
      const sf = createSurface(req, d);
      await sf.ready();
      const l = await sf.act({
        kind: 'launch',
        appId: req.appId,
        reset: false,
        permissions: req.launch.permissions,
        args: req.launch.args,
        env: req.launch.env,
        extras: req.launch.extras,
        activity: req.launch.activity,
      });
      if (!l.applied)
        throw new Infra(`actor ${a.name}: launch on its simulator failed: ${l.error}`);
      await new Promise((r) => setTimeout(r, 1500));
      a.device = d;
      a.surface = sf;
      extraDevices.push({ actor: a.name, deviceId: udid, name: d.name });
    };
    // Whether the active actor has been on the app's own screen since it was switched in (it starts there).
    let inAppSinceSwitch = true;
    const switchActor = (to: number, why: string) => {
      inAppSinceSwitch = false;
      const from = actors[active]!;
      from.journal = journal;
      from.turns = turns;
      const next = actors[to]!;
      active = to;
      journal = next.journal;
      turns = next.turns as TurnRecord[];
      if (next.isolation === 'instance' && next.surface) {
        s = next.surface as typeof s;
        dev = next.device as ReadyDevice;
      } else if (from.isolation === 'instance') {
        ({ dev, s } = main);
      }
      if (dev) live?.setDevice(dev.deviceId); // the live view follows the active actor's phone
      actorSwitches.push({
        at: new Date().toISOString(),
        from: from.name,
        to: next.name,
        why,
        step: steps.length,
      });
      writeSafe(path.join(out, 'actors.json'), {
        actors: actors.map(({ journal: _j, turns: _t, ...a }) => ({
          ...a,
          turns: (_t as unknown[]).length,
        })),
        blackboard,
        switches: actorSwitches,
      });
      log(`actor → ${next.name}: ${why}`);
      return next;
    };
    // 2. Device ready, app fresh.
    if (req.launch.reset) {
      log('app-only reset');
      await resetApp(req, dev, log);
    }
    // Test files: where the app's pickers look (Downloads / Pictures / Photos), so upload steps have something to choose.
    if (req.files?.length)
      placedFiles = await placeFiles(dev.platform, dev.deviceId, req.files, log);
    // Egress (proxy manager, via the runner): the exit's timezone, language and location on the device; iOS gets them as
    // launch arguments/environment of the app, so every relaunch keeps them.
    const egressPlan = loadPublicEgress();
    if (egressPlan) {
      const fp = await applyFingerprint(dev.platform, dev.deviceId, req.appId, egressPlan, log);
      if (fp.launchArgs.length) req.launch.args = [...(req.launch.args ?? []), ...fp.launchArgs];
      if (Object.keys(fp.launchEnv).length)
        req.launch.env = { ...(req.launch.env ?? {}), ...fp.launchEnv };
      egress = {
        ...egressPlan,
        applied: {
          network: process.env.QA_EGRESS_NETWORK ?? fp.network,
          timezone: fp.timezone,
          locale: fp.locale,
          location: fp.location,
        },
      };
      log(
        `egress: ${egress.mode}${egress.label ? ` (${egress.label})` : ''} — ${egress.applied.network}`,
      );
    }
    s = createSurface(req, dev);
    await s.ready();
    // The starting orientation once more now that the adapter is connected: Maestro's driver puts an Android device back
    // in its own orientation when it starts (a1105: set after the reset, the phone still ran in portrait).
    if (req.device.orientation) await applyStartOrientation(req, dev, log);
    // Live view (runner jobs): ≤ 4 fps frames, paused while an action is sent; nothing stored.
    const lc = liveConfig();
    if (lc) {
      live = new MobileLive({
        ...lc,
        platform: dev.platform,
        deviceId: dev.deviceId,
        state: liveState,
      });
      live.start();
      livePhase = 'running';
      log(`live view on (≤ ${lc.fps} fps)`);
    }
    if (req.video) {
      await s.startVideo(path.join(out, 'video/run.mp4'));
      videoStartedAt = videoZero = Date.now();
    } // startVideo resolves once the recorder is really recording
    // The emulator's adb transport can still report "device offline" for a few seconds right after the reset's install
    // even though get-state said "device": retry the launch a few times before calling the device unavailable.
    let launch = await s.act({
      kind: 'launch',
      appId: req.appId,
      reset: false,
      permissions: req.launch.permissions,
      args: req.launch.args,
      env: req.launch.env,
      extras: req.launch.extras,
      activity: req.launch.activity,
    });
    for (
      let attempt = 1;
      !launch.applied &&
      /offline|unreachable|not found|no devices/i.test(launch.error ?? '') &&
      attempt <= 4;
      attempt++
    ) {
      log(`launch: ${launch.error?.slice(0, 80)} — retrying in 5 s (${attempt}/4)`);
      await new Promise((r) => setTimeout(r, 5000));
      launch = await s.act({
        kind: 'launch',
        appId: req.appId,
        reset: false,
        permissions: req.launch.permissions,
        args: req.launch.args,
        env: req.launch.env,
        extras: req.launch.extras,
        activity: req.launch.activity,
      });
    }
    actions++;
    if (!launch.applied) throw new Infra(`launch failed: ${launch.error}`);
    // (and once more after the launch: Maestro's launchApp, used when permissions are set, may put the device back too;
    // an iPhone turns only once the app is in front)
    if (req.device.orientation) await applyStartOrientation(req, dev, log, true);
    await new Promise((r) => setTimeout(r, 1500));
    steps.push({
      id: 'step-00',
      index: 0,
      kind: 'act',
      label: 'launch',
      status: 'done',
      requirements: [],
      action: { kind: 'launch' },
      at: new Date().toISOString(),
      ms: 0,
    });
    main = mainDevice();

    // Apps reopen where they were left (iOS state restoration, a task kept by Android): Photos came back on a photo with
    // its Info open, Contacts on a contact card (device-pack mapping). Before a replay, a screen off the saved route is
    // walked back — the screen's own Back / Close / Cancel / Done (Android: the back key) — up to three times.
    if (replay && !replay.onRoute(await s.observe())) {
      for (let k = 0; k < 3; k++) {
        const o = await s.observe();
        if (replay.onRoute(o)) break;
        const behind = occludedRefs(o),
          top = flat(o.tree).filter(
            (n) =>
              n.bounds.w > 0 &&
              !behind.has(n.ref) &&
              n.bounds.y < o.viewport.h * 0.2 &&
              n.role === 'button' &&
              /^(back|close|cancel|done|navigate up)$/i.test((n.name ?? '').trim()),
          );
        const how = top[0] ? `tap ${top[0].name}` : req.platform === 'android' ? 'back key' : null;
        if (!how) break;
        const r = top[0]
          ? await s.act({ kind: 'tap', ref: top[0].ref })
          : await s.act({ kind: 'back' });
        actions++;
        log(`warm start: the app opened off the saved route — ${how}`);
        journal.push(`warm start: off the saved route, ${how}`);
        if (!r.applied) break;
        await new Promise((res) => setTimeout(res, 1200));
      }
    }

    // 3. The loop.
    let feedback: Record<string, unknown> = {
      lastAction: null,
      note: 'app launched by the engine',
    };
    let looksSinceAct = 0;
    let lastActCheckpoint = false; // observations since the last action; whether the controller marked it as one whose outcome matters
    let beforeLastAct: { step: string; texts: Set<string> } | null = null; // the elements on screen when the last action was decided
    let heldFor: { step: string | null; n: number } = { step: null, n: 0 };
    // A small control the element list does not show (the close X of an overlay) is first tapped at the centre of its
    // grid cell, misses, and is then hit through the close-up: the point that worked is kept for its cell, so the next
    // tap on that cell goes there at once (j_mwehaa59307df2bfa8: cell 6 missed, zoom, cell 16 hit - three times over).
    const cellFix = new Map<number, { x: number; y: number }>();
    // An element whose tap changed nothing, in the list or on the screen: it is covered by something the list does not
    // show (an onboarding slide over a dialog) or does nothing. Tapping it again on the same screen is refused once.
    let inert: { key: string; hash: string; shot: string; refused: boolean } | null = null; // verdicts held on a loading screen since that action (arriving.ts)
    let lastTreeHash = '';
    let prevOutside: string | undefined;
    let hashBeforeLastAct = '';
    let listOffTopBeforeLastAct = false;
    let contentBeforeLastAct = '';
    let shotBeforeLastAct: string | undefined;
    let treeBlind = false;
    let stopLookDone = false;
    let unchangedTurns = 0;
    let finished = false;
    let lastFallbackActed: boolean | undefined;
    let finishRounds = 0;
    let verifyRedos = 0;
    const appErrorRechecked = new Set<string>();
    let lookRequested = false;
    let captureFallbackRefusals = 0;
    let tapNotificationRefusals = 0;
    let openAppRefusals = 0;
    let stopToFinishDone = false;
    const labelNudged = new Set<string>();
    let stopScrollDone = false;
    const scrolledScreens = new Set<string>();
    let countedNoEffect: { target: string; scroller: string; refused: boolean } | null = null;
    let scrolledSinceNav = true;
    let leaveGuardDone = false;
    let closeUpRefused = false;
    for (let turn = 1; ; turn++) {
      if (stopRequested) {
        category = 'evidence_failure';
        error = 'stopped by user';
        break;
      }
      if (abort.signal.aborted) {
        category = 'limit_reached';
        error = `time limit ${req.limits.maxMs} ms`;
        break;
      }
      if (actions >= req.limits.maxActions) {
        category = 'limit_reached';
        error = `action limit ${req.limits.maxActions}`;
        break;
      }
      if (calls() >= req.limits.maxModelCalls - 1) {
        category = 'limit_reached';
        error = `model call limit ${req.limits.maxModelCalls} (one call reserved for the final verification)`;
        break;
      }
      const cur = await observe();
      const view = describeForModel(cur.obs);
      const treeHash = cur.obs.screenKey.split('#').pop() ?? '';
      const justBack = !!prevOutside && !cur.obs.outside;
      prevOutside = cur.obs.outside; // the app just got the screen back from a prompt or sheet
      // What the last action changed (screen, elements, values): kept on the step and told to the controller.
      const lastStep = steps[steps.length - 1];
      if (
        lastActObs &&
        lastStep?.kind === 'act' &&
        lastStep.status === 'done' &&
        !lastStep.changes
      ) {
        const ch = treeChanges(lastActObs.obs, cur.obs, {
          before: lastActObs.template,
          after: cur.template,
        });
        lastStep.changes = ch;
        {
          const k = (lastStep.action as { kind?: string } | undefined)?.kind ?? '';
          if (/^(scroll|scrollTo|swipe|drag)$/.test(k)) scrolledSinceNav = true;
          else if (ch.screen) scrolledSinceNav = false;
        }
        const nudge = captureNudge(
          lastStep.requirements,
          new Set(captures.flatMap((c) => c.requirementIds)),
          ch,
        );
        feedback = {
          ...feedback,
          changes: ch.none
            ? 'no change in the tree'
            : {
                screen: ch.screen ?? 'same screen',
                appeared: ch.appeared,
                disappeared: ch.disappeared,
                values: ch.values,
                // (a sheet / dialog / drawer opened over the screen: what it covers is still listed, marked [behind]; judge by what appeared)
                ...(nudge
                  ? {
                      captureNow: `your last action (${lastStep.id}, for ${nudge.ids.join(', ')}) changed what the screen shows (${nudge.shown.join('; ')}): capture that new state for ${nudge.ids.join(', ')} now, before your next action changes it — it cannot be evidenced later without repeating the action`,
                    }
                  : {}),
                ...(ch.covered
                  ? {
                      coveredByNewLayer: ch.covered,
                      coveredNote: `${ch.covered} element(s) that were on view are still listed but now sit behind a new layer (marked [behind]): they are not visible and cannot be tapped; judge the action by what appeared on top`,
                    }
                  : {}),
              },
        };
      }
      lastActObs = null;
      // The app left the screen after an action: if it crashed, its report may need a few seconds (iOS) — look again.
      const lastKind =
        lastStep?.kind === 'act'
          ? String((lastStep.action as { kind?: string } | undefined)?.kind ?? '')
          : '';
      if (
        lastStep?.kind === 'act' &&
        !cur.obs.app.foreground &&
        lastKind !== 'terminate' &&
        !pendingAppErrors.length &&
        !appErrorRechecked.has(lastStep.id)
      ) {
        appErrorRechecked.add(lastStep.id);
        await drainLogs(lastStep.id);
      }
      const fatal = pendingAppErrors.find(isAppFailure);
      if (fatal && req.expectCrash && fatal.kind === 'crash') {
        // A crash the request asks for is the outcome under test: the verifier judges it with the crash in the evidence.
        journal.push(
          `${cur.id} | the app crashed, as the request expects: ${fatal.summary.slice(0, 160)}`,
        );
        log(`app crashed as expected: ${fatal.summary.slice(0, 160)}`);
        pendingAppErrors = [];
        const pending = plan.obligations
          .map((o) => o.id)
          .filter((id) => checks.get(id)?.status !== 'verified');
        if (pending.length && calls() < req.limits.maxModelCalls) {
          try {
            await verify(pending, cur);
          } catch (e) {
            log(
              `verification after the expected crash failed: ${(e as Error).message.slice(0, 160)}`,
            );
          }
        }
        finished = true;
        break;
      }
      if (fatal) {
        // A crash or hang of the app under test is a defect: FAIL now, with the screen it left behind.
        const stepId = `step-${String(steps.length).padStart(2, '0')}`;
        steps.push({
          id: stepId,
          index: steps.length,
          kind: 'app-error',
          label:
            `app ${fatal.kind === 'hang' ? 'not responding' : 'crashed'}: ${fatal.summary.replace(/^App (crashed|killed for not responding \(watchdog\)): /, '')}`.slice(
              0,
              300,
            ),
          status: 'failed',
          detail: [fatal.summary, ...fatal.detail].join('\n').slice(0, 4000),
          requirements: [],
          screen: cur.obs.screenKey,
          tree: cur.id,
          after: await shot(`${stepId}-after`),
          at: new Date().toISOString(),
          ms: 0,
        });
        journal.push(`${cur.id} | ${appFailureText(fatal).slice(0, 200)}`);
        category = 'assertion_failure';
        error = appFailureText(fatal);
        log(`FAIL ${error}`);
        pendingAppErrors = [];
        // What worked before the crash still counts: one verification of the open items (the verifier sees the crash).
        const pending = plan.obligations
          .map((o) => o.id)
          .filter((id) => checks.get(id)?.status !== 'verified');
        if (pending.length && calls() < req.limits.maxModelCalls) {
          try {
            await verify(pending, cur);
          } catch (e) {
            log(`verification after the crash failed: ${(e as Error).message.slice(0, 160)}`);
          }
        }
        finished = true;
        break;
      }
      const starvedHang = pendingAppErrors.find((e) => e.kind === 'hang' && e.starved);
      if (starvedHang) {
        // the phone, not the app, stopped answering: an infrastructure error (verdict error), rerun elsewhere
        const st = starvedHang.starved!;
        category = 'engine_failure';
        error = `[device-overloaded] Input stopped reaching the app${starvedHang.step ? ` after ${starvedHang.step}` : ''} because the whole phone was overloaded (CPU pressure ${st.cpuPressure}%${st.appCpu !== undefined ? `, the app itself at ${st.appCpu}% CPU` : ''}): not an app defect; rerun on a less busy host.`;
        journal.push(`${cur.id} | ${error.slice(0, 200)}`);
        log(`ERROR ${error}`);
        pendingAppErrors = [];
        finished = true;
        break;
      }
      if (pendingAppErrors.length) {
        feedback = {
          ...feedback,
          appErrors: pendingAppErrors.map((e) => ({
            kind: e.kind,
            summary: e.summary,
            afterStep: e.step,
          })),
        };
        for (const e of pendingAppErrors)
          journal.push(
            `${cur.id} | app ${e.kind}${e.step ? ` after ${e.step}` : ''}: ${e.summary.slice(0, 120)}`,
          );
        pendingAppErrors = [];
      }
      unchangedTurns = treeHash === lastTreeHash ? unchangedTurns + 1 : 0;
      lastTreeHash = treeHash;
      looksSinceAct++;
      startViewport ??= { ...dev.viewport, w: cur.obs.viewport.w, h: cur.obs.viewport.h }; // the screen as the run started on it (a tablet turned to portrait is not its native landscape)
      const lastWasAct =
        steps.length > 0 &&
        steps[steps.length - 1]!.kind === 'act' &&
        steps[steps.length - 1]!.status === 'done';
      // "No visible effect" compares with the tree the action was decided on — not with the previous observation, which
      // during waits is the same post-action screen seen again.
      // (or the same but for big empty containers: a sheet still loading in another process — observe.ts treeContentKey)
      const treeSameAfterAct =
        lastWasAct &&
        (treeHash === hashBeforeLastAct || treeContentKey(cur.obs) === contentBeforeLastAct);
      // The tree can miss what is on screen: an in-app browser (SFSafariViewController), a web dialog, a system sheet run in
      // another process. When the screenshot changed but the tree did not, the action did have an effect and the tree is
      // "blind" to the screen until it changes again: the controller then works from the screenshot and its grid.
      let shotDiff =
        treeSameAfterAct && shotBeforeLastAct && cur.shotPath
          ? await timed('engine:screen-diff', () =>
              screenDiff(path.join(out, shotBeforeLastAct!), path.join(out, cur.shotPath!)).catch(
                () => null,
              ),
            )
          : null;
      // A small change where the finger landed counts too (a toggle inside a WebView the tree cannot see: Flutter iOS
      // platform views ran out of calls retrying taps that had worked, bench qalab-web-1026).
      const lastMark = (
        steps[steps.length - 1] as { marker?: { left: number; top: number } } | undefined
      )?.marker;
      if (
        treeSameAfterAct &&
        shotBeforeLastAct &&
        cur.shotPath &&
        lastMark &&
        !(shotDiff != null && shotDiff > 0.05)
      ) {
        const near = await screenDiffNear(
          path.join(out, shotBeforeLastAct),
          path.join(out, cur.shotPath),
          lastMark,
        ).catch(() => null);
        if (near != null && near > 0.04) shotDiff = Math.max(shotDiff ?? 0, 0.051);
      }
      if (lastWasAct) treeBlind = treeSameAfterAct ? treeBlind || (shotDiff ?? 0) > 0.05 : false;
      const treeUnchangedAfterAct = treeSameAfterAct && !(shotDiff != null && shotDiff > 0.05);
      // The screen changed where the tree could not see it: the step had an effect (the 4th-repeat refusal below counts
      // only steps that changed nothing — a counter drawn on a canvas, a toggle inside a web view, change only pixels).
      if (lastWasAct && shotDiff != null && shotDiff > 0.05 && lastStep?.changes?.none)
        lastStep.changes = { ...lastStep.changes, none: false };
      if (lastWasAct && lastStep) {
        const la = lastStep.action as { kind?: string; ref?: string } | undefined,
          mk = (lastStep as { marker?: { left: number; top: number } }).marker;
        if (la?.kind === 'tapAt' && mk && lastStep.changes && !lastStep.changes.none) {
          const n = cellAt(mk.left, mk.top),
            c = cellCenter(n);
          if (c && (Math.abs(c.x - mk.left) > 1 || Math.abs(c.y - mk.top) > 1))
            cellFix.set(n, { x: mk.left, y: mk.top });
        }
        if (
          treeUnchangedAfterAct &&
          la?.kind === 'tap' &&
          la.ref &&
          lastStep.target &&
          cur.shotPath &&
          !cur.obs.outside
        ) {
          const was = inert as { key: string; hash: string; refused: boolean } | null;
          inert = {
            key: lastStep.target,
            hash: treeHash,
            shot: cur.shotPath,
            refused: was?.key === lastStep.target && was.hash === treeHash ? was.refused : false,
          };
        } else if (!treeUnchangedAfterAct) inert = null;
      }
      const overlapping = hasOverlappingActionables(cur.obs);
      // Loop heuristic: the same action on the same kind of target three times in a row → the model is navigating blind.
      const recentActs = steps.filter((st) => st.kind === 'act' && st.status === 'done').slice(-3);
      const repeating =
        recentActs.length === 3 &&
        recentActs.every(
          (st) => st.label.replace(/ r\d+/, '') === recentActs[0]!.label.replace(/ r\d+/, ''),
        );
      if (repeating)
        feedback = {
          ...feedback,
          repeatedAction: recentActs[0]!.label,
          note3:
            'You have performed this same action three times in a row. The attached screenshot shows where you actually are; use it to count or verify before acting again, and prefer capture/verify of visible facts over further repetition.',
        };
      // Warm replay with actors: the next saved step belongs to another actor → switch first (its journal, checklist, prompt).
      if (
        replay &&
        actors.length > 1 &&
        replay.step?.actor &&
        replay.step.actor !== actors[active]!.name
      ) {
        const idx = actors.findIndex((a) => a.name === replay!.step!.actor);
        if (idx >= 0) {
          await ensureInstance(actors[idx]!);
          const n = switchActor(
            idx,
            `warm replay: step ${replay.step.id} belongs to ${replay.step.actor}`,
          );
          feedback = {
            ...feedback,
            actorSwitch: { youAreNow: n.name, role: n.role, kind: n.kind },
          };
        }
      }
      const proposal = replay
        ? replay.propose(cur.obs, {
            treeChangedSinceLastAct: lastWasAct ? !treeUnchangedAfterAct : undefined,
            evidenced: new Set(captures.flatMap((c) => c.requirementIds)),
            controllerActed: lastFallbackActed,
          })
        : null;
      // A saved capture whose element left the tree (WebView bodies come and go): the controller reads the screenshot.
      const captureFallback = proposal?.kind === 'fallback' && proposal.step.kind === 'capture';
      // A saved grid tap (no element to find again): the controller re-locates it, so it gets the grid the cold run used.
      const positionFallback =
        proposal?.kind === 'fallback' &&
        proposal.step.kind === 'act' &&
        proposal.step.action?.kind === 'tapAt';
      // Outside the app (a system screen, prompt or sheet, another app): the screenshot and its grid are what is acted on.
      const outside = cur.obs.outside,
        pureVision = !!outside && OUTSIDE_MODE === 'vision';
      // The app's accessibility tree emptied while the app stays in front: Flutter's iOS bridge can replace the whole tree
      // with an empty root "until the app is restarted" (flutter/flutter#194541, #194596: a Material Slider's value label
      // overlay). qg1102 Flutter iPhone 18 choices: 20 elements, then the bare root for the rest of the run after the
      // country dropdown; the tester grid-tapped the slider for 40 calls. Said once, as an app finding: what a screen
      // reader user would also lose.
      {
        const named = treeIsThin(cur.obs)
          ? elementLines(cur.obs, 400).filter((l) => l.name || l.value !== undefined).length
          : 99;
        // (two empty reads in a row: one alone can be a read taken mid-transition)
        if (!outside && cur.obs.app.foreground && named === 0) emptyReads++;
        else emptyReads = 0;
        if (emptyReads >= 2 && namedBefore >= 8 && !treeCollapseNoted) {
          treeCollapseNoted = true;
          const msg = `the app's accessibility tree emptied on this screen (${namedBefore} named elements on the previous screen, none now) while the app stayed in front — a screen reader would lose the screen too`;
          log(`accessibility: ${msg}`);
          journal.push(`ACCESSIBILITY FINDING: ${msg}`);
          feedback = {
            ...feedback,
            note4: `The app no longer exposes any element to accessibility (its tree emptied while it stays in front). Work from the attached screenshot; record this as an accessibility finding in your notes. Relaunching the app restores the tree but resets the screen — only do that if the test allows it.`,
          };
        }
        if (!outside && cur.obs.app.foreground && named > 0) namedBefore = named;
      }
      const wantVision =
        !!outside ||
        req.vision === 'always' ||
        lookRequested ||
        captureFallback ||
        positionFallback ||
        (req.vision === 'auto' &&
          (treeIsThin(cur.obs) ||
            treeBlind ||
            treeUnchangedAfterAct ||
            unchangedTurns >= 2 ||
            overlapping ||
            repeating ||
            (lastWasAct && lastActCheckpoint && looksSinceAct === 1)));
      // Grid: on a requested look or a thin tree (canvas, map, game, web content), the screenshot carries a numbered grid so
      // the controller can tap targets the tree does not list (tapCell). Off on ordinary screens (keeps the image clean).
      // A zoom the controller asked for (same cell twice, or text "zoom"): the area around that cell, enlarged, with a finer grid.
      const spec: GridSpec = zoomNext ?? FULL_GRID;
      zoomNext = null;
      // Box taps (flags.tapMode, the default): the screenshot goes clean - a tap is the target's box in its pixels - and
      // the grid is drawn only when asked for (a drag, stroke or pinch by cells; a close-up). A box on a screenshot
      // carrying the grid was inside its target 198 times of 216 against 205 on a clean one (bench/point-grid/boxgrid1).
      const gridNow =
        tapMode() === 'grid'
          ? !!outside || lookRequested || positionFallback || treeIsThin(cur.obs) || treeBlind
          : gridWanted;
      const gridPath: string | null =
        wantVision && cur.shotPath && (gridNow || spec !== FULL_GRID)
          ? await timed('engine:grid', () =>
              gridShot(path.join(out, cur.shotPath!), spec).catch(() => null),
            )
          : null;
      gridSpec = gridPath ? spec : null;
      if (gridPath) gridWanted = false;
      // The image as the model gets it: a tapBox is given in its pixels.
      {
        const sent =
          wantVision && cur.shotPath
            ? await timed('engine:model-images', () =>
                modelImageSize(gridPath ?? path.join(out, cur.shotPath!), dev?.viewport.scale),
              ).catch(() => null)
            : null;
        sentImage = sent
          ? { ...sent, ...(gridPath && spec !== FULL_GRID ? { region: spec.region } : {}) }
          : null;
      }
      if (lookRequested) {
        feedback = { ...feedback, lookAttached: true };
        lookRequested = false;
      }
      if (overlapping)
        feedback = {
          ...feedback,
          overlappingElements: true,
          note2:
            'Several actionable elements overlap in the tree (e.g. a navigation drawer and the content behind it). Only one layer is on top; use the attached screenshot to tell which elements are actually visible before tapping.',
        };
      if (treeUnchangedAfterAct) {
        journal.push(`${steps[steps.length - 1]!.id} had NO visible effect (tree unchanged)`);
        feedback = {
          ...feedback,
          treeChanged: false,
          note: 'The accessibility tree is identical to the one before your last action: it had no visible effect. The attached screenshot shows the actual screen. Elements listed in the tree that are not visible in the screenshot (a closed drawer or menu, an off-screen list) cannot be tapped until they are revealed.',
        };
      } else if (lastWasAct) feedback = { ...feedback, treeChanged: true };
      // A counted action (tap, double tap, long press) whose tree did not change, on a screen that scrolls: its effect may
      // (a1114L: the check named tap and tapAt only, so the long press it was written for got no note and was pressed again)
      // be out of view (a readout above the pad). Said whether or not pixels changed — a press ripple changes pixels, not
      // the tree, and the "screen changed" note alone had the tester press again (a1111L, a1112L Android phones in
      // landscape: the Taps readout above the orange pad was out of view; Long presses read 2).
      {
        const last = steps[steps.length - 1],
          a = last?.action as { kind?: string } | undefined;
        if (
          lastWasAct &&
          (!treeSameAfterAct || /^(scroll|scrollTo|swipe|drag)$/.test(a?.kind ?? ''))
        )
          countedNoEffect = null; // a change, or a scroll: the controller can see again
        if (
          lastWasAct &&
          treeSameAfterAct &&
          COUNTED_KINDS.has(a?.kind ?? '') &&
          flat(cur.obs.tree).some(
            (n) =>
              n.scrollable &&
              n.bounds.h >= cur.obs.viewport.h * 0.3 &&
              (n.bounds.y > 0 || n.bounds.y + n.bounds.h < cur.obs.viewport.h),
          )
        ) {
          countedNoEffect = {
            target: sameTargetOf(a as Parameters<typeof sameTargetOf>[0]),
            scroller:
              flat(cur.obs.tree).find((n) => n.scrollable && n.bounds.h >= cur.obs.viewport.h * 0.3)
                ?.ref ?? 'the scroll element',
            refused:
              (countedNoEffect as { target: string; refused: boolean } | null)?.target ===
              sameTargetOf(a as Parameters<typeof sameTargetOf>[0])
                ? (countedNoEffect as unknown as { refused: boolean }).refused
                : false,
          };
          feedback = {
            ...feedback,
            note6:
              'Your last action counts (a tap, double tap or long press) and the elements did not change: on this screen, which scrolls, its effect can be outside the part in view (a counter or readout above or below). Scroll to check the readout before repeating it — a second one counts twice.',
          };
        }
      }
      // A drag down that only brought a list to its top: the list was a row or more from its start when the finger went
      // down (a row cut at the list's top edge), and is at its start now. It scrolled; it did not pull. a1111L (Android 16
      // phone in landscape): "drag the first visible row down 40 %" from a list one row off its top scrolled it to the
      // top, did not refresh, and the run was failed on that one try; a second pull refreshes (a1110L).
      {
        const last = steps[steps.length - 1],
          a = last?.action as
            | { kind?: string; by?: { direction?: string }; from?: unknown; to?: unknown }
            | undefined;
        const down =
          (a?.kind === 'drag' && a.by?.direction === 'down') ||
          (a?.kind === 'swipe' && (a as { direction?: string }).direction === 'down');
        if (
          lastWasAct &&
          down &&
          listOffTopBeforeLastAct &&
          !flat(cur.obs.tree).some((n) => n.clippedTop)
        )
          feedback = {
            ...feedback,
            note5:
              'Your last drag began while the list was not at its top: it scrolled the list to its top on the way, which is not a pull at the top. A pull to refresh starts with the list already at its top — if you meant to refresh, drag down again from the top of the list.',
          };
      }
      // iOS's system Paste button (SwiftUI PasteButton, UIKit UIPasteControl) pastes only for a person's touch: AXe taps,
      // XCTest taps and XCTest element presses pasted nothing, 10 of 10, with the pasteboard set by the app or by simctl
      // pbcopy; the field's edit menu Paste works (every passing
      // QA Lab SwiftUI choices run pasted that way; the failing one never tried it). Said once it has had no effect.
      {
        const last = steps[steps.length - 1];
        if (
          treeUnchangedAfterAct &&
          dev?.platform === 'ios' &&
          last?.kind === 'act' &&
          (last.action as { kind?: string } | undefined)?.kind === 'tap' &&
          /\bpaste\b/i.test(last.label ?? '')
        )
          feedback = {
            ...feedback,
            note: `${feedback.note ?? ''} iOS's system Paste button (the one with the clipboard icon) does not answer automated taps, only a person's touch; paste through the field instead: long-press it and choose Paste from its edit menu — the same paste for the app.`.trim(),
          };
      }
      // (the icon-grid clause: in the iOS Files picker a single tap on a file's name or date does nothing, its thumbnail
      // picks it — probe ios-picker-probe2.ts, 2026-10-28; a model that aims at the name repeats it ~40 times)
      if (treeBlind)
        feedback = {
          ...feedback,
          treeChanged: false,
          screenChanged: lastWasAct && treeSameAfterAct ? !treeUnchangedAfterAct : undefined,
          note:
            (treeUnchangedAfterAct
              ? 'Your last action had no visible effect: neither the screenshot nor the tree changed — tap a different part of the target, not the same spot again (in an icon grid such as a file or photo picker an item answers a tap on its icon or thumbnail; its caption and date do not). '
              : '') +
            'The screen changed but the accessibility tree did not: what is on screen now (an in-app browser, a web page or dialog, a system sheet) is probably not in the tree. When the attached screenshot and the elements list disagree, the screenshot is the truth: tap what it shows with ' +
            (tapMode() === 'grid'
              ? 'tapCell on its grid (zoom for small targets)'
              : 'tapBox (its box on the screenshot)') +
            '; listed elements that the screenshot does not show are behind it.',
        };
      const record = {
        turn,
        observation: cur.id,
        screen: view.summary,
        screenTemplate: `${cur.template}${cur.templateNew ? ' (new screen)' : ` (seen ${cur.templateSeen}×)`}`,
        feedback,
        progress: Object.fromEntries([...checks.values()].map((c) => [c.id, c.status])),
        limits: {
          modelCalls: `${calls()}/${req.limits.maxModelCalls}`,
          actions: `${actions}/${req.limits.maxActions}`,
        },
      };
      // (not while the system actor handles a screen outside the app: a prompt shows before the app's own item is verified)
      if (
        actors.length > 1 &&
        !(outside && actors[active]!.kind === 'system') &&
        readyWork(actors[active]!).length === 0
      ) {
        const other = nextActor(active);
        if (other >= 0) {
          await ensureInstance(actors[other]!);
          const n = switchActor(other, `no ready work for ${actors[active]!.name}`);
          feedback = {
            ...feedback,
            actorSwitch: { youAreNow: n.name, role: n.role, kind: n.kind },
          };
        }
      }
      // The screen left the app (a permission prompt, a system sheet, the shade, another app): that is the system actor's
      // ground. Switch to it when it has work, so the app actor never handles prompts itself; it returns via finish/handback.
      // (A prompt appears before the app actor's items are verified, so the system actor's items are 'ready' here when they are merely open.)
      // (only when the app actor got there from its app — a prompt or panel its action opened. An app actor switched in on
      // the system actor's last screen (Quick Settings, Notification Center) first has to leave it; switching back there
      // made the system actor do its later items early and the two hand the turn to and fro, 2026-10-21)
      if (!outside) inAppSinceSwitch = true;
      if (actors.length > 1 && outside && actors[active]!.kind !== 'system' && inAppSinceSwitch) {
        const sys = actors.findIndex(
          (a) =>
            a.kind === 'system' &&
            a.obligations.some(
              (id) =>
                plan!.obligations.find((o) => o.id === id)?.kind !== 'constraint' && !isDone(id),
            ),
        );
        if (sys >= 0) {
          await ensureInstance(actors[sys]!);
          const n = switchActor(sys, `screen outside the app (${outside})`);
          feedback = {
            ...feedback,
            actorSwitch: {
              youAreNow: n.name,
              role: n.role,
              kind: n.kind,
              because: `the screen is outside the app: ${outside}`,
            },
          };
        }
      }
      const me = actors[active]!;
      const input = {
        originalRequest: req.scenario,
        checklist:
          actors.length > 1
            ? {
                obligations: obligationsFor(me, !!outside),
                ...(laterFor(me, !!outside)
                  ? {
                      yoursLater: `${laterFor(me, !!outside)} more item(s) of yours come after other actors' items: not now — return finish when the items above are done; the engine brings you back for them`,
                    }
                  : {}),
              }
            : plan,
        ...(actors.length > 1
          ? {
              actor: {
                name: me.name,
                role: me.role,
                kind: me.kind,
                others: actors
                  .filter((_, i) => i !== active)
                  .map((a) => ({ name: a.name, kind: a.kind, role: a.role })),
              },
              blackboard,
            }
          : {}),
        ...(placedFiles.length
          ? {
              testFiles: placedFiles.map((f) => ({
                name: f.name,
                on: f.where ?? 'not on the device',
              })),
            }
          : {}),
        ...(secrets.size
          ? {
              credentials: [...secrets.values()].map((c) => ({
                name: c.name,
                username: c.username,
                password: 'stored (hidden from you): type it with typeCredential, field=password',
              })),
            }
          : {}),
        ...(services.catalog.length
          ? {
              serviceTools: services.tools,
              serviceIdentities: services.identities,
              ...(services.exchanges.length ? { serviceCalls: services.summaries() } : {}),
            }
          : {}),
        // (older turns carry their own progress map and limits, stale by now and repeated six times per call: dropped;
        // currentRecord has the live ones)
        conversation: {
          journal: journal.slice(-40),
          turns: turns.slice(-6).map((t) => {
            const { progress: _p, limits: _l, ...u } = t.user as Record<string, unknown>;
            return { ...t, user: u };
          }),
          currentRecord: record,
        },
        // (outside the app no element list — except a system sheet's own controls read through XCTest, frames checked by
        // point reads: qg1102 UIKit iPhone 18 Share, the sheet's Close button was listed as rs1 at 342,404 43×45, but the
        // tester only had the grid; cell 42's centre fell 12 pt below the button, and the close-up's cell landed in Copy,
        // which shared the link. Tapping rs1 is exact.)
        elements: pureVision ? view.elements.filter((e) => /^rs\d+ /.test(e)) : view.elements,
        ...(outside && promptSet() !== 'v2'
          ? {
              outside: `${outside} — not the app under test. ${pureVision ? (view.elements.some((e) => /^rs\d+ /.test(e)) ? "Only the system sheet's own controls are listed (rs refs, read from iOS itself): tap those by ref; everything else from the attached screenshot and its grid" : 'There is no element list here: work from the attached screenshot and its grid') : 'The element list may be incomplete: the attached screenshot shows the screen'} (see "outside" in your instructions).`,
            }
          : {}),
        ...(promptSet() === 'v2'
          ? (() => {
              const g = situationalGuidance(cur.obs, {
                outside: outside ?? undefined,
                closeUp: !!gridPath && spec !== FULL_GRID,
                pureVision,
                platform: req.platform,
              });
              return g ? { guidance: g } : {};
            })()
          : {}),
        ...(wantVision
          ? {
              screenshot:
                sentImage && tapMode() === 'box'
                  ? `image ${cur.id} attached: ${sentImage.w} × ${sentImage.h} pixels${sentImage.region ? ' (a close-up of part of the screen)' : ''}. tapBox takes box in THESE pixels (x1,y1 = the target's top left, x2,y2 = its bottom right, tight around what is drawn)${sentImage.w !== cur.obs.viewport.w ? ` - not the element list's ${dev.platform === 'ios' ? 'points' : 'pixels'} (${cur.obs.viewport.w} × ${cur.obs.viewport.h}), a different scale` : ''}`
                  : `image ${cur.id} attached (${cur.obs.viewport.w}x${cur.obs.viewport.h} ${dev.platform === 'ios' ? 'points' : 'px'})`,
            }
          : {}),
        ...(gridPath
          ? {
              grid:
                spec === FULL_GRID
                  ? `the attached screenshot has a numbered grid (${spec.cols} columns × ${spec.rows} rows, cells 1–${spec.cols * spec.rows} left to right, top to bottom; the number is in each cell's top-left corner): tapCell taps the centre of a cell. For a small target, tapCell the same cell again or with text "zoom" to get a close-up with a finer grid first`
                  : `the attached image is a 2× close-up of part of the screen (around the cell you chose) with a finer numbered grid (${spec.cols} × ${spec.rows}, cells 1–${spec.cols * spec.rows}): tapCell now refers to this close-up grid`,
            }
          : {}),
        responseSchema: decisionJsonSchema(),
      };
      let decision: Decision;
      let source: 'model' | 'warm' = 'model';
      if (proposal?.kind === 'wait') {
        log(`warm wait: ${proposal.reason}`);
        replay!.events.push(`${cur.id}: wait — ${proposal.reason}`);
        await new Promise((r) => setTimeout(r, 1500));
        continue;
      }
      if (proposal?.kind === 'fallback') {
        log(`warm fallback: ${proposal.reason}`);
        replay!.events.push(`${cur.id}: fallback — ${proposal.reason}`);
        journal.push(`${cur.id}@${cur.template} | warm fallback: ${proposal.reason.slice(0, 100)}`);
        if (replay!.exhausted()) {
          const why = replay!.abandonReason() ?? 'route diverged';
          log(`warm: ${why}; controller drives the rest cold`);
          replay!.events.push(`${cur.id}: lock abandoned (${why}) at ${replay!.step?.id}`);
          replay!.record('abandoned', replay!.step?.id ?? cur.id, { why });
          warmSummary = summarizeWarm();
          replay = null;
        }
      }
      if (proposal?.kind === 'decision') {
        decision = proposal.decision;
        source = 'warm';
      } else if (proposal?.kind === 'done') {
        decision = {
          state: {
            screen: 'end of lock',
            phase: 'finish',
            previousActionEffect: 'not-applicable',
            effectEvidence: 'warm replay complete',
          },
          next: { type: 'finish' },
        };
        source = 'warm';
      } else {
        const warmInput =
          proposal?.kind === 'fallback' && replay
            ? {
                warm: {
                  note: 'This is a WARM run replaying a passed earlier run; the saved step below could not be replayed on the current screen. Achieve the saved intent (or the obligation it served) yourself; routeAhead is what the passed run did next.',
                  reason: proposal.reason,
                  ...replay!.guide(),
                },
              }
            : {};
        const controlPrompt = mobileControlPrompt({
          actors: actors.length > 1,
          role: me.kind,
          services: services.catalog.length > 0,
          platform: req.platform,
          phone: reachesPhone(req.scenario),
          scenario: req.scenario,
          osVersion: osVersionOf(dev?.name),
          form: deviceFormOf(dev, req.device?.form),
        });
        promptStats.push({
          turn,
          actor: actors.length > 1 ? me.name : null,
          promptChars: controlPrompt.length,
          inputChars: JSON.stringify(input).length,
        });
        try {
          decision = decisionSchema.parse(
            await ask(
              controlPrompt,
              { ...input, ...warmInput },
              'decide',
              wantVision && cur.shotPath
                ? [{ id: cur.id, path: gridPath ?? path.join(out, cur.shotPath) }]
                : [],
            ),
          );
        } catch (e) {
          log(`decision invalid: ${(e as Error).message.replace(/\s+/g, ' ').slice(0, 200)}`);
          feedback = {
            lastAction: null,
            error: `your previous answer did not match responseSchema: ${(e as Error).message.slice(0, 300)}`,
          };
          continue;
        }
      }
      // Recovering a saved capture must not change app state: the controller may only record evidence (capture, look,
      // verify, finish/stop) or scroll. Anything else is refused; after two refusals the capture is skipped and the replay
      // continues (the verifier judges from the evidence this run has) — re-doing steps is how a warm run creates a
      // second record and fails on its own doing.
      if (
        captureFallback &&
        replay &&
        decision.next.type === 'act' &&
        decision.next.action.kind !== 'swipe'
      ) {
        captureFallbackRefusals++;
        log(
          `warm: refused ${decision.next.action.kind} while recovering ${replay.step?.id} (${captureFallbackRefusals})`,
        );
        if (captureFallbackRefusals >= 2) {
          replay.events.push(
            `${cur.id}: capture ${replay.step?.id} skipped after two state-changing proposals were refused`,
          );
          replay.advance();
          captureFallbackRefusals = 0;
          feedback = {
            lastAction: null,
            note: 'the saved capture was skipped; the replay continues',
          };
          continue;
        }
        feedback = {
          lastAction: null,
          error: `While recovering the saved capture you may only record evidence (capture from the tree or the attached screenshot, look, verify) or swipe to reveal it — not ${decision.next.action.kind}. If the value is not obtainable, answer verify or finish and let the verifier decide.`,
        };
        continue;
      }
      if (!captureFallback) captureFallbackRefusals = 0;
      if (proposal?.kind === 'fallback') lastFallbackActed = false;
      else if (source === 'warm') lastFallbackActed = undefined; // an applied act sets it below
      turns.push({
        user: record,
        assistant:
          source === 'warm' ? { ...decision, source: 'warm replay (no model call)' } : decision,
      });
      if (source === 'model') screenIndex.name(cur.template, decision.state.screen);
      // The controller judges the previous action's effect on this screen: the report's per-step effect (as web).
      const prevStep = steps[steps.length - 1];
      if (
        source === 'model' &&
        prevStep?.kind === 'act' &&
        prevStep.status === 'done' &&
        !prevStep.effect &&
        decision.state.previousActionEffect !== 'not-applicable'
      )
        prevStep.effect = {
          assessment: decision.state.previousActionEffect,
          evidence: decision.state.effectEvidence,
        };
      const stepId = `step-${String(steps.length).padStart(2, '0')}`;
      // tapNotification OPENS the notification. When no open checklist item asks to open
      // or tap the notification the controller names, the request only wants it shown as arrived, so the controller is sent
      // to the notification list instead (bench img-1023: the welcome notification was opened on its way to the Order
      // shipped one, and the verifier rightly called that an unrequested action). An item that asks to open a notification
      // without naming it leaves the benefit of the doubt; refused twice at most, a third attempt is the verifier's call.
      if (
        decision.next.type === 'act' &&
        decision.next.action.kind === 'device' &&
        decision.next.action.op === 'tapNotification' &&
        tapNotificationRefusals < 2
      ) {
        const d = decision.next,
          want = (d.action.text ?? '').trim().toLowerCase();
        const openItems = plan.obligations.filter(
          (o) =>
            o.kind !== 'constraint' &&
            checks.get(o.id)?.status !== 'verified' &&
            OPENS_OR_TAPS_NOTIFICATION.test(o.requirement),
        );
        const relatedTo = (o: Plan['obligations'][number]) => {
          const quoted = /["“]([^"”]{3,80})["”]/.exec(o.requirement)?.[1]?.toLowerCase();
          const blob = `${want} ${d.expectedEffect} ${d.target}`.toLowerCase();
          return (
            !quoted ||
            blob.includes(quoted) ||
            (want.length >= 4 && o.requirement.toLowerCase().includes(want))
          );
        };
        if (!openItems.some(relatedTo)) {
          tapNotificationRefusals++;
          feedback = {
            lastAction: null,
            error: `tapNotification opens the notification, and no checklist item asks to open or tap${want ? ` "${d.action.text}"` : ' a notification'}: to show that it arrived, tap the control that sends it normally and then use device op notifications (the list; capture from the device fact), or capture the "Notification banner: …" element — open a notification only when the request says so`,
          };
          journal.push(
            `${cur.id} | tapNotification${want ? ` "${want.slice(0, 40)}"` : ''} refused: the request does not ask to open it`,
          );
          log(
            `tapNotification refused (${tapNotificationRefusals}): no checklist item asks to open ${want ? `"${want.slice(0, 40)}"` : 'a notification'}`,
          );
          continue;
        }
      }
      // openApp opens another app the request names ("in the Photos app"). Not offered otherwise, the controller still finds
      // it in the response schema: "Open Shop" (a screen of the app under test) went to openApp "Shop" at 5 of 10 replays,
      // and the run stopped on "no app named Shop" (fix-1029e flutter-ios-shop-express). Refused, with the way in.
      if (
        decision.next.type === 'act' &&
        decision.next.action.kind === 'device' &&
        decision.next.action.op === 'openApp' &&
        !NAMES_OTHER_APP.test(req.scenario) &&
        openAppRefusals++ < 2
      ) {
        feedback = {
          lastAction: null,
          error: `device op openApp opens another app that the request names (the Photos app, Safari); this request names none, so "${decision.next.action.text ?? ''}" is part of the app under test: open it inside the app`,
        };
        journal.push(
          `${cur.id} | openApp "${(decision.next.action.text ?? '').slice(0, 40)}" refused: the request names no other app`,
        );
        log(`openApp refused: the request names no other app`);
        continue;
      }
      // Leaving an in-app screen that scrolls, never scrolled since arriving, with checklist items still open: what the
      // request asks for next may be below (a1117L: the Drag page's reorder list sat below the drop zone on a phone on its
      // side; the tester went Back to look for "the list" elsewhere, 54 calls). Once per run the back is sent back with a
      // note to scroll to the end first; a second one stands.
      if (
        decision.next.type === 'act' &&
        source === 'model' &&
        !leaveGuardDone &&
        !scrolledSinceNav &&
        !cur.obs.outside
      ) {
        const a = decision.next.action,
          tapped =
            a.kind === 'tap' && a.ref ? flat(cur.obs.tree).find((n) => n.ref === a.ref) : undefined;
        const leaving =
          a.kind === 'back' ||
          (tapped?.role === 'button' && /^(back|navigate up|go back)$/i.test(tapped.name ?? ''));
        const scroller = leaving
          ? flat(cur.obs.tree).find((n) => n.scrollable && n.bounds.h >= cur.obs.viewport.h * 0.3)
          : undefined;
        const evidencedNow = new Set([
          ...captures.flatMap((c) => c.requirementIds),
          ...[...checks.values()].filter((c) => c.status === 'verified').map((c) => c.id),
        ]);
        if (
          scroller &&
          plan.obligations.some((o) => o.kind !== 'constraint' && !evidencedNow.has(o.id))
        ) {
          leaveGuardDone = true;
          feedback = {
            lastAction: null,
            note: `Before leaving: this screen scrolls (${scroller.ref}) and you have not scrolled it since arriving. What the request asks for next may be further down it: scroll ${scroller.ref} to its end and look; go back only if it is not there.`,
          };
          journal.push(
            `${cur.id} | back deferred: ${scroller.ref} scrolls, not scrolled since arriving`,
          );
          log(`${stepId} back deferred: ${scroller.ref} scrolls, never scrolled on this screen`);
          continue;
        }
      }
      // A counted action (a tap or long press the app tallies) repeated on the same target straight after one that changed
      // nothing in view, on a screen that scrolls: the first one's effect may be out of view (a1115L: the Taps readout above
      // the orange pad, a phone on its side - four long presses, Long presses: 3). Refused until the screen is scrolled
      // (or the tree changes); the note alone was not followed. Once per such pair: a second identical answer stands.
      if (
        decision.next.type === 'act' &&
        source === 'model' &&
        COUNTED_KINDS.has(decision.next.action.kind) &&
        countedNoEffect &&
        !countedNoEffect.refused &&
        sameTargetOf(decision.next.action) === countedNoEffect.target
      ) {
        countedNoEffect.refused = true;
        feedback = {
          lastAction: null,
          error: `${labelOf(decision.next.action, decision.next.target)} again: the same ${decision.next.action.kind} on this target just changed nothing in view, and this screen scrolls (${countedNoEffect.scroller}) - its effect can be in the part out of view (a counter or readout above or below). It is refused until you look: scrollTo the readout (or scroll ${countedNoEffect.scroller}) and read the count before doing it again - each one the app counts adds one.`,
        };
        journal.push(
          `${cur.id} | refused a repeated counted ${decision.next.action.kind} on ${countedNoEffect.target}: scroll to the readout first`,
        );
        log(
          `${stepId} refused: repeated counted ${decision.next.action.kind} with no change in view on a scrolling screen (${countedNoEffect.scroller})`,
        );
        continue;
      }
      // The same action a fourth time after three that changed nothing is refused (the Device tab tapped ten times while
      // already selected, bench fix-1024b): the controller is told to read the screen and take another route.
      if (
        decision.next.type === 'act' &&
        source === 'model' &&
        repeating &&
        recentActs.every((st) => st.changes?.none) &&
        labelOf(decision.next.action, decision.next.target).replace(/ r\d+/, '') ===
          recentActs[0]!.label.replace(/ r\d+/, '')
      ) {
        feedback = {
          lastAction: null,
          error: `${recentActs[0]!.label} has been done three times with no visible effect: it is refused a fourth time. Read the attached screenshot — the state you want may already be there (a tab already selected, a panel already open) — capture what it shows, or take another visible route.`,
        };
        journal.push(
          `${cur.id} | refused a 4th identical no-effect action: ${recentActs[0]!.label.slice(0, 60)}`,
        );
        lookRequested = true;
        log(
          `${stepId} refused: 4th identical no-effect action (${recentActs[0]!.label.slice(0, 60)})`,
        );
        continue;
      }
      if (
        decision.next.type === 'act' &&
        source === 'model' &&
        inert &&
        !inert.refused &&
        decision.next.action.kind === 'tap' &&
        decision.next.action.ref &&
        treeHash === inert.hash &&
        cur.shotPath
      ) {
        const again = nodeOf(cur.obs, decision.next.action.ref);
        if (again && describe(again) === inert.key) {
          const moved = await screenDiff(
            path.join(out, inert.shot),
            path.join(out, cur.shotPath),
          ).catch(() => null);
          if (moved != null && moved <= 0.05) {
            inert.refused = true;
            feedback = {
              lastAction: null,
              error: `${labelOf(decision.next.action, decision.next.target)} again: tapping it just changed nothing, in the element list or on the screen, and the screen is the same now. Either something drawn over it takes the taps - an overlay, slide or sheet the element list does not show: look at the attached screenshot and deal with that first (its close or skip control by ${tapMode() === 'grid' ? 'tapCell on the grid' : 'tapBox on the screenshot'}) - or the element does nothing. It is refused until the screen changes.`,
            };
            journal.push(
              `${cur.id} | refused a second tap on ${inert.key.slice(0, 50)}: the first changed nothing and the screen is the same`,
            );
            log(
              `${stepId} refused: ${inert.key.slice(0, 60)} tapped again on an unchanged screen (covered or inert)`,
            );
            lookRequested = true;
            continue;
          }
          inert = null;
        }
      }
      // Action -> waiting -> result (arriving.ts): while the screen is in the waiting stage of the last action, a value
      // recorded as proof or a verdict is held - the engine pauses and the controller reads the screen again, with the
      // screenshot. At most three times and ARRIVING_MS after that action; then the answer is taken as given.
      if (
        source === 'model' &&
        !cur.obs.outside &&
        (decision.next.type === 'verify' ||
          decision.next.type === 'finish' ||
          decision.next.type === 'stop' ||
          decision.next.type === 'capture')
      ) {
        const lastActed = [...steps]
          .reverse()
          .find(
            (st) =>
              st.kind === 'act' &&
              st.status === 'done' &&
              (st.action as { kind?: string } | undefined)?.kind !== 'wait',
          );
        if (heldFor.step !== lastActed?.id) heldFor = { step: lastActed?.id ?? null, n: 0 };
        const since = lastActed
          ? Date.now() - Date.parse(lastActed.at) - (lastActed.ms ?? 0)
          : Infinity;
        const sig = {
          effect: decision.state.previousActionEffect,
          changedSinceLastLook: looksSinceAct >= 2 && unchangedTurns === 0,
        };
        const hold = lastActed ? holdVerdictMs(cur.obs.tree, since, heldFor.n, sig) : 0;
        if (hold) {
          const why = waitingReason(cur.obs.tree, since, heldFor.n, sig)!;
          heldFor.n++;
          await timed('engine:arriving-wait', () => new Promise((r) => setTimeout(r, hold)));
          feedback = {
            lastAction: null,
            note: `Held: ${Math.round(since / 1000)} s after "${lastActed!.label.replace(/ r\d+/, '').slice(0, 80)}" the screen was still in its waiting stage (${why}), so nothing was recorded or judged on it. An action is followed by a wait and then by its result: evidence is what arrived or changed with the result - not the wait, and not what was on the screen before and stays on every screen (a floating debug or environment button, a tab bar). This is the screen ${Math.round(hold / 1000)} s later, with its screenshot: if the result is there, go on; if it is still waiting, answer the same again - the engine keeps waiting, up to ${ARRIVING_MS / 1000} s after the action.`,
          };
          journal.push(
            `${cur.id} | ${decision.next.type} held: waiting stage after ${lastActed!.label.slice(0, 50)} (${why.slice(0, 40)})`,
          );
          log(`${stepId} ${decision.next.type} held ${hold} ms after ${lastActed!.id}: ${why}`);
          lookRequested = true;
          continue;
        }
      }
      const next = decision.next;
      const t = Date.now();
      if (next.type === 'act') {
        // On a close-up turn the answer must be a cell of the close-up: a tree ref there is usually an element hidden behind
        // the drawn content (the reason the grid is in use). Refused once with the reason; the close-up comes again.
        // Only an answer that names a tree ref is refused (a device op, launch, wait or a type into the focused field
        // involves no hidden element), and only once per close-up: a second such answer stands and the close-up is dropped
        // (g1103 iPad 26 os-settings: a device recipe was refused twelve times in a row, the close-up re-armed each time,
        // and the run ran out of calls).
        const refNamed = !!(next.action.ref || next.action.toRef);
        if (
          gridSpec &&
          gridSpec !== FULL_GRID &&
          next.action.kind !== 'tapCell' &&
          next.action.kind !== 'tapBox' &&
          refNamed &&
          !closeUpRefused
        ) {
          closeUpRefused = true;
          zoomNext = gridSpec;
          lookRequested = true;
          feedback = {
            lastAction: null,
            error: `this turn showed a close-up with a finer grid: answer tapCell with the close-up cell of ${next.target} (tree refs here may be elements hidden behind the drawn content)`,
          };
          log(`${stepId} refused ${next.action.kind} on a close-up turn`);
          continue;
        }
        if (
          gridSpec &&
          gridSpec !== FULL_GRID &&
          next.action.kind !== 'tapCell' &&
          next.action.kind !== 'tapBox'
        ) {
          closeUpRefused = false;
          log(`${stepId} ${next.action.kind} on a close-up turn: the close-up is dropped`);
        }
        // Zoom instead of a blind repeat: the same full-grid cell twice in a row (the first tap missed a small target) or
        // text "zoom" → no action this turn; the next screenshot is the close-up of that area with a finer grid.
        // Also after a grid tap that visibly missed (neither tree nor screenshot changed), when the next one aims at the same
        // cell or a neighbour: the model tends to alternate between two cells around a small control instead of zooming.
        // The previous action that ran: a refused decision in between (a tapCell without a cell, a coordinate the schema
        // has no field for) does not hide that the same cell was just tapped (bench flutter-1026, iOS game: cell 47 tapped
        // 9 times, its centre just below the target, never zoomed).
        const lastRan = [...steps]
          .reverse()
          .find((st) => st.kind === 'act' && st.status === 'done');
        const prevGridTap =
          lastCell != null && (lastRan?.action as { kind?: string } | undefined)?.kind === 'tapAt';
        const nearLast = (c: number) =>
          lastCell != null &&
          Math.abs(((c - 1) % GRID.cols) - ((lastCell - 1) % GRID.cols)) <= 1 &&
          Math.abs(Math.floor((c - 1) / GRID.cols) - Math.floor((lastCell - 1) / GRID.cols)) <= 1;
        if (
          next.action.kind === 'tapCell' &&
          gridSpec === FULL_GRID &&
          next.action.cell != null &&
          (next.action.text === 'zoom' ||
            (prevGridTap &&
              (lastCell === next.action.cell ||
                (next.action.text !== 'long' &&
                  treeUnchangedAfterAct &&
                  nearLast(next.action.cell)))))
        ) {
          zoomNext = zoomAround(next.action.cell);
          lastCell = null;
          lookRequested = true;
          closeUpRefused = false;
          steps.push({
            id: stepId,
            index: steps.length,
            ...(actors.length > 1 ? { actor: actors[active]!.name } : {}),
            kind: 'look',
            label: `zoom: around cell ${next.action.cell} (${next.target})`,
            status: 'done',
            requirements: [],
            screen: cur.obs.screenKey,
            tree: cur.id,
            at: new Date().toISOString(),
            ms: 0,
          });
          feedback = {
            lastAction: null,
            note: `close-up around cell ${next.action.cell} attached next turn with a finer grid: tapCell the exact cell of ${next.target}`,
          };
          log(`${stepId} zoom around cell ${next.action.cell}`);
          continue;
        }
        // A box needs this turn's screenshot, a cell the numbered grid: without it nothing is tapped and nothing failed -
        // the next turn carries it (a look, not a refused action: two "tapCell ... failed" lines per run on the tablets,
        // j_mwerh1kc540c7c83b3 and j_mwergmx1817c559d42).
        {
          const a = next.action,
            byBox = a.kind === 'tapBox' || (!a.ref && !!a.box),
            byCell =
              a.kind === 'tapCell' ||
              (!a.ref && !a.box && a.cell != null) ||
              (a.kind === 'drag' && (a.toCell != null || !!a.path?.length));
          // (cells first: a drag that starts at a box and passes through cells needs the grid, which comes with the screenshot)
          const need = byCell && !gridSpec ? 'grid' : byBox && !sentImage ? 'screenshot' : null;
          if (need) {
            lookRequested = true;
            if (need === 'grid') gridWanted = true;
            steps.push({
              id: stepId,
              index: steps.length,
              ...(actors.length > 1 ? { actor: actors[active]!.name } : {}),
              kind: 'look',
              label: `look: the ${need === 'grid' ? 'numbered grid' : 'screenshot'} for ${next.target}`,
              status: 'done',
              requirements: [],
              screen: cur.obs.screenKey,
              tree: cur.id,
              at: new Date().toISOString(),
              ms: 0,
            });
            feedback = {
              lastAction: null,
              note:
                need === 'grid'
                  ? `the screenshot with the numbered grid is attached this turn: answer ${a.kind} again with its cells (every place of the gesture as a cell of that grid)`
                  : `the screenshot is attached this turn: answer ${a.kind} again with box in its pixels`,
            };
            log(`${stepId} ${a.kind} without the ${need}: attached next turn`);
            continue;
          }
        }
        const knownRefs = new Set(flat(cur.obs.tree).map((n) => n.ref));
        const rec: StepRecord = {
          id: stepId,
          index: steps.length,
          ...(actors.length > 1 ? { actor: actors[active]!.name } : {}),
          kind: 'act',
          label: labelOf(next.action, next.target),
          detail: next.expectedEffect,
          status: 'done',
          requirements: next.requirements,
          screen: cur.obs.screenKey,
          tree: cur.id,
          at: new Date().toISOString(),
          ms: 0,
        };
        try {
          // type without a ref goes to the focused field: with the keyboard up, right after a grid tap, or when the tree marks a field focused
          const fieldFocused =
            flat(cur.obs.tree).some(
              (n) => (n.role === 'textfield' || n.role === 'securefield') && n.state?.focused,
            ) ||
            (lastRan != null &&
              lastRan === steps[steps.length - 1] &&
              (lastRan.action as { kind?: string } | undefined)?.kind === 'tap' &&
              /^(textfield|securefield)\b/.test(lastRan.target ?? ''));
          let action = toAction(
            next.action,
            req.appId,
            knownRefs,
            req.launch,
            secrets,
            gridSpec,
            cur.obs.keyboardVisible ||
              fieldFocused ||
              (steps[steps.length - 1]?.action as { kind?: string } | undefined)?.kind === 'tapAt',
            sentImage,
          );
          // Element first: a grid tap on something the tree lists is pressed as that element (see elementAtPoint).
          // A grid cell that only partly covers the row of text the controller named: that text's centre (brain/text-snap.ts).
          if (
            action.kind === 'tapAt' &&
            !action.long &&
            next.action.kind === 'tapCell' &&
            gridSpec === FULL_GRID &&
            next.target &&
            cur.shotPath
          ) {
            const snap = snapCellToText(
              action,
              { w: 100 / FULL_GRID.cols, h: 100 / FULL_GRID.rows },
              next.target,
              await ocr(path.join(out, cur.shotPath)).catch(() => []),
            );
            if (snap) {
              log(
                `${stepId}: cell ${next.action.cell} only partly covers "${snap.text.slice(0, 50)}", which the target names — tapped at its centre (${snap.x}%,${snap.y}%)`,
              );
              action = { ...action, x: snap.x, y: snap.y };
            }
          }
          if (
            action.kind === 'tapAt' &&
            !action.long &&
            next.action.kind === 'tapCell' &&
            gridSpec === FULL_GRID &&
            next.action.cell != null
          ) {
            const fix = cellFix.get(next.action.cell),
              c = cellCenter(next.action.cell);
            if (fix && c && action.x === c.x && action.y === c.y) {
              log(
                `${stepId}: cell ${next.action.cell} - its centre missed before and (${fix.x}%,${fix.y}%) worked: tapped there`,
              );
              action = { ...action, x: fix.x, y: fix.y };
            }
          }
          if (action.kind === 'tapAt' && !action.long && !cur.obs.outside) {
            const hit = elementAtPoint(
              cur.obs,
              pointOf({ x: action.x, y: action.y }, cur.obs.viewport, (r) => nodeOf(cur.obs, r)!),
            );
            // …unless that element holds other controls (a merged container): its own tap point may be elsewhere in it,
            // so the cell the controller aimed at is tapped as such.
            if (hit && !holdsControls(hit, flat(cur.obs.tree))) {
              log(
                `${stepId}: cell lands on ${hit.role} "${(hit.name ?? '').slice(0, 50)}" — pressed as that element`,
              );
              rec.target = describe(hit);
              action = { kind: 'tap', ref: hit.ref };
            }
          }
          // Visible text → its position: an element of the tree that describes what is on top (the app, SpringBoard, the
          // Android system UI) named exactly so; else text recognition on this turn's screenshot.
          // "Edit > Add Widget": a chain of texts — the first is tapped now, each next one as soon as it shows, in this one
          // turn (menus and modes that close by themselves before the next turn: the iOS Home Screen's edit mode ends
          // within a minute of the long press that opened it, probes 2026-10-22 and 10-27).
          const chain = action.kind === 'tapText' ? tapChain(action.text) : [];
          if (action.kind === 'tapText' && chain.length > 1)
            action = { ...action, text: chain[0]! };
          if (action.kind === 'tapText')
            action = await resolveTapText(
              action,
              cur.obs,
              cur.shotPath ? path.join(out, cur.shotPath) : null,
            );
          // Android: a tap on an element of the system's own notification views (a heads-up, the shade's rows) is the
          // notification's open, performed as the tapNotification op: it waits for the notification, opens the shade and
          // taps it there, and tries again when it missed. A plain tap on a heads-up races its own timeout (g1103 Android
          // 10 phone permissions-notify: tapText "Order shipped" on the heads-up, applied, and the app read "Opened from
          // notification: none").
          if (
            req.platform === 'android' &&
            (action.kind === 'tap' || action.kind === 'tapText') &&
            !('long' in action && action.long)
          ) {
            const inNotes = new Set<string>();
            const mark = (n: UiNode, inside: boolean) => {
              const here =
                inside ||
                /^com\.android\.systemui:id\/(notification_stack_scroller|notification_panel|heads_up|expanded)$/.test(
                  n.id ?? '',
                );
              if (here && n.ref) inNotes.add(n.ref);
              for (const c of n.children ?? []) mark(c, here);
            };
            mark(cur.obs.tree, false);
            const t = action.kind === 'tap' ? nodeOf(cur.obs, action.ref) : undefined,
              text = action.kind === 'tapText' ? action.text : t?.name;
            if (
              (t && inNotes.has(t.ref)) ||
              (action.kind === 'tapText' &&
                flat(cur.obs.tree).some(
                  (n) =>
                    inNotes.has(n.ref) &&
                    n.name &&
                    n.name.toLowerCase().includes(String(text ?? '').toLowerCase()),
                ))
            ) {
              if (text) {
                log(
                  `${stepId}: a tap on the notification "${text}" is performed as its open (device tapNotification)`,
                );
                action = { kind: 'device', op: 'tapNotification', value: text } as Action;
              }
            }
          }
          // Over a system sheet read through XCTest (adapter-tagged wdaType): a grid tap inside one of its controls (the
          // smallest that is not plain text) is that control's press — a Files picker item picks on its cell's press,
          // never on a touch at its name or date (2026-10-28).
          if (action.kind === 'tapAt' && !action.long && cur.obs.outside) {
            const p = pointOf({ x: action.x, y: action.y }, cur.obs.viewport, (r) =>
              nodeOf(cur.obs, r)!,
            );
            const inside = flat(cur.obs.tree).filter(
              (n) =>
                typeof n.attrs?.wdaType === 'string' &&
                n.role !== 'text' &&
                p.x >= n.bounds.x &&
                p.x <= n.bounds.x + n.bounds.w &&
                p.y >= n.bounds.y &&
                p.y <= n.bounds.y + n.bounds.h,
            );
            const hit = inside.sort((m, n) => m.bounds.w * m.bounds.h - n.bounds.w * n.bounds.h)[0];
            if (hit) {
              log(
                `${stepId}: cell lands in the sheet's ${hit.role} "${(hit.name ?? '').slice(0, 50)}" — pressed as that element`,
              );
              rec.target = describe(hit);
              action = { kind: 'tap', ref: hit.ref };
            }
          }
          const target = next.action.ref ? nodeOf(cur.obs, next.action.ref) : undefined;
          // A credential step is recorded (and saved in the warm lock) by name, never with the value.
          rec.target = target ? describe(target) : undefined;
          rec.action =
            next.action.kind === 'typeCredential' &&
            (action.kind === 'type' || action.kind === 'typeFocused')
              ? {
                  kind: 'typeCredential',
                  ...(action.kind === 'type' ? { ref: action.ref } : {}),
                  credential: next.action.credential,
                  field: next.action.field,
                  submit: action.submit,
                }
              : action;
          rec.source = source;
          if (proposal?.kind === 'decision') {
            rec.warmStep = proposal.step.id;
            rec.warmBasis = proposal.basis;
          }
          if (target) rec.signature = signatureOf(target, cur.obs);
          if (
            target &&
            target.state.enabled === false &&
            (action.kind === 'tap' || action.kind === 'type')
          )
            throw new Error(`target ${describe(target)} is disabled`);
          // iOS: a row-wide button named "<label>, <value>" with the value's own text inside it at its trailing end is a
          // SwiftUI menu picker (or a navigation row showing its value): the touch that opens it is on the value, and a
          // tap at the row's centre does nothing (rr1103 iPad 18 choices: "Country, Australia" tapped twice at its
          // centre with no effect; the popover opened on the "Australia" text). The tap goes to the value text.
          if (
            req.platform === 'ios' &&
            action.kind === 'tap' &&
            !action.long &&
            target &&
            target.role === 'button' &&
            target.bounds.w >= cur.obs.viewport.w * 0.6
          ) {
            const m = /^(.+?), (.+)$/.exec(target.name ?? '');
            const b = target.bounds;
            const valueNode = m
              ? flat(cur.obs.tree).find(
                  (n) =>
                    n.ref !== target.ref &&
                    n.role === 'text' &&
                    (n.name ?? '').trim() === m[2]!.trim() &&
                    n.bounds.x >= b.x + b.w * 0.5 &&
                    n.bounds.y >= b.y - 2 &&
                    n.bounds.y + n.bounds.h <= b.y + b.h + 2,
                )
              : undefined;
            if (valueNode) {
              log(
                `${stepId}: ${describe(target)} is a row showing its value "${m![2]}": tapped on the value text (${valueNode.ref})`,
              );
              action = { ...action, ref: valueNode.ref };
            }
          }
          // A target covered by a sheet, drawer, dialog or the keyboard: the tap would land on what is drawn over it.
          if (
            target &&
            (action.kind === 'tap' || action.kind === 'type' || action.kind === 'clear') &&
            occludedRefs(cur.obs).has(target.ref)
          )
            throw new Error(
              `target ${describe(target)} is behind another layer (a sheet, dialog, drawer or the keyboard is drawn over it): close or scroll that first, or act on what is on top`,
            );
          // The screen can change between the observation and the decision: an app presents its sheet asynchronously right
          // after a permission grant (EventKit's new-event sheet is out of process, so the tree still shows the app), and a
          // ref tap then lands on whatever the sheet has at that position — "Add to calendar" hit "Add Attachment…", the
          // event was saved twice (bench img-1023, 2026-10-23). After a prompt or sheet, a ref action gets a fresh look
          // first; a changed screen refuses it and the next turn decides from what is there now.
          // Likewise after an action that showed no effect yet: what it asked for can arrive while the next step is being
          // decided — the share sheet came ~2 s after "Share link", and the retry, a touch where the button was, landed
          // above the sheet and dismissed it ("Share: dismissed", gate-1029a flutter-ios-dialogs-share; the run's video).
          if (
            (justBack && usesRef(action)) ||
            (lastWasAct && treeUnchangedAfterAct && (usesRef(action) || action.kind === 'tapAt'))
          ) {
            const fresh = await s!.observe();
            observations++;
            const fh = fresh.screenKey.split('#').pop() ?? '';
            if ((fresh.outside ?? '') !== (cur.obs.outside ?? '') || fh !== treeHash)
              throw new Error(
                `the screen changed after your observation (${fresh.outside ?? 'the elements are different now'}): nothing was tapped — decide again from the next observation and its screenshot`,
              );
          }
          // A target the tree lists outside the screen (a long list's rows below the fold): a touch at its place lands on
          // whatever the screen shows at that edge — "Web" (y 1257 of 874) opened Canvas, three runs lost their first turns
          // to it (subset-1029). It is scrolled into view first and then acted on where it now is, as a person would.
          let moved: UiNode | undefined;
          if (
            target &&
            (action.kind === 'tap' || action.kind === 'type' || action.kind === 'clear') &&
            target.name &&
            offScreen(target.bounds, cur.obs.viewport)
          ) {
            const vp = cur.obs.viewport,
              b = target.bounds;
            const direction =
              b.y + b.h / 2 < 0
                ? 'up'
                : b.y + b.h / 2 > vp.h
                  ? 'down'
                  : b.x + b.w / 2 < 0
                    ? 'left'
                    : 'right';
            const r = await s!.act({ kind: 'scrollTo', text: target.name, direction });
            actions++;
            const fresh = await s!.observe();
            observations++;
            moved = flat(fresh.tree).find(
              (n) =>
                n.name === target.name &&
                n.role === target.role &&
                !offScreen(n.bounds, fresh.viewport),
            );
            if (!r.applied || !moved)
              throw new Error(
                `target ${describe(target)} is outside the screen and did not come into view (${r.error ?? 'not found after scrolling'}): scrollTo it first`,
              );
            log(
              `${describe(target)} was outside the screen: scrolled into view, then ${action.kind} ${moved.ref}`,
            );
            action = { ...action, ref: moved.ref } as typeof action;
          }
          rec.before = cur.shotPath ? { path: cur.shotPath, width: 0, height: 0 } : undefined;
          const at = moved ?? target;
          if (at && dev)
            rec.marker = {
              left:
                Math.round((10000 * (at.bounds.x + at.bounds.w / 2)) / cur.obs.viewport.w) / 100,
              top: Math.round((10000 * (at.bounds.y + at.bounds.h / 2)) / cur.obs.viewport.h) / 100,
            };
          hashBeforeLastAct = treeHash;
          contentBeforeLastAct = treeContentKey(cur.obs);
          shotBeforeLastAct = cur.shotPath;
          listOffTopBeforeLastAct = flat(cur.obs.tree).some((n) => n.clippedTop);
          rec.actAt = Date.now();
          lastActObs = { obs: cur.obs, template: cur.template };
          looksSinceAct = 0;
          lastActCheckpoint = source === 'model' && !!next.checkpoint;
          {
            const now = flat(cur.obs.tree).map(
              (n) => `${n.role}|${n.name ?? ''}|${n.value ?? ''}|${JSON.stringify(n.state ?? {})}`,
            );
            // An action on a system screen (a permission prompt) keeps what the app showed before it: an element that sat
            // there all along is still "the same as before" when the app is back (a floating button recorded as the sign
            // of being signed in, after Allow on the notification prompt: j_mwergmx1817c559d42, 2026-11-13).
            beforeLastAct =
              cur.obs.outside && beforeLastAct
                ? { step: beforeLastAct.step, texts: new Set([...beforeLastAct.texts, ...now]) }
                : { step: stepId, texts: new Set(now) };
          }
          if (action.kind === 'tapAt') rec.marker = { left: action.x, top: action.y };
          // Gestures are marked where the finger lands: a slide at the slider's new position, a drag at its start, a pinch
          // at its centre, an edge swipe at the edge.
          if (dev) {
            const vp = cur.obs.viewport,
              pct = (p: { x: number; y: number }) => ({
                left: Math.round((10000 * p.x) / vp.w) / 100,
                top: Math.round((10000 * p.y) / vp.h) / 100,
              });
            const nodeAt = (r: string) => {
              const n = nodeOf(cur.obs, r);
              if (!n) throw new Error(`ref ${r} is not on the current screen`);
              return n;
            };
            if (action.kind === 'slide' && target)
              rec.marker = pct(slidePoint(target.bounds, action.to));
            else if (action.kind === 'drag') rec.marker = pct(dragStart(action, vp, nodeAt));
            else if (action.kind === 'pinch')
              rec.marker = action.at ? pct(pointOf(action.at, vp, nodeAt)) : { left: 50, top: 50 };
            else if (action.kind === 'edgeSwipe') {
              const p = edgeSwipePoints(action.edge, vp);
              rec.marker = pct({ x: p.x1, y: p.y1 });
            }
            // The whole finger path for the review video (a drag's line, a pinch's two lines); kept out of the records.
            try {
              const fp = fingerPaths(action, cur.obs, nodeAt);
              if (fp.length) fingerTrails.set(stepId, fp);
            } catch {
              /* marker only */
            }
          }
          lastCell =
            next.action.kind === 'tapCell' && gridSpec === FULL_GRID ? next.action.cell : null;
          if (rec.marker) live?.tapAt(rec.marker.left, rec.marker.top, action.kind);
          // Frames pause while an action is sent (a screenshot taken mid-gesture disturbs its timing) - but not for a
          // wait, where nothing is sent, nor for typing on Android, which takes seconds and froze the live view meanwhile.
          const keepFrames =
            action.kind === 'wait' ||
            (req.platform === 'android' &&
              (action.kind === 'type' || action.kind === 'typeFocused'));
          const receipt =
            live && !keepFrames ? await live.around(() => s!.act(action)) : await s.act(action);
          actions++;
          actDoneAt.set(stepId, Date.now());
          rec.receipt = {
            applied: receipt.applied,
            error: receipt.error ?? null,
            ...(receipt.fact ? { fact: receipt.fact } : {}),
          };
          if (!receipt.applied) throw new Error(receipt.error ?? 'not applied');
          for (let ci = 1; ci < chain.length; ci++) {
            const label = chain[ci]!;
            const done = chain
              .slice(0, ci)
              .map((t) => `"${t}"`)
              .join(', ');
            await new Promise((r) => setTimeout(r, 1200));
            const o2 = await s!.observe();
            observations++;
            const sc2 = await shot(`${stepId}-chain${ci}`);
            let a2: Action;
            try {
              a2 = await resolveTapText(
                { kind: 'tapText', text: label },
                o2,
                sc2?.path ? path.join(out, sc2.path) : null,
              );
            } catch (e) {
              throw new Error(
                `tapped ${done}, then "${label}" was not on the screen that followed (${(e as Error).message.replace(/^tapText: /, '').slice(0, 120)}) — the chain stopped there`,
              );
            }
            const r2 = await s!.act(a2);
            actions++;
            if (!r2.applied)
              throw new Error(
                `tapped ${done}, then "${label}": ${r2.error ?? 'not applied'} — the chain stopped there`,
              );
            journal.push(`${cur.id}@${cur.template} | ${rec.label} | chain: "${label}" tapped`);
          }
          // A drag to an anchor of another element (to.ref + at): where did the dragged element end up? The finger's end
          // point is exact, but what the app does with the element is not (it may follow the finger's offset within the
          // element, snap, or be clamped): one corrective drag of the remaining delta when it is more than 10 pt off
          // (b2/b3: "drag the purple square to the bottom-right" ended mid-area and was judged a mismatch).
          if (
            action.kind === 'drag' &&
            'ref' in action.from &&
            action.to &&
            'ref' in action.to &&
            action.to.at &&
            action.to.at !== 'center' &&
            !action.via &&
            target
          ) {
            try {
              const vp = cur.obs.viewport,
                nodeAt = (r: string) =>
                  nodeOf(cur.obs, r) ??
                  (() => {
                    throw new Error(`no ${r}`);
                  })();
              const want = dragEnd(action, vp, nodeAt),
                sig = signatureOf(target, cur.obs);
              await new Promise((r) => setTimeout(r, 700));
              const o2 = await s!.observe();
              observations++;
              const res = resolveSignature(o2, sig);
              // Not for an element known only by its place among equals (a row's reorder handle "≡", one per row): a
              // reorder moves it among them, so the ordinal names another row's handle and the correction drags that row.
              // a1103 RN Android gestures: the handle dragged to Delta's bottom read "699 pt off", the correction took
              // Bravo's handle, Order: Charlie, Delta, Alpha, Bravo (twice). One drag reorders on every toolkit
              //.
              if (res.status === 'unique' && sig.of > 1 && !sig.id)
                log(
                  `${stepId}: the dragged element is one of ${sig.of} alike (${sig.role}${sig.name ? ` "${sig.name.slice(0, 30)}"` : ''}): no corrective drag`,
                );
              else if (res.status === 'unique') {
                const b2 = res.node.bounds,
                  c2 = { x: b2.x + b2.w / 2, y: b2.y + b2.h / 2 },
                  off = Math.hypot(want.x - c2.x, want.y - c2.y);
                if (off > 10 && off < Math.max(vp.w, vp.h) / 2) {
                  const fix: Action = {
                    kind: 'drag',
                    from: { x: (c2.x / vp.w) * 100, y: (c2.y / vp.h) * 100 },
                    to: { x: (want.x / vp.w) * 100, y: (want.y / vp.h) * 100 },
                    hold: action.hold,
                  };
                  const r3 = await s!.act(fix);
                  actions++;
                  log(
                    `${stepId}: the dragged element landed ${Math.round(off)} pt from the ${action.to.at} anchor — corrective drag ${r3.applied ? 'applied' : `failed: ${r3.error ?? ''}`}`,
                  );
                  journal.push(
                    `${cur.id}@${cur.template} | ${rec.label} | corrected by ${Math.round(off)} pt`,
                  );
                  // On the record for the verifier: a correction can hide an app that drops elements off the finger (a
                  // single drag is what a user does; where it landed is part of the evidence).
                  const note = `after the drag the element sat ${Math.round(off)} pt from the requested spot (${action.to.at} of the target); the engine then dragged it the remaining distance${r3.applied ? '' : ' (that second drag failed)'}`;
                  if (rec.receipt)
                    rec.receipt = {
                      ...rec.receipt,
                      fact: rec.receipt.fact ? `${rec.receipt.fact}; ${note}` : note,
                    };
                } else if (off > 10)
                  log(
                    `${stepId}: the dragged element is ${Math.round(off)} pt from the anchor (left as is: too far to be the same move)`,
                  );
              }
            } catch (e) {
              log(`${stepId}: drag check skipped (${(e as Error).message.slice(0, 100)})`);
            }
          }
          // A replay acts faster than the model thinks; give RN/WebView screens the settle time a cold run got for free.
          // Outside the app the next screenshot is what the controller acts on: let animations (a switch, a sheet) finish.
          await timed(
            'engine:settle-wait',
            () =>
              new Promise((r) =>
                setTimeout(
                  r,
                  action.kind === 'launch'
                    ? 1500
                    : source === 'warm'
                      ? 1500
                      : cur.obs.outside
                        ? 1200
                        : 500,
                ),
              ),
          );
          if (action.kind !== 'terminate')
            rec.after = await timed('engine:after-shot', () => shot(`${stepId}-after`));
          feedback = {
            lastAction: {
              step: stepId,
              kind: action.kind,
              target: rec.target ?? null,
              expectedEffect: next.expectedEffect,
            },
            applied: true,
            ...(receipt.fact ? { deviceFact: receipt.fact } : {}),
          };
          if (/^(scroll|scrollTo|swipe)$/.test(action.kind)) scrolledScreens.add(cur.obs.screenKey);
          journal.push(
            `${cur.id}@${cur.template} | ${rec.label} | applied${source === 'warm' ? ' (warm)' : ''}`,
          );
          if (replay && source === 'warm') {
            replay.replayed++;
            replay.advance();
          } else if (replay && proposal?.kind === 'fallback') {
            lastFallbackActed = true;
            if (replay.fallbackHitsSavedStep(action.kind, target, cur.obs)) {
              replay.events.push(
                `${cur.id}: controller hit the saved element of ${replay.step?.id}; advancing`,
              );
              replay.advance();
            }
          }
        } catch (e) {
          // (a step that failed in the cold run too, after moving the screen on, is part of the path: move on as the cold run did)
          const st0 = replay?.step;
          if (replay && source === 'warm' && st0?.kind === 'act' && st0.failedInCold) {
            replay.replayed++;
            replay.advance();
            replay.events.push(
              `${cur.id}: replayed ${next.action.kind} failed as in the cold run — moving on`,
            );
          } else if (replay && source === 'warm') {
            replay.markFailed();
            replay.events.push(
              `${cur.id}: replayed ${next.action.kind} not applied — ${(e as Error).message.slice(0, 80)}`,
            );
          }
          rec.status = 'failed';
          rec.detail = (e as Error).message;
          feedback = {
            lastAction: { step: stepId, kind: next.action.kind, target: next.target },
            applied: false,
            error: rec.detail,
          };
          journal.push(
            `${cur.id}@${cur.template} | ${rec.label} | NOT applied: ${rec.detail.slice(0, 80)}`,
          );
          log(`action rejected: ${rec.detail}`);
        }
        {
          const term = next.action.kind === 'terminate',
            r0 = rec;
          pendingDrain = timed('engine:evidence', () => drainLogs(stepId, term)).then((proc) => {
            if (proc) r0.receipt = { ...(r0.receipt ?? {}), process: proc };
          });
        }
        rec.ms = Date.now() - t;
        steps.push(rec);
        if (live) {
          const r0 = rec;
          void (async () =>
            live!.step(
              {
                id: r0.id,
                n: r0.index,
                label: r0.label,
                kind:
                  r0.action && typeof r0.action === 'object'
                    ? String((r0.action as { kind?: string }).kind ?? 'act')
                    : 'act',
                status: r0.status,
                url: r0.screen ?? '',
                navigated: null,
                tab: 0,
                at: r0.at,
                detail: r0.detail ?? null,
                tap: r0.marker ? { x: r0.marker.left, y: r0.marker.top } : null,
              },
              null,
              r0.after ? await pngFileToJpeg(path.join(out, r0.after.path)) : null,
            ))();
        }
        log(`${stepId} ${rec.label} ${rec.status} ${rec.ms} ms`);
      } else if (next.type === 'capture') {
        const recorded: string[] = [];
        const rejected: string[] = [];
        const stale: string[] = [];
        for (const c of next.captures) {
          const unknownReq = c.requirementIds.filter(
            (r) => !plan!.obligations.some((o) => o.id === r),
          );
          if (unknownReq.length) {
            rejected.push(`${c.ref}: unknown requirement ids ${unknownReq.join(',')}`);
            continue;
          }
          if (c.ref === 'device' || c.ref === 'deviceFact') {
            // Device-sourced capture: what the phone itself reported in the latest device action (calendar entries, the
            // notification list, contacts, the clipboard …). The value must be in that fact; the verifier sees the same fact.
            const last = [...steps]
              .reverse()
              .find((s) => s.kind === 'act' && s.receipt && 'fact' in s.receipt && s.receipt.fact);
            const fact = last ? String(last.receipt!.fact) : '';
            if (!last) {
              rejected.push(
                `${c.ref}: no device action has reported a fact yet — run the device op first (calendar, notifications, contacts, clipboardRead, appFiles …)`,
              );
              continue;
            }
            const norm = (x: string) =>
              x
                .replace(/[\u2066-\u2069\u200e\u200f\u200b\ufeff]/g, '')
                .replace(/\s+/g, ' ')
                .trim()
                .toLowerCase();
            if (!norm(fact).includes(norm(c.value))) {
              rejected.push(
                `${c.ref}: value "${c.value}" is not in what the phone reported at ${last.id} (${fact.slice(0, 200)})`,
              );
              continue;
            }
            const cap: Capture = {
              id: `c${captures.length + 1}`,
              observation: cur.id,
              requirementIds: c.requirementIds,
              subject: c.subject,
              property: c.property,
              value: c.value,
              ref: 'device',
              element: `(reported by the phone at ${last.id} ${last.label}: ${fact.slice(0, 300)})`,
              screenshot: cur.shotPath,
            };
            captures.push(cap);
            recorded.push(`${cap.id}=${c.value} (device, ${last.id})`);
            continue;
          }
          if (c.ref === 'screenshot') {
            // Screenshot-sourced capture: allowed only when the screenshot was attached this turn; the verifier sees the same image.
            if (!(wantVision && cur.shotPath)) {
              rejected.push('screenshot: no screenshot was attached this turn — use look first');
              continue;
            }
            const cap: Capture = {
              id: `c${captures.length + 1}`,
              observation: cur.id,
              requirementIds: c.requirementIds,
              subject: c.subject,
              property: c.property,
              value: c.value,
              ref: 'screenshot',
              element: `(read from screenshot ${cur.id}; not in the accessibility tree)`,
              screenshot: cur.shotPath,
            };
            captures.push(cap);
            recorded.push(`${cap.id}=${c.value} (screenshot)`);
            continue;
          }
          const node = nodeOf(cur.obs, c.ref);
          if (!node) {
            rejected.push(`${c.ref}: not on screen`);
            continue;
          }
          const texts = [node.name, node.value].filter((v): v is string => v !== undefined);
          // Apps wrap numbers in bidi isolate marks and use NBSP; compare without invisible characters.
          const norm = (t: string) =>
            t
              .replace(/[\u2066-\u2069\u200e\u200f\u200b\ufeff]/g, '')
              .replace(/\u00a0/g, ' ')
              .trim();
          const want = norm(c.value);
          // A toggle's value is its state (an unlabeled Flutter switch has no text at all): on/off, checked/unchecked.
          // (iOS reports a Flutter switch as a checkbox whose value is "1" / "0")
          const isOn = node.state?.checked || node.value === '1';
          const toggled = ['switch', 'checkbox', 'radio'].includes(node.role)
            ? isOn
              ? ['checked', 'on', 'enabled', 'true', '1']
              : ['unchecked', 'off', 'disabled', 'false', '0']
            : [];
          if (
            !toggled.includes(want.toLowerCase()) &&
            !texts.some(
              (tx) =>
                norm(tx).includes(want) ||
                want.includes(norm(tx)) ||
                (want.includes('[SECRET]') && norm(redact(tx)) === want),
            )
          ) {
            rejected.push(
              `${c.ref}: value "${c.value}" is not the element's text (${texts.map((x) => `"${x}"`).join(' / ')})`,
            );
            continue;
          }
          // The request names the readout by its label and this element shows another one: the named line is off the
          // screen (observe.ts offScreenLabel). Said once per requirement; a second capture of it is taken as it is.
          const treeTexts = flat(cur.obs.tree)
            .flatMap((n) => [n.name, n.value])
            .filter((v): v is string => !!v);
          const offLabel = plan!.obligations
            .filter(
              (o) =>
                c.requirementIds.includes(o.id) &&
                o.kind === 'observation' &&
                !labelNudged.has(o.id),
            )
            .map((o) => ({ o, l: offScreenLabel(o.sourceQuote, texts, treeTexts) }))
            .find((x) => x.l);
          if (offLabel) {
            labelNudged.add(offLabel.o.id);
            rejected.push(
              `${c.ref}: the request names "${offLabel.l}:", and ${texts.map((x) => `"${x}"`).join(' / ')} is a different readout; "${offLabel.l}" is not on the screen — it may be further down: scrollTo "${offLabel.l}" and capture it there (if it is nowhere, capture this again and it is taken)`,
            );
            continue;
          }
          const cap: Capture = {
            id: `c${captures.length + 1}`,
            observation: cur.id,
            requirementIds: c.requirementIds,
            subject: c.subject,
            property: c.property,
            value: c.value,
            ref: c.ref,
            element: describe(node),
            signature: signatureOf(node, cur.obs),
            screenshot: cur.shotPath,
            bounds: node.bounds,
          };
          // An element that was on the screen, the same, before the last action: it shows that it stayed, never what the
          // action did. Said to the controller and kept on the capture for the verifier.
          if (
            beforeLastAct?.texts.has(
              `${node.role}|${node.name ?? ''}|${node.value ?? ''}|${JSON.stringify(node.state ?? {})}`,
            )
          ) {
            cap.unchangedSince = beforeLastAct.step;
            stale.push(
              `${cap.id} ("${c.value}") was on the screen, the same, before ${beforeLastAct.step}: it is evidence that it stayed, not of what that action did - for the action's outcome record what arrived or changed`,
            );
          }
          captures.push(cap);
          recorded.push(`${cap.id}=${c.value}`);
        }
        steps.push({
          id: stepId,
          index: steps.length,
          ...(actors.length > 1 ? { actor: actors[active]!.name } : {}),
          kind: 'capture',
          label: `capture ${recorded.join(', ') || '(none)'}`,
          detail: rejected.join('; ') || undefined,
          status: rejected.length && !recorded.length ? 'failed' : 'done',
          requirements: next.captures.flatMap((c) => c.requirementIds),
          source,
          ...(proposal?.kind === 'decision'
            ? { warmStep: proposal.step.id, warmBasis: proposal.basis }
            : {}),
          screen: cur.obs.screenKey,
          tree: cur.id,
          after: cur.shotPath ? { path: cur.shotPath, width: 0, height: 0 } : undefined,
          at: new Date().toISOString(),
          ms: Date.now() - t,
        });
        if (replay && source === 'warm') {
          if (recorded.length) {
            replay.replayed++;
            replay.advance();
          } else replay.markFailed();
        } else if (
          replay &&
          proposal?.kind === 'fallback' &&
          recorded.length &&
          replay.fallbackCoversSavedCapture(next.captures.flatMap((c) => c.requirementIds))
        ) {
          replay.events.push(
            `${cur.id}: controller captured the saved requirements of ${replay.step?.id}; advancing`,
          );
          replay.advance();
        }
        feedback = {
          lastAction: { step: stepId, kind: 'capture' },
          recorded,
          rejected,
          ...(stale.length ? { note: stale.join('; ') } : {}),
        };
        journal.push(
          `${cur.id} | capture ${recorded.join(', ')}${rejected.length ? ` | rejected: ${rejected.join('; ')}` : ''}`,
        );
        log(
          `${stepId} capture ${recorded.join(', ')}${rejected.length ? ` rejected: ${rejected.join('; ')}` : ''}`,
        );
      } else if (next.type === 'verify') {
        const ids = next.requirements.filter((id) => plan!.obligations.some((o) => o.id === id));
        const result = ids.length ? await verify(ids, cur) : [];
        steps.push({
          id: stepId,
          index: steps.length,
          ...(actors.length > 1 ? { actor: actors[active]!.name } : {}),
          kind: 'verify',
          label: `verify ${ids.join(', ')}`,
          detail: result.map((c) => `${c.id}:${c.status}`).join(' '),
          status: 'done',
          requirements: ids,
          source,
          ...(proposal?.kind === 'decision'
            ? { warmStep: proposal.step.id, warmBasis: proposal.basis }
            : {}),
          screen: cur.obs.screenKey,
          tree: cur.id,
          at: new Date().toISOString(),
          ms: Date.now() - t,
        });
        feedback = {
          lastAction: { step: stepId, kind: 'verify' },
          checks: result.map((c) => ({
            id: c.id,
            status: c.status,
            reason: c.reason.slice(0, 300),
          })),
        };
        // A readout the request names by its label, judged not shown, while that label is nowhere on the screen: it may be
        // below the fold (fix-1029i flutter-android-android-device: the tester looked, verified "missing" and stopped
        // without scrolling). Said once per requirement, like the capture guard.
        {
          const treeTexts = flat(cur.obs.tree)
            .flatMap((n) => [n.name, n.value])
            .filter((v): v is string => !!v);
          const off = result
            .filter((c) => c.status === 'missing' || c.status === 'agent_error')
            .flatMap((c) => {
              const o = plan!.obligations.find((x) => x.id === c.id);
              if (!o || o.kind !== 'observation' || labelNudged.has(o.id)) return [];
              const l = offScreenLabel(o.sourceQuote, [], treeTexts);
              return l ? [{ id: o.id, l }] : [];
            });
          for (const x of off) labelNudged.add(x.id);
          if (off.length)
            feedback = {
              ...feedback,
              note: off
                .map(
                  (x) =>
                    `"${x.l}:" (${x.id}) is not on the screen — it may be further down: scrollTo "${x.l}", then capture it`,
                )
                .join('; '),
            };
        }
        journal.push(`${cur.id} | verify ${result.map((c) => `${c.id}:${c.status}`).join(' ')}`);
        if (replay && source === 'warm') {
          replay.replayed++;
          replay.advance();
        }
        if (result.some((c) => c.status === 'mismatch')) {
          // Before a mismatch fails the run, the steps before it that are not verified yet are checked: one the tester
          // did not do (agent_error / missing) is redone first, at most twice (2026-10-28, an Android 10 canary: the
          // "Show notifications" switch tap missed, and "Notifications: allowed" was judged a product failure).
          const first = plan.obligations.findIndex((o) =>
            result.some((c) => c.status === 'mismatch' && c.id === o.id),
          );
          const before = plan.obligations
            .slice(0, Math.max(0, first))
            .map((o) => o.id)
            .filter((id) => !ids.includes(id) && checks.get(id)?.status !== 'verified');
          const pre =
            before.length && verifyRedos < 2 && calls() < req.limits.maxModelCalls - 3
              ? await verify(before, cur)
              : [];
          const undone = pre.filter((c) => c.status === 'agent_error' || c.status === 'missing');
          if (undone.length) {
            verifyRedos++;
            for (const c of undone) claimed.delete(c.id);
            // (the mismatch is held, not final: it is verified again after the redo — a mismatch stays only when it was
            // the last word; staging canaries 2026-10-30 failed on an early "online" reading the final check had verified)
            for (const c of result) if (c.status === 'mismatch') checks.delete(c.id);
            feedback = {
              lastAction: { step: stepId, kind: 'verify' },
              checks: [...result, ...pre].map((c) => ({
                id: c.id,
                status: c.status,
                reason: c.reason.slice(0, 300),
              })),
              note: `the check failed, but the verifier says these earlier steps were not done: ${undone.map((c) => `${c.id} (${c.reason.slice(0, 160)})`).join('; ')}. Do them (look at the screen first), then verify again.`,
            };
            journal.push(
              `${cur.id} | mismatch held: earlier steps not done: ${undone.map((c) => c.id).join(', ')}`,
            );
            log(
              `${stepId} mismatch held (round ${verifyRedos}): earlier steps not done: ${undone.map((c) => c.id).join(', ')}`,
            );
            if (replay) {
              replay.events.push(
                `${cur.id}: mismatch with earlier steps not done; controller takes over`,
              );
              warmSummary = summarizeWarm();
              replay = null;
            }
            continue;
          }
          category = 'assertion_failure';
          error = result
            .filter((c) => c.status === 'mismatch')
            .map((c) => `${c.id}: ${c.reason}`)
            .join('; ');
          finished = true;
          break;
        }
      } else if (next.type === 'look') {
        lookRequested = true;
        if (/^\s*grid\b/i.test(next.reason)) gridWanted = true;
        steps.push({
          id: stepId,
          index: steps.length,
          ...(actors.length > 1 ? { actor: actors[active]!.name } : {}),
          kind: 'look',
          label: `look: ${next.reason}`,
          status: 'done',
          requirements: [],
          screen: cur.obs.screenKey,
          tree: cur.id,
          at: new Date().toISOString(),
          ms: Date.now() - t,
        });
        feedback = {
          lastAction: { step: stepId, kind: 'look' },
          note: 'screenshot attached to this observation',
        };
        journal.push(`${cur.id} | look: ${next.reason.slice(0, 80)}`);
      } else if (next.type === 'service') {
        if (!services.catalog.length) {
          feedback = {
            lastAction: null,
            error:
              'this run has no services: return a device action, capture, verify, look or finish',
          };
          continue;
        }
        const key = `${next.service}.${next.action}`;
        if (
          lastService &&
          lastService.key === key &&
          lastService.stepCount === steps.filter((st) => st.kind === 'act').length &&
          !lastService.refused
        ) {
          lastService.refused = true;
          feedback = {
            lastAction: null,
            serviceRefused: key,
            instruction: `You already asked ${key} and it answered (see serviceCalls): use that answer in the app — type the code, open the link — instead of asking again. Ask again only if another message is expected; if so, repeat the call and say why in prompt.`,
          };
          journal.push(`${cur.id} | service ${key} refused: already answered`);
          continue;
        }
        const x = await services.call(
          {
            service: next.service,
            action: next.action,
            prompt: next.prompt,
            params: Object.fromEntries((next.params ?? []).map((q) => [q.name, q.value])),
            ...(next.timeoutMs ? { timeoutMs: next.timeoutMs } : {}),
          },
          cur.id,
        );
        const ex = x.response.extracted,
          extracted = [
            ...(ex.codes ?? []).map((c) => `code ${c}`),
            ...(ex.links ?? []).map((l) => `link ${l}`),
            ...Object.entries(ex.fields ?? {}).map(([k, v]) => `${k}=${v}`),
          ].join('; ');
        steps.push({
          id: stepId,
          index: steps.length,
          ...(actors.length > 1 ? { actor: actors[active]!.name } : {}),
          kind: 'service',
          label: `${key}: ${next.prompt.slice(0, 120)}`,
          detail: x.response.ok
            ? `${x.response.answer.slice(0, 300)}${extracted ? ` | ${extracted}` : ''}`
            : `failed: ${x.response.error ?? 'unknown error'}`,
          status: x.response.ok ? 'done' : 'failed',
          requirements: next.requirements,
          screen: cur.obs.screenKey,
          tree: cur.id,
          at: x.startedAt,
          ms: x.elapsedMs,
          ...{
            service: {
              exchange: x.id,
              service: x.service,
              action: x.action,
              prompt: x.prompt,
              ok: x.response.ok,
              answer: x.response.answer,
              extracted: ex,
              ...(x.response.evidence ? { evidence: x.response.evidence } : {}),
              ...(x.response.error ? { error: x.response.error } : {}),
            },
          },
        } as StepRecord);
        writeSafe(path.join(out, 'service-exchanges.json'), services.evidence());
        if (x.response.ok) {
          lastService = {
            key,
            stepCount: steps.filter((st) => st.kind === 'act').length,
            refused: false,
          };
          feedback = {
            lastAction: { step: stepId, kind: 'service' },
            operation: 'service',
            exchange: x.id,
            service: x.service,
            action: x.action,
            ok: true,
            answer: x.response.answer,
            extracted: ex,
            ...(x.response.evidence ? { evidence: x.response.evidence } : {}),
            instruction:
              'The service-agent answered. Use extracted.codes / extracted.links for exact values and act on them in the app.',
          };
        } else {
          feedback = {
            lastAction: { step: stepId, kind: 'service' },
            operation: 'service-failed',
            exchange: x.id,
            service: x.service,
            action: x.action,
            ok: false,
            error: x.response.error,
            instruction:
              'The service-agent could not answer (nothing arrived in time, or the request was wrong). Check the app for an error or a resend control once; call again with a longer timeoutMs only if the app shows the message was sent.',
          };
        }
        journal.push(
          `${cur.id} | service ${key}${x.response.ok ? '' : ' FAILED'}: ${(x.response.ok ? x.response.answer : (x.response.error ?? '')).slice(0, 100)}`,
        );
        log(
          `${stepId} service ${key} ${x.response.ok ? 'ok' : 'failed'} ${x.elapsedMs}ms${extracted ? ' ' + extracted.slice(0, 120) : ''}`,
        );
      } else if (next.type === 'handoff') {
        const to = actors.findIndex((a) => a.name === next.to);
        if (actors.length < 2 || to < 0 || to === active) {
          feedback = {
            lastAction: null,
            error: `handoff to ${next.to} is not another actor of this run (${actors.map((a) => a.name).join(', ')}); continue as ${me.name} or finish when your items are done`,
          };
          continue;
        }
        if (!readyWork(actors[to]!).length) {
          feedback = {
            lastAction: null,
            error: `${next.to} has no checklist item ready (its items are done or wait on yours): continue with your own items and finish when they are done`,
          };
          continue;
        }
        // Bounded bounce-back (as web): the same handoff twice with nothing newly verified in between means the other actor
        // has nothing more to give; this actor records what it sees and finishes, and the verifier judges.
        const verifiedNow = [...checks.values()].filter((c) => c.status === 'verified').length;
        const repeats = actorSwitches.filter(
          (x) =>
            x.from === me.name &&
            x.to === next.to &&
            /^handoff/.test(x.why) &&
            (x as any).verifiedThen === verifiedNow,
        ).length;
        if (repeats >= 2) {
          feedback = {
            lastAction: null,
            error: `handoff refused: you already handed over to ${next.to} twice and nothing new was verified since — it has nothing more to do. Capture what this screen shows for your items as it is and finish; the verifier decides.`,
          };
          journal.push(`${cur.id} | handoff → ${next.to} refused (bounce)`);
          continue;
        }
        steps.push({
          id: stepId,
          index: steps.length,
          kind: 'handoff',
          label: `handoff → ${next.to}: ${next.note}`,
          status: 'done',
          requirements: next.requirements,
          actor: me.name,
          screen: cur.obs.screenKey,
          tree: cur.id,
          at: new Date().toISOString(),
          ms: 0,
        });
        journal.push(`${cur.id} | handoff → ${next.to}: ${next.note.slice(0, 80)}`);
        await ensureInstance(actors[to]!);
        const n = switchActor(to, `handoff: ${next.note}`);
        (actorSwitches[actorSwitches.length - 1] as any).verifiedThen = verifiedNow;
        feedback = {
          lastAction: { step: stepId, kind: 'handoff' },
          actorSwitch: { youAreNow: n.name, role: n.role, kind: n.kind },
        };
      } else if (
        next.type === 'finish' &&
        actors.length > 1 &&
        (nextActor(active) >= 0 ||
          actors.some(
            (a, i) =>
              i !== active &&
              a.obligations.some(
                (id) =>
                  plan!.obligations.find((x) => x.id === id)?.kind !== 'constraint' && !isDone(id),
              ),
          ))
      ) {
        // (other actors still have items: they may become ready only once this actor's items are verified, just below)
        // This actor's part is done: verify its items, then hand over (or continue if it still has open items).
        const mine = obligationsFor(me)
          .filter((o) => o.kind !== 'constraint')
          .map((o) => o.id)
          .filter((id) => !isDone(id));
        steps.push({
          id: stepId,
          index: steps.length,
          kind: 'finish',
          label: `finish (${me.name}: hands over ${mine.length})`,
          status: 'done',
          requirements: mine,
          actor: me.name,
          screen: cur.obs.screenKey,
          tree: cur.id,
          at: new Date().toISOString(),
          ms: 0,
        });
        for (const id of mine) claimed.add(id);
        const result: Array<{ id: string; status: string; reason: string }> = [];
        const other = nextActor(active);
        if (other >= 0 && readyWork(me).length === 0) {
          await ensureInstance(actors[other]!);
          const n = switchActor(other, `actor ${me.name} finished its part`);
          feedback = {
            lastAction: { step: stepId, kind: 'finish' },
            actorSwitch: { youAreNow: n.name, role: n.role, kind: n.kind },
          };
        } else {
          const open = readyWork(me).map((o) => o.id),
            why = result
              .filter((c) => c.status !== 'verified')
              .map((c) => `${c.id}: ${c.reason}`)
              .join('; ')
              .slice(0, 600);
          feedback = {
            lastAction: { step: stepId, kind: 'finish' },
            finishRejected: true,
            note: open.length
              ? `these items of yours are still open: ${open.join(', ')} — complete them, then finish again${why ? ` (verifier: ${why})` : ''}`
              : `your items are not verified yet (${why || 'no evidence'}): capture or redo them, then finish again`,
          };
        }
      } else if (next.type === 'finish') {
        const pending = plan.obligations
          .map((o) => o.id)
          .filter((id) => checks.get(id)?.status !== 'verified');
        steps.push({
          id: stepId,
          index: steps.length,
          kind: 'finish',
          label: `finish (final verification of ${pending.length})`,
          status: 'done',
          requirements: pending,
          screen: cur.obs.screenKey,
          tree: cur.id,
          at: new Date().toISOString(),
          ms: 0,
        });
        const result = pending.length ? await verify(pending, cur) : [];
        // A mismatch next to an action the verifier says the tester did not do (agent_error) is not yet the app's fault:
        // the controller redoes that action and the item is verified again, within the reconciliation rounds; a mismatch
        // that stands after that, or with every action done, fails the run (2026-10-28, an Android 11 warm canary: the
        // notifications switch tap missed, then "Notifications: allowed" was judged a product failure).
        const redo =
          result.some((c) => c.status === 'mismatch') &&
          result.some((c) => c.status === 'agent_error') &&
          finishRounds < 2 &&
          calls() < req.limits.maxModelCalls - 3;
        const unresolved = result.filter(
          (c) =>
            c.status === 'missing' ||
            c.status === 'agent_error' ||
            (redo && c.status === 'mismatch'),
        );
        if (!redo && result.some((c) => c.status === 'mismatch')) {
          category = 'assertion_failure';
          error = result
            .filter((c) => c.status === 'mismatch')
            .map((c) => `${c.id}: ${c.reason}`)
            .join('; ');
          finished = true;
          break;
        }
        if (unresolved.length && finishRounds < 2 && calls() < req.limits.maxModelCalls - 3) {
          // Reconciliation: the verifier says what evidence is missing; the controller gets it back and continues.
          finishRounds++;
          // (handed-over items the verifier did not accept are open again; their actor takes the turn when it has them)
          for (const c of unresolved) claimed.delete(c.id);
          if (redo) for (const c of result) if (c.status === 'mismatch') checks.delete(c.id); // (verified again after the redo)
          if (
            actors.length > 1 &&
            !unresolved.some((c) => actors[active]!.obligations.includes(c.id))
          ) {
            const to = actors.findIndex((a) =>
              unresolved.some((c) => a.obligations.includes(c.id)),
            );
            if (to >= 0 && to !== active) {
              await ensureInstance(actors[to]!);
              switchActor(to, 'final verification: its items are not verified');
            }
          }
          feedback = {
            lastAction: { step: stepId, kind: 'finish' },
            finishRejected: true,
            note: "finish was premature: the verifier could not verify the obligations below. Obtain the missing evidence, then verify or finish again: when the trace shows the step was already done (saved, sent, added, exported) and only proof of its result is missing, read the result where it lives — a device op that reads it (calendar, contacts, appFiles, notifications, permissions…) or a capture of the screen that shows it — and never do the step again (a second save is a duplicate, and the verifier fails it); when the step was not done, perform it, then capture it. If the route you used did not achieve the step, take the alternative the app offers (the item's own action menu, a long-press, another tab, the toolbar) before concluding there is none; stop only after an alternative was tried and failed.",
            unresolved: unresolved.map((c) => ({
              id: c.id,
              status: c.status,
              reason: c.reason.slice(0, 300),
            })),
          };
          journal.push(
            `${cur.id} | finish rejected: ${unresolved.map((c) => `${c.id}:${c.status}`).join(' ')}`,
          );
          log(`finish rejected (round ${finishRounds}): ${unresolved.map((c) => c.id).join(', ')}`);
          if (replay) {
            replay.events.push(
              `${cur.id}: lock exhausted but ${unresolved.length} obligations unresolved; controller takes over`,
            );
            warmSummary = summarizeWarm();
            replay = null;
          }
          continue;
        }
        finished = true;
        break;
      } else {
        // stop
        // A stop with every checklist item already evidenced is a doubt about recorded evidence, which is the verifier's
        // to settle: it becomes a finish (bench prompts-1024: the widget journey was complete and captured, then the
        // controller stopped over a placeholder it saw later). Once per run; a second stop stands.
        const evidenced = new Set([
          ...captures.flatMap((c) => c.requirementIds),
          ...[...checks.values()].filter((c) => c.status === 'verified').map((c) => c.id),
        ]);
        if (
          !stopToFinishDone &&
          actors.length === 1 &&
          plan.obligations.every((o) => o.kind === 'constraint' || evidenced.has(o.id))
        ) {
          stopToFinishDone = true;
          log(
            `${stepId} stop → finish: every checklist item has evidence (${next.reason.slice(0, 120)})`,
          );
          journal.push(
            `${cur.id} | stop turned into finish: all items evidenced — the verifier judges`,
          );
          decision.next = { type: 'finish' };
          turns[turns.length - 1] = {
            user: record,
            assistant: {
              ...decision,
              engineNote: 'stop turned into finish: every item had evidence',
            },
          };
          const pending = plan.obligations
            .map((o) => o.id)
            .filter((id) => checks.get(id)?.status !== 'verified');
          steps.push({
            id: stepId,
            index: steps.length,
            kind: 'finish',
            label: `finish (final verification of ${pending.length}; the controller wanted to stop: ${next.reason.slice(0, 100)})`,
            status: 'done',
            requirements: pending,
            screen: cur.obs.screenKey,
            tree: cur.id,
            at: new Date().toISOString(),
            ms: 0,
          });
          const result = pending.length ? await verify(pending, cur) : [];
          if (result.some((c) => c.status === 'mismatch')) {
            category = 'assertion_failure';
            error = result
              .filter((c) => c.status === 'mismatch')
              .map((c) => `${c.id}: ${c.reason}`)
              .join('; ');
            finished = true;
            break;
          }
          const unresolved = result.filter(
            (c) => c.status === 'missing' || c.status === 'agent_error',
          );
          if (!unresolved.length) {
            finished = true;
            break;
          }
          feedback = {
            lastAction: { step: stepId, kind: 'finish' },
            finishRejected: true,
            note: 'Your stop was treated as finish because every item had evidence; the verifier could not verify the items below. Obtain the missing evidence if the app allows it, then finish — or stop with the reason.',
            unresolved: unresolved.map((c) => ({
              id: c.id,
              status: c.status,
              reason: c.reason.slice(0, 300),
            })),
          };
          continue;
        }
        // A stop over something not on the screen, on a screen that scrolls and was never scrolled, judges from the part
        // in view (a1113L: the Taps page's third pad sat below a phone on its side; the controller stopped on "no orange
        // pad is visible" with the ScrollView listed). Once per run the controller is sent to scroll first.
        const scroller =
          !cur.obs.outside && !scrolledScreens.has(cur.obs.screenKey)
            ? flat(cur.obs.tree).find(
                (n) => n.role === 'scroll' && n.bounds.h > cur.obs.viewport.h * 0.3,
              )
            : undefined;
        if (scroller && !stopScrollDone) {
          stopScrollDone = true;
          feedback = {
            lastAction: null,
            note: `Before stopping: this screen scrolls (${scroller.ref}) and has not been scrolled. What is not in view may be further along it: scrollTo the target (or scroll ${scroller.ref} down) and look again. Stop only if the scroll ends without it.`,
          };
          log(`${stepId} stop deferred: the screen scrolls (${scroller.ref}) and was not scrolled`);
          journal.push(`${cur.id} | stop deferred: ${scroller.ref} scrolls, never scrolled`);
          continue;
        }
        // A stop decided on a close-up, or while the tree does not describe the screen, judges from a partial or wrong
        // picture (a dialog dismissed, but "the app went back to its launch screen" because the tree says so): the
        // controller looks at the whole screen once before giving up.
        if ((treeBlind || (gridSpec && gridSpec !== FULL_GRID)) && !stopLookDone) {
          stopLookDone = true;
          lookRequested = true;
          feedback = {
            lastAction: null,
            note: 'Before stopping, look at the whole screen: the attached full screenshot (not a close-up) shows what is really there. The accessibility tree may not describe it (an in-app browser, a web dialog): trust the screenshot, and continue if the journey can go on.',
          };
          log(`${stepId} stop deferred: full look first`);
          continue;
        }
        steps.push({
          id: stepId,
          index: steps.length,
          kind: 'stop',
          label: `stop: ${next.reason}`,
          status: 'failed',
          requirements: [],
          screen: cur.obs.screenKey,
          tree: cur.id,
          at: new Date().toISOString(),
          ms: 0,
        });
        category = 'evidence_failure';
        error = `controller stopped: ${next.reason}`;
        finished = true;
        break;
      }
    }
    if (!finished && category === 'passed') {
      category = 'limit_reached';
      error = error ?? 'loop ended without finish';
    }
  } catch (e) {
    const msg = (e as Error).message;
    log(`ERROR ${msg}`);
    if (e instanceof Infra) {
      if (category === 'passed') category = 'engine_failure';
    } // the phone or host failed (launch, allocation): verdict error, rerun — not a judgement on the app
    else if (stopRequested) {
      category = category === 'assertion_failure' ? category : 'evidence_failure';
      error = 'stopped by user';
    }
    // The model client's and the spend ledger's own refusals (src/model/ledger.ts, src/model.ts, the gateway): a limit, not a
    // device or engine failure. Named precisely — the old /budget|ledger|cap|Model|provider/ also caught "screencap",
    // "capture" and File Provider errors and filed device failures as limits (audit 2026-10-28).
    else if (MODEL_LIMIT.test(msg))
      category = category === 'assertion_failure' ? category : 'limit_reached';
    // The connection to the model service failed and stayed failed through the client's retries (src/openai-model.ts:
    // 3 retries, 2 / 8 / 30 s apart): not a verdict on the app, not charged (cloud/worker economics: only passed, failed
    // and inconclusive are billable). The customer reads what happened and runs it again.
    else if (/^network:/.test(msg)) {
      category = 'network';
      error = `The connection to the AI service dropped and did not come back after 3 retries. The run was stopped and is not charged; please run the test again. (${msg.replace(/^network:\s*/, '').slice(0, 160)})`;
      log(`network: ${msg}`);
    } else category = 'engine_failure';
    error = error ?? msg;
  } finally {
    clearTimeout(deadline);
    // The run's own device and surface are the ones to stop/close (an instance actor may be active at the end).
    if (main) {
      ({ dev, s } = main);
    }
    for (const a of actors)
      if (a.isolation === 'instance' && a.surface) {
        try {
          await (a.surface as Surface).close();
        } catch {
          /* ignore */
        }
        if (!allocated.length && (a.device as ReadyDevice).platform === 'ios') {
          try {
            await ios.shutdown((a.device as ReadyDevice).deviceId);
            log(`actor ${a.name}: simulator shut down`);
          } catch {
            /* ignore */
          }
        } else if ((a.device as ReadyDevice).platform === 'android') {
          try {
            await android.forceStop((a.device as ReadyDevice).deviceId, req.appId);
          } catch {
            /* ignore */
          }
        }
      }
    livePhase = 'finishing';
    try {
      await live?.stop({ ...liveState(), phase: 'done' });
      if (live) {
        log(`live view: ${JSON.stringify(live.stats)}`);
        if (live.stats.failed > 3)
          incidents.push({
            type: 'live_view_failed',
            at: new Date().toISOString(),
            data: {
              reason: `${live.stats.failed} of ${live.stats.failed + live.stats.sent} sends failed (${live.stats.lastError ?? ''})`,
            },
          });
      }
    } catch {
      /* ignore */
    }
    try {
      await s?.stopVideo();
    } catch {
      /* ignore */
    }
    if (req.video && videoStartedAt) {
      const v = path.join(out, 'video/run.mp4');
      if (!existsSync(v) || statSync(v).size < 1000)
        log(
          `video missing: the device recording did not start or was not written${req.platform === 'ios' ? ' (a simulator with a stuck earlier recording needs a reboot)' : ''}`,
        );
    }
    try {
      if (pendingDrain) await pendingDrain;
      await drainLogs();
    } catch {
      /* ignore */
    }
    // A crash or hang seen only at the end (after the last turn) still fails the run.
    {
      const fatal = pendingAppErrors.find(isAppFailure);
      if (
        fatal &&
        !(req.expectCrash && fatal.kind === 'crash') &&
        category !== 'assertion_failure' &&
        category !== 'engine_failure'
      ) {
        category = 'assertion_failure';
        error = appFailureText(fatal);
        log(`FAIL ${error}`);
      }
    }
    // Slim guard (device/ios-slim.ts): did the app reach for a daemon slimming turned off? Recorded in result.slim; a hit
    // in an off category taints the run and the CLI reruns it on a stock phone when the verdict is not a pass.
    if (dev?.platform === 'ios' && slimOn()) {
      try {
        slim = await scanFailedLookups(
          dev.deviceId,
          startedAt,
          { pids: appPids, executable: await appExecutable(req.build) },
          await currentCategories(dev.deviceId),
        );
        if (process.env.QA_SLIM_FORCE_TAINT) {
          slim.tainted = true;
          log('slim: QA_SLIM_FORCE_TAINT — experiment: this run counts as tainted');
        }
        if (slim.related?.length)
          log(
            `slim: daemons reached for off categories: ${slim.related
              .slice(0, 6)
              .map(
                (r) =>
                  `${r.requestor} (${r.requestorCategory}) → ${r.service} (${r.category}) ×${r.times}`,
              )
              .join(', ')}`,
          );
        if (slim.lookups.length)
          log(
            `slim: the app looked up ${slim.lookups.map((l) => `${l.service} (${l.category}${l.benign ? ', benign' : slim!.categories !== 'stock' && slim!.categories && !slim!.categories.includes(l.category) ? ', OFF' : ''}) ×${l.times}`).join(', ')}${slim.tainted ? ' — tainted: a category the phone has off' : ''}`,
          );
      } catch (e) {
        log(`slim: guard failed: ${(e as Error).message.slice(0, 120)}`);
      }
    }
    try {
      await s?.close();
    } catch {
      /* ignore */
    }
  }

  // Verdict from the verifier's checks; a mismatch always wins.
  const obligations = plan?.obligations ?? [];
  const requirements: RequirementRecord[] = obligations.map((o) => {
    const c = checks.get(o.id);
    const ev = captures
      .filter((cp) => cp.requirementIds.includes(o.id))
      .map((cp) => ({
        step: cp.observation,
        label: `${cp.id}: ${cp.subject} ${cp.property} = ${cp.value}`,
        path: cp.screenshot,
      }));
    const crashed = appErrors.find(isAppFailure);
    return {
      id: o.id,
      requirement: o.requirement,
      status: c?.status === 'verified' ? 'verified' : c?.status === 'mismatch' ? 'failed' : 'open',
      reason:
        c?.reason ??
        (crashed
          ? `not verified: the app ${crashed.kind === 'hang' ? 'stopped responding' : 'crashed'}${crashed.step ? ` after ${crashed.step}` : ''}`
          : 'not verified'),
      evidence: ev,
      observed: c?.sources.join(', '),
    };
  });
  if (requirements.some((r) => r.status === 'failed')) category = 'assertion_failure';
  else if (category === 'passed' && requirements.some((r) => r.status === 'open')) {
    category = 'evidence_failure';
    error =
      error ??
      `not verified: ${requirements
        .filter((r) => r.status === 'open')
        .map((r) => `${r.id} (${checks.get(r.id)?.status ?? 'unchecked'})`)
        .join(', ')}`;
  }
  const usage = model.usage();
  const finishedAt = new Date();
  // The verdict is known here (the device is already closed): written at once so a runner can report it while the
  // recording is still being rendered (here, or in a container: renderLater).
  writeSafe(path.join(out, 'verdict.json'), {
    status: verdictFor(category),
    category,
    error,
    requirements: requirements.map((r) => ({ id: r.id, status: r.status })),
    at: finishedAt.toISOString(),
    durationMs: finishedAt.getTime() - startedAt.getTime(),
  });
  const recorded = !!(
    req.video &&
    dev &&
    videoStartedAt &&
    existsSync(path.join(out, 'video/run.mp4')) &&
    statSync(path.join(out, 'video/run.mp4')).size >= 1000
  );
  const video: RunResult['video'] =
    req.video && existsSync(path.join(out, 'video/run.mp4'))
      ? await rawVideo(out, videoZero || videoStartedAt || undefined)
      : null;
  if (recorded)
    writeSafe(
      path.join(out, 'render.json'),
      renderInputOf(out, videoZero, actDoneAt, fingerTrails),
    );
  const result: RunResult = {
    schemaVersion: 1,
    engine: 'v11-mobile',
    runId,
    startedAt: startedAt.toISOString(),
    finishedAt: finishedAt.toISOString(),
    durationMs: finishedAt.getTime() - startedAt.getTime(),
    verdict: verdictFor(category),
    status: verdictFor(category),
    category,
    error,
    request: req,
    device: dev
      ? {
          platform: dev.platform,
          id: dev.deviceId,
          name: dev.name,
          adapter: dev.adapter,
          viewport: startViewport ?? dev.viewport,
        }
      : {
          platform: req.platform,
          id: req.device.id ?? '',
          name: 'unavailable',
          adapter: req.adapter ?? '',
          viewport: { w: 0, h: 0, scale: 1 },
        },
    tools,
    steps,
    requirements,
    screens,
    actions,
    observations,
    video,
    logs: 'device.log',
    ...(recorded ? { render: { status: 'pending' as const } } : {}),
    modelCalls: Number(usage.calls ?? 0),
    usage: {
      ...usage,
      calls: Number(usage.calls ?? 0),
      costUsd: Number(usage.knownCostUsd ?? usage.costUsd ?? 0),
      basis: String(usage.basis ?? 'provider-token-accounting-not-invoice'),
    },
    plan,
    checks: [...checks.values()],
    ...(appErrors.length ? { appErrors } : {}),
    journal:
      actors.length > 1
        ? actors.flatMap((a) =>
            (a.journal === journal && a === actors[active] ? journal : a.journal).map(
              (l) => `[${a.name}] ${l}`,
            ),
          )
        : journal,
    egress,
    incidents,
    ...(extraDevices.length ? { extraDevices } : {}),
    ...(slim ? { slim } : {}),
    ...(actors.length > 1
      ? {
          actors: actors.map((a) => ({
            name: a.name,
            role: a.role,
            kind: a.kind,
            isolation: a.isolation,
            obligations: a.obligations,
            turns: (a === actors[active] ? turns : (a.turns as unknown[])).length,
            steps: steps.filter((st) => st.actor === a.name).length,
          })),
          actorSwitches,
        }
      : {}),
    ...(promptStats.length
      ? {
          prompting: {
            set: promptSet(),
            turns: promptStats.length,
            avgPromptChars: Math.round(
              promptStats.reduce((x, y) => x + y.promptChars, 0) / promptStats.length,
            ),
            avgInputChars: Math.round(
              promptStats.reduce((x, y) => x + y.inputChars, 0) / promptStats.length,
            ),
            byActor: Object.fromEntries(
              actors.map((a) => {
                const t = promptStats.filter(
                  (x) => x.actor === (actors.length > 1 ? a.name : null),
                );
                return [
                  a.name,
                  {
                    turns: t.length,
                    avgPromptChars: t.length
                      ? Math.round(t.reduce((x, y) => x + y.promptChars, 0) / t.length)
                      : 0,
                    avgInputChars: t.length
                      ? Math.round(t.reduce((x, y) => x + y.inputChars, 0) / t.length)
                      : 0,
                  },
                ];
              }),
            ),
          },
        }
      : {}),
    planning:
      planningSource ??
      (replay
        ? { source: 'warm-lock', rejected: null }
        : plan
          ? { source: 'planned', rejected: null }
          : null),
    screenTemplates: screenIndex.summary(),
    ...(summarizeWarm() ? { warm: summarizeWarm() } : {}),
    build,
    limitations: [
      ...(modeNote ? [modeNote] : []),
      lockInfo
        ? `Warm run from lock ${lockInfo.lockId}: steps that did not resolve fell back to the controller.`
        : 'Cold run: planned and driven by the controller (no warm lock).',
    ],
  };
  writeSafe(path.join(out, 'result.json'), result);
  if (actors.length > 1)
    writeSafe(path.join(out, 'actors.json'), {
      actors: result.actors,
      blackboard,
      switches: actorSwitches,
    });
  writeSafe(path.join(out, 'captures.json'), captures);
  writeSafe(path.join(out, 'timings.json'), s?.timings ?? [], false);
  // Adapter-level log of every device command and reply (Maestro flows), for diagnosing "not applied" steps.
  const flows = (s as unknown as { flowLog?: unknown[] } | null)?.flowLog;
  if (flows) writeSafe(path.join(out, 'flows.json'), flows);
  const report = buildMobileReport(result, { out, captures });
  writeSafe(path.join(out, 'report.json'), report);
  try {
    writeSafe(path.join(out, 'report.html'), await renderHtml(report));
  } catch (e) {
    log(`report.html not rendered: ${(e as Error).message}`);
  }
  log(
    `verdict ${result.verdict} (${category}) in ${result.durationMs} ms; ${result.modelCalls} calls $${result.usage.costUsd.toFixed(4)}, ${actions} actions, ${observations} observations`,
  );
  // Rendering (touch moments, overlay, review video, captions, report with them): here, unless the runner hands it to a
  // container (renderLater: result.json says render pending, and the report links the plain recording until then).
  if (recorded && !opts.renderLater) return renderRun(out, { log });
  if (recorded) log('render: left for later (render --run <dir>)');
  return result;
}

class Infra extends Error {}
