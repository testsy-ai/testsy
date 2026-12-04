/**
 * What a test run produces and how a failure is classed, shared by the browser runner (runner.ts) and the device runner
 * (@testsy-ai/mobile): a test's result, its exit class, and the sign-in accounts a test asks for by name.
 */
import { readFileSync } from 'node:fs';
import { registerSecret } from '../common/redact.js';
import { AgentError, type StepLog } from './agent-error.js';
import { ExpectError } from './expect.js';
import type { ResolvedConfig } from './config.js';
import type { TestCase } from './registry.js';

/** Passwords handed out by credentialFor, with the account they belong to (see accountOf). */
const issued = new Map<string, { name: string; username: string }>();
/** The account whose password this value is, when a test passes `credential(name).password` on as a param. */
export const accountOf = (value: string) => issued.get(value);
/** Every account credential() has handed out in this run: a device step may type one whose password the screen shows
 * redacted (a sign-in hint), by its name. */
export const issuedAccounts = () => [...issued.values()];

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

/**
 * The runner of a device package's tests (`test` from @testsy-ai/mobile), registered on globalThis when a test file
 * imports that package; the run hands it every test marked `kind: 'mobile'`.
 */
export interface DeviceRunner {
  runOne(
    t: TestCase,
    c: ResolvedConfig,
    o: { cache?: 'read-write' | 'read-only' | 'off'; strictCache?: boolean; signal?: AbortSignal },
    attempt: number,
  ): Promise<TestResult>;
  /** After the last test: the device's connections closed. */
  close?(): Promise<void>;
}
export const DEVICE_RUNNER = Symbol.for('testsy.mobile.runner');
export const deviceRunner = () =>
  (globalThis as Record<symbol, DeviceRunner | undefined>)[DEVICE_RUNNER];
