/** command line (fork of src/v11-cli.ts, 2026-10-18; V11 retired 2026-10-26): the same four commands over the V12 engine (dev via tsx, production via dist/v12).
 *   run     <request.json> <out-dir> [--headed]                       one cold QA run
 *   warm    <request.json> <warm-lock.json> <strict|adaptive|guided> <out-dir>   replay a compiled warm lock
 *   prepare <cold-run-dir> <preparation-dir>                          compile a warm lock from a passed cold run
 *   auto    <request.json> <site-dir> [--recompile]                   site policy: warm | guided | cold-only
 * Each command prints a JSON summary and returns exit code 0 only for a passed QA (prepare: lock compiled).
 * Accounting: development uses the shared budget ledger; QA_ENV=production keeps a per-run usage ledger only.
 * Stop: the first SIGTERM/SIGINT ends the run at its next step (result and report are still written); a second one exits. */
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { runV12 } from '../run.js';
import { recommendMode } from '../warm/core.js';
import { compileWarmLockV12 as compileWarmLock } from '../warm/lock.js'; // actors in the lock
import { runModel, budgetPreflight } from '../model/run-model.js';
import { chooseModel, modelFor } from '../model/select.js';
import { loadConfig } from '../project/config.js';
import { openAIRedact } from '../common/redact.js';
import { PROJECT_COMMANDS, PROJECT_USAGE, cmdRun, isRequestRun } from '../project/cli.js';
import { ConfigError } from '../project/config.js';
import {
  newPolicy,
  firstStage,
  afterStage,
  withCompiledMode,
  type SitePolicy,
  type RunMode,
} from './auto-policy.js';

export const V12_USAGE = `usage: testsy <command> ...
  test    <url> <what to test, in plain words> [--out <dir>] [--model <provider/model>] [--headed] [--no-video]   one engine run, no test file
  run     <request.json> <out-dir> [--headed]
  warm    <request.json> <warm-lock.json> <strict|adaptive|guided> <out-dir>
  prepare <cold-run-dir> <preparation-dir>
  auto    <request.json> <site-dir> [--recompile]`;
const readJson = async (p: string) => JSON.parse(await readFile(resolve(p), 'utf8'));
/** One process-wide stop signal: first SIGTERM/SIGINT requests a graceful stop, a second one exits at once. */
let stopController: AbortController | undefined;
export function v12StopSignal() {
  if (!stopController) {
    const c = new AbortController();
    stopController = c;
    const onSignal = (sig: NodeJS.Signals) => {
      if (c.signal.aborted) {
        console.error('second ' + sig + ': exiting');
        process.exit(130);
      }
      console.error(sig + ': stopping the run at its next step');
      c.abort(Error('Stopped by request'));
    };
    // Container agent ≥ 3: stops come only from the agent (QA_STOP_SIGNAL, e.g. SIGUSR2). A SIGTERM the platform sends to
    // every process on a rollout is ignored here — the agent decides (grace period, then stop and requeue).
    const stopSig = process.env.QA_STOP_SIGNAL as NodeJS.Signals | undefined;
    if (stopSig && /^SIG[A-Z0-9]+$/.test(stopSig)) process.on(stopSig, onSignal);
    if (process.env.QA_IGNORE_SIGTERM === '1') {
      for (const s of ['SIGTERM', 'SIGINT'] as const)
        process.on(s, () =>
          console.error(s + ' ignored: the container agent decides when to stop'),
        );
    } else {
      process.on('SIGTERM', onSignal);
      process.on('SIGINT', onSignal);
    }
  }
  return stopController.signal;
}
const summary = (run: any) => ({
  out: run.out,
  status: run.result.status,
  category: run.result.category,
  error: run.result.error,
  calls: run.result.calls,
  actions: run.result.actions,
  seconds: run.result.executionMs / 1000,
  usage: run.result.usage,
  observationSummary: run.result.observationSummary,
  ...(run.result.warm ? { warm: run.result.warm } : {}),
});

export async function cliRun(args: string[]) {
  const [input, out, ...flags] = args;
  if (!input || !out) throw Error(V12_USAGE);
  console.log('Budget:', JSON.stringify(budgetPreflight()));
  const run = await runV12(await readJson(input), {
    out,
    headless: !flags.includes('--headed'),
    signal: v12StopSignal(),
    ...(await cliModel()),
  });
  console.log(JSON.stringify(summary(run), null, 2));
  return run.result.status === 'passed' ? 0 : 1;
}
export async function cliWarm(args: string[]) {
  const [input, lockPath, policy, out] = args;
  if (!input || !lockPath || !policy || !out) throw Error(V12_USAGE);
  if (!['strict', 'adaptive', 'guided'].includes(policy))
    throw Error('policy must be strict, adaptive or guided');
  console.log('Budget:', JSON.stringify(budgetPreflight()));
  const run = await runV12(await readJson(input), {
    out,
    warm: await readJson(lockPath),
    policy: policy as any,
    signal: v12StopSignal(),
    ...(await cliModel()),
  });
  console.log(JSON.stringify(summary(run), null, 2));
  return run.result.status === 'passed' ? 0 : 1;
}
export async function cliPrepare(args: string[]) {
  const [coldOut, out] = args;
  if (!coldOut || !out) throw Error(V12_USAGE);
  console.log('Budget:', JSON.stringify(budgetPreflight()));
  const dir = resolve(out);
  await mkdir(dir, { recursive: false });
  const controller = new AbortController(),
    timer = setTimeout(() => controller.abort(Error('Preparation deadline')), 180000);
  v12StopSignal().addEventListener('abort', () => controller.abort(Error('Stopped by request')), {
    once: true,
  });
  const session = runModel(dir, 'v12-warm-prepare-' + randomUUID(), 0.25, 5, controller.signal);
  const started = Date.now();
  try {
    // The compile asks the model to classify every cold step; an answer that skips a step is retried once.
    const lock = await compileWarmLock(resolve(coldOut), session.ask).catch(async (e) => {
      if (!/Compile classification|missing step/i.test(String(e))) throw e;
      console.log('warm-lock compile retry after:', String(e).slice(0, 200));
      return compileWarmLock(resolve(coldOut), session.ask);
    });
    await writeFile(join(dir, 'warm-lock.json'), openAIRedact(JSON.stringify(lock, null, 2)), {
      mode: 0o600,
    });
    const usage = session.usage();
    await writeFile(
      join(dir, 'preparation.json'),
      JSON.stringify(
        {
          lockId: lock.id,
          coldOut: resolve(coldOut),
          steps: lock.steps.length,
          classifications: lock.compile.classifications,
          seconds: (Date.now() - started) / 1000,
          usage,
        },
        null,
        2,
      ),
    );
    console.log(
      JSON.stringify(
        {
          lock: join(dir, 'warm-lock.json'),
          steps: lock.steps.length,
          seconds: (Date.now() - started) / 1000,
          usage,
        },
        null,
        2,
      ),
    );
    return 0;
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}
/** One QA in the site's compile-time mode (warm | guided | cold-only); a replay failure completes the QA cold. */
export async function cliAuto(args: string[]) {
  const [input, siteDir, ...flags] = args;
  if (!input || !siteDir) throw Error(V12_USAGE);
  console.log('Budget:', JSON.stringify(budgetPreflight()));
  const dir = resolve(siteDir);
  await mkdir(join(dir, 'runs'), { recursive: true });
  const policyPath = join(dir, 'policy.json');
  let policy: SitePolicy = existsSync(policyPath)
    ? JSON.parse(await readFile(policyPath, 'utf8'))
    : newPolicy();
  if ((policy as any).version !== 2)
    policy = { ...newPolicy(), history: (policy as any).history ?? [] }; // older policy: keep history, re-decide the mode
  const request = await readJson(input);
  const stamp = () => new Date().toISOString().replace(/[:.]/g, '-');
  const compileFrom = async (coldOut: string) => {
    const prep = join(dir, 'lock-' + stamp());
    await mkdir(prep);
    const controller = new AbortController(),
      timer = setTimeout(() => controller.abort(Error('Preparation deadline')), 180000);
    try {
      const session = runModel(
        prep,
        'v12-auto-prepare-' + randomUUID(),
        0.25,
        5,
        controller.signal,
      );
      const compiled = await compileWarmLock(coldOut, session.ask);
      await writeFile(
        join(prep, 'warm-lock.json'),
        openAIRedact(JSON.stringify(compiled, null, 2)),
        { mode: 0o600 },
      );
      const rec = recommendMode(compiled);
      policy = withCompiledMode(policy, join(prep, 'warm-lock.json'), rec);
      await writeFile(join(prep, 'mode.json'), JSON.stringify(rec, null, 2));
      console.log(
        'warm lock compiled:',
        policy.lock,
        'mode',
        rec.mode,
        '-',
        rec.reason,
        'usage',
        session.usage(),
      );
    } catch (e) {
      console.log('warm lock not compiled; site stays cold:', String(e).slice(0, 300));
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  };
  if (flags.includes('--recompile')) {
    // Re-decide the mode from the latest passed cold run (e.g. after an engine upgrade); no QA run.
    const cold = [...policy.history]
      .reverse()
      .find((h) => h.stage === 'cold' && h.status === 'passed');
    if (!cold) throw Error('No passed cold run in this site history to compile from');
    policy = { ...policy, lock: undefined, mode: 'unset' };
    await compileFrom(cold.out);
    await writeFile(policyPath, JSON.stringify(policy, null, 2));
    console.log(
      JSON.stringify(
        { mode: policy.mode, reason: policy.reason, stats: policy.stats, lock: policy.lock },
        null,
        2,
      ),
    );
    return 0;
  }
  let stage: RunMode | null = firstStage(policy);
  const chain: any[] = [];
  let final: any,
    retriedBlocked = false;
  while (stage) {
    const out = join(dir, 'runs', stamp() + '-' + stage);
    const lock =
      stage === 'cold' ? undefined : JSON.parse(await readFile(resolve(policy.lock!), 'utf8'));
    console.log(`== ${stage} → ${out}`);
    const run = await runV12(request, {
      out,
      ...(lock ? { warm: lock, policy: stage === 'guided' ? 'guided' : 'adaptive' } : {}),
      ...(await cliModel()),
    });
    const r = run.result;
    const entry = {
      at: new Date().toISOString(),
      stage,
      out,
      status: r.status,
      category: r.category,
      error: r.error ?? null,
      calls: r.calls,
      seconds: r.executionMs / 1000,
      costUsd: r.usage?.knownCostUsd,
    };
    policy = { ...policy, history: [...policy.history, entry] };
    chain.push(entry);
    final = entry;
    const step = afterStage(stage, r, policy);
    policy = step.policy;
    // One retry in a fresh browser after a site-side block (sign-in walls and bot checks vary between visits).
    if (r.category === 'blocked_by_site' && !retriedBlocked && step.next === null) {
      retriedBlocked = true;
      await new Promise((z) => setTimeout(z, 20000));
      step.next = 'cold';
    }
    if (step.compileLock) await compileFrom(out);
    await writeFile(policyPath, JSON.stringify(policy, null, 2));
    stage = step.next;
  }
  console.log(
    JSON.stringify({ final, chain, mode: policy.mode, reason: policy.reason ?? null }, null, 2),
  );
  return final?.status === 'passed' ? 0 : 1;
}
/** The quick way in: a URL and what to test, in plain words; everything else takes the request's defaults. */
/** The arguments of `test`: a URL, the words of the test, and the flags, in any order. Null when the URL or the words are missing. */
/** The model for request runs: --model or TESTSY_MODEL, then the `model` of a testsy.config.ts in the current folder. */
async function cliModel() {
  const config = await loadConfig(process.cwd()).catch(() => null);
  return modelFor(chooseModel({ config: config?.model, baseURL: config?.modelBaseURL }));
}

export function parseTestArgs(
  args: string[],
  now = new Date(),
): {
  url: string;
  scenario: string;
  out: string;
  headed: boolean;
  video: boolean;
  model?: string;
} | null {
  const outAt = args.indexOf('--out'),
    modelAt = args.indexOf('--model');
  if (outAt >= 0 && !args[outAt + 1]) return null;
  if (modelAt >= 0 && !args[modelAt + 1]) return null;
  const skip = new Set([
    ...(outAt >= 0 ? [outAt, outAt + 1] : []),
    ...(modelAt >= 0 ? [modelAt, modelAt + 1] : []),
  ]);
  const words = args.filter((a, i) => !skip.has(i) && a !== '--headed' && a !== '--no-video');
  const [url, ...scenario] = words;
  if (!url || !scenario.length) return null;
  return {
    ...(modelAt >= 0 ? { model: args[modelAt + 1] } : {}),
    url,
    scenario: scenario.join(' '),
    out:
      outAt >= 0 ? args[outAt + 1] : join('testsy-runs', now.toISOString().replace(/[:.]/g, '-')),
    headed: args.includes('--headed'),
    video: !args.includes('--no-video'),
  };
}
export async function cliTest(args: string[]) {
  const parsed = parseTestArgs(args);
  if (!parsed) throw Error(V12_USAGE);
  const { url, scenario, out } = parsed;
  if (parsed.model) process.env.TESTSY_MODEL = parsed.model;
  await mkdir(resolve(out, '..'), { recursive: true });
  console.log('Budget:', JSON.stringify(budgetPreflight()));
  const run = await runV12(
    {
      url,
      scenario,
      ...(parsed.video ? {} : { recordVideo: false }),
    },
    { out, headless: !parsed.headed, signal: v12StopSignal(), ...(await cliModel()) },
  );
  console.log(JSON.stringify(summary(run), null, 2));
  return run.result.status === 'passed' ? 0 : 1;
}

const COMMANDS: Record<string, (args: string[]) => Promise<number>> = {
  test: cliTest,
  run: cliRun,
  warm: cliWarm,
  prepare: cliPrepare,
  auto: cliAuto,
};
export async function runCli(argv: string[]): Promise<number> {
  const [cmd, ...args] = argv;
  if (!cmd || cmd === '--help' || cmd === 'help') {
    const [head, ...engine] = V12_USAGE.split('\n');
    console.error(
      head +
        '\n' +
        PROJECT_USAGE +
        '\n\nEngine commands (one run, no project):\n' +
        engine.join('\n'),
    );
    return cmd ? 0 : 2;
  }
  try {
    if (cmd === 'run' && !isRequestRun(args)) return await cmdRun(args, v12StopSignal());
    const project = PROJECT_COMMANDS[cmd];
    if (project) return await project(args, v12StopSignal());
  } catch (e) {
    if (e instanceof ConfigError) {
      console.error(e.message);
      return 2;
    }
    console.error(String((e as any)?.stack ?? e));
    return 4;
  }
  const fn = COMMANDS[cmd];
  if (!fn) {
    console.error(`Unknown command "${cmd}"\n` + PROJECT_USAGE);
    return 2;
  }
  return fn(args);
}
