/**
 * A test written in plain words, `test(title, 'what to test')`, run by the engine itself: the first run is cold (plan,
 * act, verify each check with proof); when it passes, its steps are compiled into a warm lock in the cache, and later
 * runs replay the lock, asking the model only where the page differs. If a replay cannot finish, the same test is
 * completed cold and recorded again; a site whose replays keep failing stays cold. This is how hosted Testsy runs warm.
 * In CI (read-only) the lock replays and nothing is recorded; `--strict-cache` fails instead of running cold.
 */
import { existsSync } from 'node:fs';
import { copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Ask } from '../model/ask.js';
import { runV12 } from '../run.js';
import { compileWarmLockV12 } from '../warm/lock.js';
import { recommendMode } from '../warm/core.js';
import { runModel } from '../model/run-model.js';
import { chooseModel, modelFor } from '../model/select.js';
import { openAIRedact } from '../common/redact.js';
import {
  afterStage,
  firstStage,
  newPolicy,
  withCompiledMode,
  type RunMode,
  type SitePolicy,
} from '../cli/auto-policy.js';
import type { StepLog } from './agent.js';
import type { CacheMode } from './cache.js';
import type { ResolvedConfig } from './config.js';
import type { TestCase } from './registry.js';
import type { ExitClass, Status, TestResult } from './runner.js';

export interface PlainDeps {
  engine?: typeof runV12;
  /** Compiles a passed cold run's directory into a warm lock. */
  compile?: (runDir: string, signal: AbortSignal) => Promise<any>;
  ask?: Ask;
}
const defaultCompile = async (runDir: string, signal: AbortSignal) => {
  const session = runModel(
    join(runDir, 'compile'),
    'testsy-compile-' + randomUUID(),
    0.25,
    5,
    signal,
  );
  return compileWarmLockV12(runDir, session.ask);
};

/**
 * A lock that can be committed: the saved looks that visual self-heal compares against are copied next to it, and no
 * path points into this machine's results folder.
 */
export async function portableLock(lock: any, dir: string): Promise<any> {
  const out = JSON.parse(JSON.stringify(lock));
  out.coldOut = '(recorded)';
  for (const s of out.steps ?? []) {
    if (!s.visual?.path) continue;
    const name = `visual/${s.id}.png`;
    await mkdir(join(dir, 'visual'), { recursive: true });
    try {
      await copyFile(s.visual.path, join(dir, name));
      s.visual.path = name;
    } catch {
      delete s.visual;
    }
  }
  return out;
}
/** A committed lock, its saved looks resolved against the cache folder it was read from. */
export function placedLock(lock: any, dir: string): any {
  for (const s of lock.steps ?? [])
    if (s.visual?.path && !isAbsolute(s.visual.path)) s.visual.path = join(dir, s.visual.path);
  return lock;
}

const CODE: Record<string, { code: string; exit: ExitClass }> = {
  assertion_failure: { code: 'CHECK_FAILED', exit: 1 },
  evidence_failure: { code: 'NOT_PROVEN', exit: 1 },
  blocked_by_site: { code: 'BLOCKED_BY_SITE', exit: 1 },
  tester_limitation: { code: 'TESTER_LIMITATION', exit: 1 },
  stalled: { code: 'STALLED', exit: 1 },
  engine_failure: { code: 'ENGINE_FAILURE', exit: 3 },
};

export async function runPlain(
  t: TestCase,
  c: ResolvedConfig,
  o: {
    headed?: boolean;
    cache?: CacheMode;
    strictCache?: boolean;
    signal?: AbortSignal;
  } & PlainDeps,
  attempt: number,
): Promise<TestResult> {
  const engine = o.engine ?? runV12;
  const compile = o.compile ?? defaultCompile;
  const mode = o.cache ?? c.cache;
  const strict = !!o.strictCache;
  const out = join(c.outputDir, t.id) + (attempt > 1 ? `-retry${attempt - 1}` : '');
  await rm(out, { recursive: true, force: true });
  await mkdir(out, { recursive: true });
  const t0 = Date.now();
  const dir = join(c.cacheDir, t.id);
  const lockPath = join(dir, 'warm-lock.json'),
    policyPath = join(dir, 'policy.json');
  let policy: SitePolicy = newPolicy();
  if (mode !== 'off' && existsSync(policyPath) && existsSync(lockPath))
    policy = { ...JSON.parse(await readFile(policyPath, 'utf8')), lock: lockPath, history: [] };
  const before = JSON.stringify(policy);
  const base = c.baseURL;
  const url = t.options.url
    ? base && t.options.url.startsWith('/')
      ? new URL(t.options.url, base).toString()
      : t.options.url
    : base;
  const steps: StepLog[] = [];
  const written: string[] = [];
  let calls = 0,
    cost = 0;
  const done = (
    status: Status,
    code: string | undefined,
    exit: ExitClass,
    error?: string,
  ): TestResult => ({
    id: t.id,
    title: t.title,
    file: t.file,
    status,
    ...(code ? { code } : {}),
    ...(error ? { error } : {}),
    exit,
    attempts: attempt,
    ms: Date.now() - t0,
    steps,
    usage: { calls, costUsd: o.ask ? 0 : cost },
    out,
    cacheWritten: written,
  });
  if (!url)
    return done(
      'failed',
      'NO_URL',
      2,
      'A plain-words test needs `url` in its options or `baseURL` in the config',
    );
  const request = {
    url,
    scenario: t.scenario!,
    ...((t.options.device ?? c.device) ? { device: t.options.device ?? c.device } : {}),
    ...((t.options.credentials ?? c.credentials)
      ? { credentials: t.options.credentials ?? c.credentials }
      : {}),
    ...((t.options.uploads ?? c.uploads) ? { uploads: t.options.uploads ?? c.uploads } : {}),
    ...((t.options.vision ?? c.vision) ? { vision: t.options.vision ?? c.vision } : {}),
    maxCostUsd: t.options.maxCostUsd ?? c.maxCostUsd ?? 1,
    recordVideo: c.video !== 'off',
  };
  let stage: RunMode | null = mode === 'off' ? 'cold' : firstStage(policy);
  if (strict && stage === 'cold')
    return done(
      'failed',
      'REPLAY_STALE',
      1,
      `No warm recording for "${t.title}"; run it once without --strict-cache and commit the cache`,
    );
  let last: any = null,
    n = 0;
  while (stage) {
    const runDir = join(out, `${++n}-${stage}`);
    const lock =
      stage === 'cold' ? undefined : placedLock(JSON.parse(await readFile(lockPath, 'utf8')), dir);
    const run = await engine(request as any, {
      out: runDir,
      headless: !o.headed && c.headless,
      ...(lock ? { warm: lock, policy: stage === 'guided' ? 'guided' : 'adaptive' } : {}),
      ...(o.signal ? { signal: o.signal } : {}),
      ...(o.ask
        ? { ask: o.ask, usage: () => ({ calls: 0 }) }
        : (modelFor(chooseModel({ config: c.model, baseURL: c.modelBaseURL }), process.env, {
            capUsd: t.options.maxCostUsd ?? c.maxCostUsd ?? 1,
            ...(o.signal ? { signal: o.signal } : {}),
          }) ?? {})),
    });
    const r: any = run.result;
    last = { r, runDir, stage };
    calls += r.calls ?? 0;
    cost += r.usage?.knownCostUsd ?? 0;
    const step = afterStage(stage, r, policy);
    policy = step.policy;
    steps.push({
      kind: 'act',
      text:
        stage === 'cold'
          ? 'the engine ran the test from its words'
          : `the engine replayed the warm recording (${stage})`,
      how: stage === 'cold' ? (n > 1 ? 'healed' : 'agent') : 'replay',
      status: r.status === 'passed' ? 'passed' : 'failed',
      reason: `${r.status} (${r.category})${r.warm?.health ? `; replay health ${JSON.stringify(r.warm.health).slice(0, 160)}` : ''}; report: ${join(runDir, 'report.html')}`,
      ms: r.executionMs ?? 0,
    });
    if (step.compileLock && mode === 'read-write' && r.status === 'passed') {
      try {
        const compiled = await compile(runDir, o.signal ?? new AbortController().signal);
        await mkdir(dir, { recursive: true });
        await writeFile(
          lockPath,
          openAIRedact(JSON.stringify(await portableLock(compiled, dir), null, 2)) + '\n',
        );
        policy = withCompiledMode(policy, lockPath, recommendMode(compiled));
        written.push(lockPath);
      } catch (e) {
        steps.push({
          kind: 'step',
          text: 'compile the warm recording',
          status: 'failed',
          reason: String(e).slice(0, 300),
          ms: 0,
        });
      }
    }
    if (strict && stage !== 'cold' && step.next === 'cold') {
      stage = null;
      if (r.status !== 'passed')
        return finish(
          done(
            'failed',
            'REPLAY_STALE',
            1,
            `The warm recording no longer replays (${r.category}: ${String(r.error ?? '').slice(0, 200)}); run without --strict-cache to record again`,
          ),
        );
      break;
    }
    stage = step.next;
  }
  async function finish(res: TestResult) {
    if (mode === 'read-write' && JSON.stringify(policy) !== before) {
      // Keep the decision, not the history: the cache file changes only when the decision does.
      const { history: _h, lock: _l, ...kept } = policy;
      const text = JSON.stringify({ ...kept, lock: 'warm-lock.json', history: [] }, null, 2) + '\n';
      const old = await readFile(policyPath, 'utf8').catch(() => null);
      if (old !== text) {
        await mkdir(dir, { recursive: true });
        await writeFile(policyPath, text);
        written.push(policyPath);
      }
      if (!policy.lock && existsSync(lockPath) && !written.includes(lockPath))
        await rm(lockPath, { force: true });
    }
    await writeFile(join(out, 'result.json'), JSON.stringify(res, null, 2));
    return res;
  }
  const r = last!.r;
  for (const k of r.audit?.checks ?? []) {
    const ob = r.contract?.obligations?.find((x: any) => x.id === k.id);
    steps.push({
      kind: ob?.kind === 'observation' ? 'assert' : 'step',
      text: ob?.requirement ?? k.id,
      status: k.status === 'verified' ? 'passed' : 'failed',
      reason: String(k.reason ?? ''),
      ms: 0,
    });
  }
  if (r.status === 'passed') return finish(done('passed', undefined, 0));
  const m = CODE[r.category] ?? {
    code: String(r.category ?? 'FAILED').toUpperCase(),
    exit: 1 as ExitClass,
  };
  const failed = (r.audit?.checks ?? []).find((k: any) => k.status !== 'verified');
  return finish(
    done(
      'failed',
      m.code,
      m.exit,
      failed ? `${failed.id}: ${failed.reason}` : String(r.error ?? r.category),
    ),
  );
}
