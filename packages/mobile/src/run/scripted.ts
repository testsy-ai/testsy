// Scripted run (Phase 1): executes the request's script against a Surface, evaluates the requirements at the
// `check` steps, and writes the evidence bundle: screenshots before/after every action, the tree at every step,
// action receipts, video, device log, result.json and the qa-report/1 report. Zero model calls.
//
// Verdict rules (same spirit as the web engine): a requirement check that fails is FAIL and stays FAIL; a missing
// control, a dead driver, a limit or missing evidence is INCONCLUSIVE, never a pass; an exception in our code is ERROR.
import { mkdirSync, writeFileSync } from 'node:fs';
import { appendSafe, writeSafe } from '../util/redact.js';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Action, Observation, Surface, UiNode } from '../surface.js';
import type { Find, MobileRequest, Requirement, ScriptStep } from './request.js';
import {
  verdictFor,
  type RequirementRecord,
  type RunCategory,
  type RunResult,
  type Shot,
  type StepRecord,
} from './result.js';
import {
  applyStartOrientation,
  createSurface,
  ensureDevice,
  resetApp,
  toolVersions,
  type ReadyDevice,
} from '../device/manager.js';
import { buildMobileReport, renderHtml } from '../report/qa-report.js';
import { run } from '../util/exec.js';
import { isAppFailure, type AppError } from '../device/app-errors.js';

const flat = (n: UiNode): UiNode[] => [n, ...(n.children ?? []).flatMap(flat)];
const exact = (n: UiNode, f: Find) =>
  (!f.id || n.id === f.id) &&
  (!f.name || n.name === f.name) &&
  (!f.role || n.role === f.role) &&
  (!f.any || [n.id, n.name, n.value].some((v) => v === f.any));
const loose = (n: UiNode, f: Find) =>
  (!f.id || n.id === f.id) &&
  (!f.name || n.name === f.name) &&
  (!f.role || n.role === f.role) &&
  (!f.any || [n.id, n.name, n.value].some((v) => v !== undefined && v.includes(f.any!)));
export const findNode = (tree: UiNode, f: Find): UiNode | null => {
  const ns = flat(tree);
  return ns.find((n) => exact(n, f)) ?? ns.find((n) => loose(n, f)) ?? null;
};
const describe = (n: UiNode) =>
  `${n.role}${n.name ? ` "${n.name}"` : ''}${n.id ? ` #${n.id}` : ''}${n.value !== undefined ? ` = "${n.value}"` : ''}`;

/** Evaluate one requirement against an observation. Pure, so it is unit-tested with recorded trees. */
export function evaluate(
  req: Requirement,
  obs: Observation,
): { status: 'verified' | 'failed'; reason: string; observed: string } {
  const node = findNode(obs.tree, req.check.find);
  if (req.check.absent)
    return node
      ? {
          status: 'failed',
          reason: `expected no ${JSON.stringify(req.check.find)}, found ${describe(node)}`,
          observed: describe(node),
        }
      : {
          status: 'verified',
          reason: `no ${JSON.stringify(req.check.find)} on screen`,
          observed: '(absent)',
        };
  if (!node)
    return {
      status: 'failed',
      reason: `expected ${JSON.stringify(req.check.find)} on screen; not found`,
      observed: '(not found)',
    };
  const texts = [node.name, node.value].filter((v): v is string => v !== undefined);
  if (req.check.textEquals !== undefined && !texts.includes(req.check.textEquals))
    return {
      status: 'failed',
      reason: `expected "${req.check.textEquals}", observed ${describe(node)}`,
      observed: texts.join(' / '),
    };
  if (
    req.check.textIncludes !== undefined &&
    !texts.some((t) => t.includes(req.check.textIncludes!))
  )
    return {
      status: 'failed',
      reason: `expected text containing "${req.check.textIncludes}", observed ${describe(node)}`,
      observed: texts.join(' / '),
    };
  return { status: 'verified', reason: `observed ${describe(node)}`, observed: texts.join(' / ') };
}

export type RunOptions = {
  out: string;
  log?: (m: string) => void;
  adapterOverride?: 'axe' | 'maestro' | 'adb';
};

export async function runScripted(req: MobileRequest, opts: RunOptions): Promise<RunResult> {
  if (!req.script || !req.requirements)
    throw new Error('scripted run needs script and requirements');
  const script = req.script,
    reqs = req.requirements;
  const out = path.resolve(opts.out);
  for (const d of ['evidence', 'trees', 'video']) mkdirSync(path.join(out, d), { recursive: true });
  const logFile = path.join(out, 'run.log');
  const log = (m: string) => {
    const line = `${new Date().toISOString()} ${m}`;
    appendSafe(logFile, line + '\n');
    opts.log?.(line);
  };
  writeSafe(path.join(out, 'request.json'), req);
  const runId = randomUUID().slice(0, 8);
  const startedAt = new Date();
  const steps: StepRecord[] = [];
  const reqRecords = new Map<string, RequirementRecord>(
    reqs.map((r) => [
      r.id,
      { id: r.id, requirement: r.requirement, status: 'open', reason: 'not checked', evidence: [] },
    ]),
  );
  const screens: RunResult['screens'] = [];
  let category: RunCategory = 'passed';
  let error: string | null = null;
  let actions = 0;
  let observations = 0;
  let dev: ReadyDevice | null = null;
  let s: (Surface & { timings: Array<{ op: string; ms: number }> }) | null = null;
  const deviceLog = path.join(out, 'device.log');
  const limitations = [
    'Scripted foundation run: steps and checks came from the request, not from a planner.',
  ];
  const tools = await toolVersions().catch(() => ({}));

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
  const observe = async (stepId: string): Promise<Observation> => {
    const o = await s!.observe();
    observations++;
    writeSafe(path.join(out, `trees/${stepId}.json`), o);
    screens.push({
      id: `${stepId}`,
      screenKey: o.screenKey,
      nodes: flat(o.tree).length,
      step: stepId,
    });
    return o;
  };
  // App crashes / hangs (device/app-errors.ts): a FAIL at the step whose action came before it; exceptions and exits are kept.
  const appErrors: AppError[] = [];
  const drainLogs = async (
    step: string | null = steps.filter((x) => x.kind !== 'check').at(-1)?.id ?? null,
    expectExit = false,
  ) => {
    try {
      const ev = await s!.evidence({ expectExit });
      if (ev.logs?.length) appendSafe(deviceLog, ev.logs.join('\n') + '\n');
      for (const e of ev.appErrors ?? []) {
        appErrors.push({ ...e, step, at: new Date().toISOString() });
        log(`app ${e.kind}${step ? ` after ${step}` : ''}: ${e.summary}`);
      }
      return ev.process;
    } catch {
      return undefined;
    }
  };
  const appFailure = (current?: StepRecord) => {
    const e = appErrors.find(isAppFailure);
    if (!e) return null;
    const st = [...steps, ...(current ? [current] : [])].find((x) => x.id === e.step);
    return `[app-${e.kind}] The app ${e.kind === 'hang' ? 'stopped responding' : 'crashed'}${e.step ? ` after ${e.step}${st ? ` (${st.label})` : ''}` : ''}: ${e.summary.replace(/^App (crashed|killed for not responding \(watchdog\)): /, '')}`.slice(
      0,
      600,
    );
  };
  const findWithWait = async (
    stepId: string,
    f: Find,
    budgetMs = 6000,
  ): Promise<{ node: UiNode | null; obs: Observation }> => {
    const t = Date.now();
    let obs = await observe(stepId);
    let node = findNode(obs.tree, f);
    while (!node && Date.now() - t < budgetMs) {
      await new Promise((r) => setTimeout(r, 500));
      obs = await observe(stepId);
      node = findNode(obs.tree, f);
    }
    // A target under the on-screen keyboard (a field still focused after typing; a small screen): close the keyboard, as
    // a person would, and look again. Found on a 320 × 640 CI emulator, where the keyboard covered the Sign in button.
    if (!node && s && (obs.keyboardVisible || hasFocusedField(obs.tree))) {
      log(
        `${stepId}: ${JSON.stringify(f)} not on screen while a field has the keyboard; closing the keyboard`,
      );
      const r = await s
        .act({ kind: 'device', op: 'hideKeyboard' })
        .catch(
          (e) => ({ error: (e as Error).message }) as { error?: string | null; fact?: string },
        );
      log(
        `${stepId}: hideKeyboard: ${String(r.error ?? (r as { fact?: string }).fact ?? 'done').slice(0, 160)}`,
      );
      const t2 = Date.now();
      obs = await observe(stepId);
      node = findNode(obs.tree, f);
      while (!node && Date.now() - t2 < 2000) {
        await new Promise((r) => setTimeout(r, 500));
        obs = await observe(stepId);
        node = findNode(obs.tree, f);
      }
    }
    return { node, obs };
  };

  try {
    dev = await ensureDevice({ ...req, adapter: opts.adapterOverride ?? req.adapter }, log);
    log(`device ${dev.name} (${dev.deviceId}) via ${dev.adapter}`);
    if (req.launch.reset) {
      log('app-only reset');
      await resetApp(req, dev, log);
    }
    s = createSurface(req, dev);
    await s.ready();
    // The starting orientation once more now that the adapter is connected: Maestro's driver puts an Android device back
    // in its own orientation when it starts (a1105: set after the reset, the phone still ran in portrait).
    if (req.device.orientation) await applyStartOrientation(req, dev, log);
    if (req.video) await s.startVideo(path.join(out, 'video/run.mp4'));

    for (const [i, step] of script.entries()) {
      if (Date.now() - startedAt.getTime() > req.limits.maxMs) {
        category = 'limit_reached';
        error = `time limit ${req.limits.maxMs} ms reached`;
        break;
      }
      if (actions >= req.limits.maxActions) {
        category = 'limit_reached';
        error = `action limit ${req.limits.maxActions} reached`;
        break;
      }
      const id = `step-${String(i + 1).padStart(2, '0')}`;
      const t = Date.now();
      const rec: StepRecord = {
        id,
        index: i + 1,
        kind: step.do,
        label: labelOf(step),
        status: 'done',
        requirements: step.do === 'check' ? step.requirements : [],
        at: new Date().toISOString(),
        ms: 0,
      };
      try {
        if (step.do === 'check') {
          const obs = await observe(id);
          rec.screen = obs.screenKey;
          const sc = await shot(`${id}-check`);
          rec.after = sc;
          for (const rid of step.requirements) {
            const r = reqs.find((x) => x.id === rid);
            const record = reqRecords.get(rid);
            if (!r || !record) {
              rec.detail = `unknown requirement ${rid}`;
              continue;
            }
            const ev = evaluate(r, obs);
            const evidence = { step: id, label: `${id}: ${ev.observed}`, path: sc?.path };
            if (record.status === 'failed') {
              record.evidence.push(evidence);
              continue;
            } // sticky FAIL
            record.status = ev.status;
            record.reason = ev.reason;
            record.observed = ev.observed;
            record.evidence.push(evidence);
            if (ev.status === 'failed') {
              category = 'assertion_failure';
              rec.status = 'failed';
              rec.detail = `${rid}: ${ev.reason}`;
              log(`FAIL ${rid}: ${ev.reason}`);
            } else log(`verified ${rid}: ${ev.reason}`);
          }
        } else {
          let action: Action;
          let target: UiNode | null = null;
          if ('find' in step && step.find) {
            const f = await findWithWait(id, step.find);
            rec.screen = f.obs.screenKey;
            if (!f.node)
              throw new NotFound(`${step.do} target ${JSON.stringify(step.find)} not on screen`);
            target = f.node;
            rec.target = describe(target);
          } else if (step.do !== 'launch' && step.do !== 'wait') {
            const o = await observe(id);
            rec.screen = o.screenKey;
          }
          rec.before = await shot(`${id}-before`);
          if (target && rec.before && dev) {
            const vw = dev.viewport;
            rec.marker = {
              left: Math.round((10000 * (target.bounds.x + target.bounds.w / 2)) / vw.w) / 100,
              top: Math.round((10000 * (target.bounds.y + target.bounds.h / 2)) / vw.h) / 100,
            };
          }
          action =
            step.do === 'launch'
              ? {
                  kind: 'launch',
                  appId: req.appId,
                  reset: step.reset ?? false,
                  args: req.launch.args,
                  env: req.launch.env,
                  extras: req.launch.extras,
                  activity: req.launch.activity,
                  permissions: req.launch.permissions,
                }
              : step.do === 'terminate'
                ? { kind: 'terminate', appId: req.appId }
                : step.do === 'tap'
                  ? { kind: 'tap', ref: target!.ref, long: step.long }
                  : step.do === 'type'
                    ? { kind: 'type', ref: target!.ref, text: step.text, submit: step.submit }
                    : step.do === 'swipe'
                      ? { kind: 'swipe', direction: step.direction, ref: target?.ref }
                      : step.do === 'back'
                        ? { kind: 'back' }
                        : { kind: 'wait', ms: step.ms };
          rec.action = action;
          const receipt = await s.act(action);
          actions++;
          rec.receipt = {
            applied: receipt.applied,
            error: receipt.error ?? null,
            startedAt: receipt.startedAt,
            endedAt: receipt.endedAt,
          };
          if (!receipt.applied)
            throw new Infra(`${step.do} not applied: ${receipt.error ?? 'unknown'}`);
          await new Promise((r) => setTimeout(r, step.do === 'launch' ? 1500 : 400));
          if (step.do === 'launch' && req.device.orientation)
            await applyStartOrientation(req, dev, log, true); // (an iPhone turns once the app is in front)
          rec.after = await shot(`${id}-after`);
        }
        // Errors seen at a check came from the action before it.
        const proc = await drainLogs(
          step.do === 'check' ? (steps.filter((x) => x.kind !== 'check').at(-1)?.id ?? id) : id,
          step.do === 'terminate',
        );
        if (proc) rec.receipt = { ...(rec.receipt ?? {}), process: proc };
        const crash = appFailure(rec);
        if (crash) {
          category = 'assertion_failure';
          error = crash;
          rec.status = 'failed';
          rec.detail = crash;
          log(`FAIL ${crash}`);
          rec.ms = Date.now() - t;
          steps.push(rec);
          break;
        }
      } catch (e) {
        rec.status = 'failed';
        rec.detail = (e as Error).message;
        rec.after = rec.after ?? (await shot(`${id}-failed`));
        // A target that never appeared may be the app having crashed after the previous step (its report can lag).
        if (e instanceof NotFound || e instanceof Infra) await drainLogs();
        const crash = appFailure();
        if (crash) {
          category = 'assertion_failure';
          error = crash;
          log(`FAIL ${crash}`);
        } else if (e instanceof NotFound || e instanceof Infra) {
          if (category === 'passed') {
            category = 'evidence_failure';
            error = rec.detail;
          }
          log(`INCONCLUSIVE at ${id}: ${rec.detail}`);
        } else {
          category = 'engine_failure';
          error = rec.detail;
          log(`ERROR at ${id}: ${rec.detail}`);
        }
        rec.ms = Date.now() - t;
        steps.push(rec);
        break;
      }
      rec.ms = Date.now() - t;
      steps.push(rec);
      log(`${id} ${rec.label} ${rec.ms} ms`);
    }
  } catch (e) {
    const msg = (e as Error).message;
    log(`ERROR ${msg}`);
    if (/no simulator|emulator did not|install failed|boot/.test(msg)) {
      category = 'app_unavailable';
    } else category = 'engine_failure';
    error = msg;
  } finally {
    try {
      await s?.stopVideo();
    } catch {
      /* ignore */
    }
    try {
      await drainLogs();
    } catch {
      /* ignore */
    }
    {
      const crash = appFailure();
      if (crash && category !== 'assertion_failure') {
        category = 'assertion_failure';
        error = crash;
      }
    }
    try {
      await s?.close();
    } catch {
      /* ignore */
    }
  }

  const requirements = [...reqRecords.values()];
  if (category === 'passed') {
    if (requirements.some((r) => r.status === 'failed')) category = 'assertion_failure';
    else if (requirements.some((r) => r.status === 'open')) {
      category = 'evidence_failure';
      error =
        error ??
        `requirements never checked: ${requirements
          .filter((r) => r.status === 'open')
          .map((r) => r.id)
          .join(', ')}`;
    }
  } else if (requirements.some((r) => r.status === 'failed')) category = 'assertion_failure'; // an observed FAIL outranks a later infra problem
  const finishedAt = new Date();
  let video: RunResult['video'] = null;
  if (req.video) {
    const probe = await run(
      'ffprobe',
      [
        '-v',
        'error',
        '-show_entries',
        'format=duration',
        '-of',
        'csv=p=0',
        path.join(out, 'video/run.mp4'),
      ],
      { timeoutMs: 15_000 },
    );
    video = {
      path: 'video/run.mp4',
      durationSec: probe.code === 0 ? Math.round(Number(probe.stdout.trim())) : 0,
    };
  }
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
          viewport: dev.viewport,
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
    ...(appErrors.length ? { appErrors } : {}),
    modelCalls: 0,
    usage: { calls: 0, costUsd: 0, basis: 'no model calls' },
    limitations,
  };
  writeSafe(path.join(out, 'result.json'), result);
  writeSafe(path.join(out, 'timings.json'), s?.timings ?? [], false);
  const report = buildMobileReport(result, { out });
  writeSafe(path.join(out, 'report.json'), report);
  try {
    writeSafe(path.join(out, 'report.html'), await renderHtml(report));
  } catch (e) {
    log(`report.html not rendered: ${(e as Error).message}`);
  }
  log(
    `verdict ${result.verdict} (${category}) in ${result.durationMs} ms; ${actions} actions, ${observations} observations`,
  );
  return result;
}

class NotFound extends Error {}
class Infra extends Error {}
function labelOf(step: ScriptStep): string {
  switch (step.do) {
    case 'launch':
      return step.reset ? 'launch (fresh)' : 'launch';
    case 'terminate':
      return 'terminate';
    case 'back':
      return 'back';
    case 'wait':
      return `wait ${step.ms} ms`;
    case 'tap':
      return `tap ${JSON.stringify(step.find)}`;
    case 'type':
      return `type "${step.text}" into ${JSON.stringify(step.find)}`;
    case 'swipe':
      return `swipe ${step.direction}`;
    case 'check':
      return `check ${step.requirements.join(', ')}`;
  }
}

/** A text field has focus: the keyboard is up even when the tree does not show its window (uiautomator lists the app's). */
export function hasFocusedField(n: UiNode): boolean {
  return (n.role === 'textfield' && !!n.state.focused) || (n.children ?? []).some(hasFocusedField);
}
