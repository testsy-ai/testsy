/**
 * Running test files: one Chromium for the run, a fresh context and page per test, the test's function with its page,
 * agent and expect, a timeout, retries, and the results: a directory per test with trace.md, screenshots, the agent's
 * proof screenshots and model calls. Cache entries a test staged are written only when it passed.
 */
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { chromium, type Browser } from 'playwright';
import type { Ask } from '../model/ask.js';
import { resolveDevice } from '../data/device.js';
import { Agent, AgentError, type StepLog } from './agent.js';
import { StepCache, type CacheMode } from './cache.js';
import type { ResolvedConfig } from './config.js';
import { expect, ExpectError, setExpectTimeout } from './expect.js';
import { projectModel, scriptedModel, type ModelHandle } from './model.js';
import type { TestCase, TestContext } from './registry.js';
import { snapshot } from './snapshot.js';
import { traceMarkdown } from './trace.js';
import { runPlain, type PlainDeps } from './plain.js';
import { runWithChecks } from './checks.js';
import { readFileSync } from 'node:fs';
import { registerSecret } from '../common/redact.js';

/** Passwords handed out by credentialFor, with the account they belong to (see accountOf). */
const issued = new Map<string, { name: string; username: string }>();
/** The account whose password this value is, when a test passes `credential(name).password` on as a param. */
export const accountOf = (value: string) => issued.get(value);

/** A sign-in account from QA_CREDENTIALS_FILE; its password is redacted from everything the run writes. */
export function credentialFor(
  name: string,
  env = process.env,
): { username: string; password: string } {
  if (!env.QA_CREDENTIALS_FILE)
    throw Error(
      `credential("${name}") needs QA_CREDENTIALS_FILE: a JSON list of { name, username, password } outside the repo`,
    );
  const list = JSON.parse(readFileSync(env.QA_CREDENTIALS_FILE, 'utf8')) as {
    name: string;
    username: string;
    password: string;
  }[];
  const c = list.find((x) => x.name === name);
  if (!c)
    throw Error(
      `No credential named "${name}" in QA_CREDENTIALS_FILE (has: ${list.map((x) => x.name).join(', ')})`,
    );
  registerSecret(c.password);
  issued.set(c.password, { name: c.name, username: c.username });
  return { username: c.username, password: c.password };
}

export type Status = 'passed' | 'failed' | 'timedOut' | 'skipped' | 'interrupted';
/** Exit classes, as e2e: 0 passed, 1 test failure, 2 config/credential/policy, 3 infrastructure, 4 internal, 130 interrupted. */
export type ExitClass = 0 | 1 | 2 | 3 | 4 | 130;
export interface TestResult {
  id: string;
  title: string;
  file: string;
  status: Status;
  code?: string;
  error?: string;
  exit: ExitClass;
  attempts: number;
  ms: number;
  steps: StepLog[];
  usage: { calls: number; costUsd: number | null };
  out: string;
  cacheWritten: string[];
  flaky?: boolean;
}
export interface RunnerOptions {
  headed?: boolean;
  retries?: number;
  cache?: CacheMode;
  strictCache?: boolean;
  heal?: boolean;
  /** Tests run side by side (default: the config's `workers`, 1). */
  workers?: number;
  /** A model stand-in (tests). */
  ask?: Ask;
  /** How agent.act works: the engine's actor (default) or the snapshot loop (model stand-ins written for it). */
  actLoop?: 'engine' | 'snapshot';
  /** Stand-ins for the engine and the warm-lock compile of plain-words tests (tests). */
  engine?: PlainDeps['engine'];
  compile?: PlainDeps['compile'];
  signal?: AbortSignal;
  onResult?: (r: TestResult) => void;
}

/** What kind of failure an error is: a test failure (1), the setup (2), the app or the model provider (3), Testsy (4). */
export function classify(e: unknown): { code: string; exit: ExitClass } {
  const s = String(e);
  if (e instanceof AgentError) return { code: e.code, exit: 1 };
  if (e instanceof ExpectError) return { code: 'EXPECT_FAILED', exit: 1 };
  if (/API_KEY missing|QA_MODEL_PROTOCOL|needs QA_MODEL|Model setting/.test(s))
    return { code: 'MODEL_NOT_CONFIGURED', exit: 2 };
  if (/budget would be exceeded|call limit|Run budget/i.test(s))
    return { code: 'BUDGET_EXCEEDED', exit: 2 };
  if (/net::ERR_|ECONNREFUSED|ENOTFOUND|ERR_NAME_NOT_RESOLVED/.test(s))
    return { code: 'APP_UNREACHABLE', exit: 3 };
  if (/provider|status 5\d\d|429|Model output|Model refused|fetch failed/i.test(s))
    return { code: 'MODEL_PROVIDER', exit: 3 };
  if (/Timeout \d+ms exceeded|TimeoutError/.test(s)) return { code: 'ACTION_TIMEOUT', exit: 1 };
  if (/Error: (locator|page|elementHandle)\./.test(s)) return { code: 'ACTION_FAILED', exit: 1 };
  if (/is not a function|Cannot read prop|ReferenceError|SyntaxError|TypeError/.test(s))
    return { code: 'TEST_ERROR', exit: 1 };
  return { code: 'ERROR', exit: 1 };
}

export async function runTests(
  tests: TestCase[],
  config: ResolvedConfig,
  o: RunnerOptions = {},
): Promise<TestResult[]> {
  setExpectTimeout(config.expectTimeout);
  const results: TestResult[] = new Array(tests.length);
  const token = randomBytes(3).toString('hex');
  const pool: { launching: Promise<Browser> | null } = { launching: null };
  const browser = () =>
    (pool.launching ??= chromium.launch({ headless: o.headed ? false : config.headless }));
  const one = async (i: number) => {
    const t = tests[i];
    if (o.signal?.aborted) return (results[i] = skeleton(t, config, 'interrupted', 130));
    if (t.skip) {
      results[i] = skeleton(t, config, 'skipped', 0);
      return o.onResult?.(results[i]);
    }
    const retries = t.options.retries ?? o.retries ?? config.retries;
    let r: TestResult | null = null;
    for (let attempt = 1; attempt <= retries + 1; attempt++) {
      r =
        t.scenario !== undefined
          ? await plainOne(t, config, o, attempt)
          : await runOne(await browser(), t, config, o, token, attempt);
      if (r.status === 'passed' || r.exit === 2 || r.status === 'interrupted') break;
    }
    if (r!.status === 'passed' && r!.attempts > 1) r!.flaky = true;
    results[i] = r!;
    o.onResult?.(r!);
  };
  try {
    // Workers: tests run side by side, each in its own browser context (plain-words tests in their own engine run).
    const workers = Math.max(1, Math.min(o.workers ?? config.workers ?? 1, tests.length || 1));
    let next = 0;
    await Promise.all(
      Array.from({ length: workers }, async () => {
        while (next < tests.length) await one(next++);
      }),
    );
  } finally {
    if (pool.launching) await (await pool.launching.catch(() => null))?.close().catch(() => {});
  }
  return results;
}

async function plainOne(t: TestCase, c: ResolvedConfig, o: RunnerOptions, attempt: number) {
  const r = await runPlain(t, c, o, attempt);
  await writeFile(
    join(r.out, 'trace.md'),
    traceMarkdown(r, { url: t.options.url ?? c.baseURL ?? '', snapshot: '' }),
  );
  return r;
}

function skeleton(t: TestCase, c: ResolvedConfig, status: Status, exit: ExitClass): TestResult {
  return {
    id: t.id,
    title: t.title,
    file: t.file,
    status,
    exit,
    attempts: 0,
    ms: 0,
    steps: [],
    usage: { calls: 0, costUsd: 0 },
    out: join(c.outputDir, t.id),
    cacheWritten: [],
  };
}

async function runOne(
  browser: Browser,
  t: TestCase,
  c: ResolvedConfig,
  o: RunnerOptions,
  token: string,
  attempt: number,
): Promise<TestResult> {
  const out = join(c.outputDir, t.id) + (attempt > 1 ? `-retry${attempt - 1}` : '');
  await rm(out, { recursive: true, force: true });
  await mkdir(out, { recursive: true });
  const t0 = Date.now();
  const ua = browser.version();
  const device = resolveDevice(
    (t.options.device ?? c.device ?? 'desktop') as any,
    `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${ua} Safari/537.36`,
  );
  const context = await browser.newContext({
    baseURL: c.baseURL,
    viewport: device.viewport,
    hasTouch: device.touch,
    isMobile: device.mobile,
    userAgent: device.userAgent,
    ...(c.video !== 'off'
      ? { recordVideo: { dir: join(out, 'video'), size: device.viewport } }
      : {}),
  });
  context.setDefaultTimeout(c.actionTimeout);
  // Loading a page takes longer than finding an element: navigations keep Playwright's own 30 s floor.
  context.setDefaultNavigationTimeout(Math.max(30000, c.actionTimeout));
  const page = await context.newPage();
  const steps: StepLog[] = [];
  const controller = new AbortController();
  o.signal?.addEventListener('abort', () => controller.abort(), { once: true });
  let model: ModelHandle | null = null;
  const caps = {
    maxCostUsd: t.options.maxCostUsd ?? c.maxCostUsd ?? 0.5,
    maxModelCalls: t.options.maxModelCalls ?? c.maxModelCalls ?? 60,
  };
  const lazy: ModelHandle = {
    ask: (...a) =>
      (model ??= o.ask ? scriptedModel(o.ask) : projectModel(out, caps, controller.signal, c)).ask(
        ...a,
      ),
    usage: () => model?.usage() ?? { calls: 0, costUsd: 0 },
  };
  const cache = new StepCache(c.cacheDir, o.cache ?? c.cache, !!o.strictCache);
  const agent = new Agent({
    page,
    model: lazy,
    cache,
    testId: t.id,
    out,
    heal: o.heal ?? c.heal,
    params: t.options.params ?? {},
    log: steps,
    loop: o.actLoop ?? 'engine',
    credentialFor: (name) => credentialFor(name),
    accountOf,
    assertWaitMs: c.expectTimeout,
    capUsd: caps.maxCostUsd,
    signal: controller.signal,
  });
  let uniq = 0;
  const ctx: TestContext = {
    page,
    context,
    agent,
    expect,
    params: t.options.params ?? {},
    baseURL: c.baseURL,
    credential: (name) => credentialFor(name),
    unique: (prefix = 'u') => `${prefix}-${token}${uniq++ ? '-' + uniq : ''}`,
    step: async (name, fn) => {
      const s0 = Date.now();
      try {
        const v = await fn();
        steps.push({ kind: 'step', text: name, status: 'passed', ms: Date.now() - s0 });
        return v;
      } catch (e) {
        steps.push({
          kind: 'step',
          text: name,
          status: 'failed',
          reason: String(e).split('\n')[0],
          ms: Date.now() - s0,
        });
        throw e;
      }
    },
  };
  let status: Status = 'passed',
    error: unknown;
  const timeout = t.options.timeout ?? c.timeout;
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      runWithChecks(
        () => cache.confirm(),
        async () => {
          // A test with a `url` starts there, as a plain-words test does; relative to baseURL when it starts with `/`.
          if (t.options.url) await page.goto(t.options.url);
          return t.fn(ctx);
        },
      ),
      new Promise((_, no) => {
        timer = setTimeout(
          () => no(Object.assign(Error(`Test timed out after ${timeout} ms`), { timedOut: true })),
          timeout,
        );
      }),
      new Promise((_, no) =>
        controller.signal.addEventListener(
          'abort',
          () => no(Object.assign(Error('Interrupted'), { interrupted: true })),
          { once: true },
        ),
      ),
    ]);
  } catch (e: any) {
    error = e;
    status = e?.interrupted ? 'interrupted' : e?.timedOut ? 'timedOut' : 'failed';
  } finally {
    clearTimeout(timer);
  }
  const cls =
    status === 'passed'
      ? { code: undefined, exit: 0 as ExitClass }
      : status === 'interrupted'
        ? { code: 'INTERRUPTED', exit: 130 as ExitClass }
        : status === 'timedOut'
          ? { code: 'TEST_TIMEOUT', exit: 1 as ExitClass }
          : classify(error);
  let failureSnapshot = '';
  if (status !== 'passed') {
    await page.screenshot({ path: join(out, 'failure.png') }).catch(() => {});
    failureSnapshot = await snapshot(page).catch(() => '');
  }
  const url = page.url();
  await context.close().catch(() => {});
  if (c.video === 'retain-on-failure' && status === 'passed')
    await rm(join(out, 'video'), { recursive: true, force: true });
  const cacheWritten = await cache.settle(status === 'passed');
  const result: TestResult = {
    id: t.id,
    title: t.title,
    file: t.file,
    status,
    ...(cls.code ? { code: cls.code } : {}),
    ...(error ? { error: String((error as any)?.message ?? error) } : {}),
    exit: cls.exit,
    attempts: attempt,
    ms: Date.now() - t0,
    steps,
    usage: lazy.usage(),
    out,
    cacheWritten,
  };
  await writeFile(join(out, 'result.json'), JSON.stringify(result, null, 2));
  await writeFile(
    join(out, 'trace.md'),
    traceMarkdown(result, { url, snapshot: failureSnapshot, stack: (error as any)?.stack }),
  );
  return result;
}
