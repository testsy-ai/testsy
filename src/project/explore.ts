/**
 * `testsy explore <url> "<what to test>"`: the full engine runs the test from plain words (plan, act, verify each check
 * with proof, as a hosted Testsy run does). When it passes, its steps are compiled and exported as a test file, which is
 * then run once by the test runner to show the export replays on its own.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import type { Ask } from '../model/ask.js';
import { runV12 } from '../run.js';
import { compileWarmLockV12 as compileWarmLock } from '../warm/lock.js';
import { runModel } from '../model/run-model.js';
import { chooseModel, modelFor } from '../model/select.js';
import { openAIRedact } from '../common/redact.js';
import { exportTest, type ExportFormat } from './codegen.js';

/** The file each export format writes: a Testsy test, a Playwright spec, or an e2e test. */
const EXTENSION: Record<ExportFormat, string> = {
  testsy: '.testsy.ts',
  playwright: '.spec.ts',
  e2e: '.e2e.ts',
};
import type { ResolvedConfig } from './config.js';
import { collectTests } from './load.js';
import { runTests } from './runner.js';

export interface ExploreOptions {
  name?: string;
  /** Where the test file goes (default: <testDir>/<name>.testsy.ts). */
  file?: string;
  format?: ExportFormat;
  headed?: boolean;
  force?: boolean;
  /** false: report only, no test file. */
  export?: boolean;
  /** false: do not run the exported test to check it. */
  verify?: boolean;
  signal?: AbortSignal;
  /** Stand-ins for tests. */
  ask?: Ask;
  compileAsk?: Ask;
  log?: (s: string) => void;
}
export interface ExploreResult {
  status: 'passed' | 'failed';
  category: string;
  runDir: string;
  checks: { id: string; status: string; reason: string }[];
  costUsd: number | null;
  file?: string;
  agentOnly?: string[];
  dropped?: string[];
  error?: string;
  verified?: {
    clean: boolean;
    runs: { status: string; how: string[]; calls: number; error?: string }[];
  };
}

const slug = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 48) || 'explored';

export async function explore(
  url: string,
  scenario: string,
  c: ResolvedConfig,
  o: ExploreOptions = {},
): Promise<ExploreResult> {
  const log = o.log ?? ((s: string) => process.stdout.write(s + '\n'));
  const name = o.name ?? scenario.split(/[.\n]/)[0].slice(0, 80);
  const target = c.baseURL && !/^https?:/.test(url) ? new URL(url, c.baseURL).toString() : url;
  const runDir = join(
    c.outputDir,
    'explore',
    `${slug(name)}-${new Date().toISOString().replace(/[:.]/g, '-')}`,
  );
  await mkdir(dirname(runDir), { recursive: true });
  log(`Exploring ${target}\n  ${scenario}\n  run: ${relative(c.root, runDir)}`);
  const run = await runV12(
    {
      url: target,
      scenario,
      ...(c.device ? { device: c.device } : {}),
      ...(c.credentials ? { credentials: c.credentials } : {}),
      ...(c.uploads ? { uploads: c.uploads } : {}),
      ...(c.vision ? { vision: c.vision } : {}),
      maxCostUsd: c.maxCostUsd ?? 1,
      ...(c.maxModelCalls ? { maxModelCalls: Math.max(c.maxModelCalls, 100) } : {}),
    } as any,
    {
      out: runDir,
      headless: !o.headed,
      ...(o.signal ? { signal: o.signal } : {}),
      ...(o.ask
        ? { ask: o.ask, usage: () => ({ calls: 0 }) }
        : (modelFor(chooseModel({ config: c.model, baseURL: c.modelBaseURL }), process.env, {
            capUsd: c.maxCostUsd ?? 1,
            ...(o.signal ? { signal: o.signal } : {}),
          }) ?? {})),
    },
  );
  const r: any = run.result;
  const checks = (r.audit?.checks ?? []).map((k: any) => ({
    id: k.id,
    status: k.status,
    reason: String(k.reason ?? ''),
  }));
  for (const k of checks)
    log(`  ${k.status === 'verified' ? '✓' : '✗'} ${k.id}: ${k.reason.slice(0, 200)}`);
  const result: ExploreResult = {
    status: r.status,
    category: r.category,
    runDir,
    checks,
    costUsd: r.usage?.knownCostUsd ?? null,
    ...(r.error ? { error: String(r.error) } : {}),
  };
  log(
    `${r.status === 'passed' ? 'Passed' : 'Failed'} (${r.category}) · report: ${relative(c.root, join(runDir, 'report.html'))}`,
  );
  if (r.status !== 'passed' || o.export === false) {
    if (r.status !== 'passed')
      log(
        'No test exported: the run did not pass. Fix the app or say more precisely what to test, then explore again.',
      );
    return result;
  }
  // Compile the steps that mattered (one small model call), then write them as code.
  const prep = join(runDir, 'export');
  await mkdir(prep, { recursive: true });
  const controller = new AbortController();
  const session = o.compileAsk
    ? { ask: o.compileAsk }
    : runModel(prep, 'testsy-export-' + randomUUID(), 0.25, 5, controller.signal);
  let lock: any;
  try {
    lock = await compileWarmLock(runDir, session.ask);
  } finally {
    controller.abort();
  }
  await writeFile(join(runDir, 'warm-lock.json'), openAIRedact(JSON.stringify(lock, null, 2)));
  const read = (f: string) => JSON.parse(readFileSync(join(runDir, f), 'utf8'));
  const exp = exportTest({
    lock,
    trace: read('trace.json'),
    captures: existsSync(join(runDir, 'captures.json')) ? read('captures.json') : [],
    observation: (id) => {
      const f = join(runDir, `observation-${id.replace(/^s/, '')}.json`);
      return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : null;
    },
    name,
    ...(c.baseURL ? { baseURL: c.baseURL } : {}),
    format: o.format ?? 'testsy',
  });
  const ext = EXTENSION[o.format ?? 'testsy'];
  const file = o.file ? join(c.root, o.file) : join(c.testDir, slug(name) + ext);
  if (existsSync(file) && !o.force) {
    const alt = file.replace(/(\.testsy|\.spec|\.e2e)\.ts$/, `-${Date.now().toString(36)}$1.ts`);
    log(
      `${relative(c.root, file)} exists; writing ${relative(c.root, alt)} (use --force to replace)`,
    );
    await mkdir(dirname(alt), { recursive: true });
    await writeFile(alt, exp.code);
    return { ...result, file: alt, agentOnly: exp.agentOnly, dropped: exp.dropped };
  }
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, exp.code);
  log(`Exported ${relative(c.root, file)}`);
  if (exp.agentOnly.length) log(`  left to the agent: ${exp.agentOnly.join('; ')}`);
  if (exp.dropped.length) log(`  left out: ${exp.dropped.join('; ')}`);
  const verified =
    (o.format ?? 'testsy') !== 'testsy' || o.verify === false
      ? undefined
      : await verifyExport(file, c, o, log);
  return {
    ...result,
    file,
    agentOnly: exp.agentOnly,
    dropped: exp.dropped,
    ...(verified ? { verified } : {}),
  };
}

/**
 * Run the exported test twice, as `testsy run` would, to show it stands on its own: passing with its exact steps
 * (not healed) both times. A test that heals or fails here needs a look before it is committed.
 */
async function verifyExport(
  file: string,
  c: ResolvedConfig,
  o: ExploreOptions,
  log: (s: string) => void,
) {
  const runs: { status: string; how: string[]; calls: number; error?: string }[] = [];
  for (let i = 0; i < 2; i++) {
    const tests = await collectTests([file], c.root);
    const [r] = await runTests(tests, c, {
      cache: 'off',
      ...(o.ask ? { ask: o.ask } : {}),
      ...(o.signal ? { signal: o.signal } : {}),
    });
    runs.push({
      status: r.status,
      how: r.steps.filter((s) => s.kind === 'act').map((s) => s.how ?? ''),
      calls: r.usage.calls,
      ...(r.error ? { error: r.error } : {}),
    });
  }
  const clean = runs.every((r) => r.status === 'passed' && r.how.every((h) => h === 'code'));
  if (clean)
    log(
      `Checked: the exported test passed twice on its own steps (${runs.map((r) => r.calls).join(' + ')} model calls, its asserts).`,
    );
  else
    for (const [n, r] of runs.entries())
      log(
        `Check run ${n + 1}: ${r.status}${r.how.some((h) => h !== 'code') ? ` (steps: ${r.how.join(', ')})` : ''}${r.error ? ' - ' + r.error.split('\n')[0].slice(0, 200) : ''}`,
      );
  if (!clean)
    log(
      'Review the exported file before committing it: a step healed or failed when it ran on its own.',
    );
  return { clean, runs };
}

/** A previous explore run, exported again (no new run): `testsy explore --from <run dir>`. */
export async function exportFrom(
  runDir: string,
  c: ResolvedConfig,
  o: { name?: string; format?: ExportFormat; file?: string } = {},
) {
  const lock = JSON.parse(await readFile(join(runDir, 'warm-lock.json'), 'utf8'));
  const read = (f: string) => JSON.parse(readFileSync(join(runDir, f), 'utf8'));
  const exp = exportTest({
    lock,
    trace: read('trace.json'),
    captures: existsSync(join(runDir, 'captures.json')) ? read('captures.json') : [],
    observation: (id) => {
      const f = join(runDir, `observation-${id.replace(/^s/, '')}.json`);
      return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : null;
    },
    name: o.name ?? lock.request.scenario.split(/[.\n]/)[0].slice(0, 80),
    ...(c.baseURL ? { baseURL: c.baseURL } : {}),
    format: o.format ?? 'testsy',
  });
  const file = o.file
    ? join(c.root, o.file)
    : join(
        c.testDir,
        slug(o.name ?? lock.request.scenario.split(/[.\n]/)[0]) + EXTENSION[o.format ?? 'testsy'],
      );
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, exp.code);
  return { file, ...exp };
}
