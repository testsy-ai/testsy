/**
 * Where test files declare their tests. `test(name, fn)` and `test(name, options, fn)` add a test to a registry kept on
 * globalThis, so a test file that imports `testsy` from node_modules and the runner that loads it share one list even
 * when they reach the package by different paths. The runner sets the current file before importing each one.
 */
import type { BrowserContext, Page } from 'playwright';
import type { Agent } from './agent.js';
import type { Expect } from './expect.js';
import type { RequestOptions } from './request-options.js';

/** What a test's function receives. */
export interface TestContext {
  page: Page;
  context: BrowserContext;
  agent: Agent;
  expect: Expect;
  /** A named step: shown in the report and in trace.md; a failure inside it names the step. */
  step: <T>(name: string, fn: () => Promise<T>) => Promise<T>;
  /** The data the test was given (`options.params`), for values that change between runs. */
  params: Record<string, string>;
  /** A value unique to this run (`unique('order')` → `order-k3x9a`), the same value on every replay of this run. */
  unique: (prefix?: string) => string;
  baseURL: string | undefined;
  /** A sign-in account from QA_CREDENTIALS_FILE (a JSON list of { name, username, password } kept outside the repo). */
  credential: (name: string) => { username: string; password: string };
}

export interface TestOptions extends RequestOptions {
  /**
   * Where the test starts: a plain-words test begins there (default: the config's baseURL), and a test with code opens
   * it before its first step. Relative to baseURL when it starts with `/`.
   */
  url?: string;
  /** Tags for `--tag`, such as `@smoke`. */
  tag?: string | string[];
  /** Data handed to the test as `params`. */
  params?: Record<string, string>;
  /** Milliseconds for this test (default: the config's `timeout`). */
  timeout?: number;
  /** Retries for this test when it fails (default: the config's `retries`). */
  retries?: number;
}

export type TestFn = (ctx: TestContext) => Promise<void> | void;

export interface TestCase {
  /** Stable id: the file relative to the project and the titles, for the cache and results paths. */
  id: string;
  file: string;
  titles: string[];
  title: string;
  options: TestOptions;
  fn: TestFn;
  /** A test written in plain words: run by the engine (plan, act, verify each check), warm after its first pass. */
  scenario?: string;
  skip: boolean;
  only: boolean;
  tags: string[];
  /** A device test (`test` from @testsy-ai/mobile): run by the device runner, with app, device and screen. */
  kind?: 'mobile';
}

interface Registry {
  file: string | null;
  describe: { title: string; options: TestOptions }[];
  tests: TestCase[];
}
const KEY = Symbol.for('testsy.registry');
export function registry(): Registry {
  const g = globalThis as any;
  return (g[KEY] ??= { file: null, describe: [], tests: [] });
}

const slug = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 60) || 'test';
export const testId = (file: string, titles: string[]) =>
  [file.replace(/\.(testsy|test|spec)?\.?[mc]?[tj]s$/, ''), ...titles.map(slug)].join('/');

function add(
  title: string,
  a: TestOptions | TestFn | string,
  b: TestFn | TestOptions | undefined,
  mode: { skip?: boolean; only?: boolean; kind?: 'mobile' },
) {
  const r = registry();
  if (!r.file)
    throw Error('test() must be called while Testsy loads a test file (run it with `testsy run`)');
  // test(title, 'what to test, in plain words', options?): the engine runs it, warm after its first pass.
  const scenario = typeof a === 'string' ? a : undefined;
  const fn = (scenario !== undefined ? undefined : typeof a === 'function' ? a : b) as
    TestFn | undefined;
  if (scenario === undefined && typeof fn !== 'function')
    throw Error(`test "${title}" needs a function, or what to test in plain words`);
  if (scenario !== undefined && !scenario.trim())
    throw Error(`test "${title}": the plain-words test is empty`);
  const own = (
    scenario !== undefined ? (b ?? {}) : typeof a === 'function' ? {} : a
  ) as TestOptions;
  const options = Object.assign({}, ...r.describe.map((d) => d.options), own) as TestOptions;
  const titles = [...r.describe.map((d) => d.title), title];
  const tags = [
    ...new Set(
      [...r.describe.map((d) => d.options.tag), own.tag]
        .flat()
        .filter((t): t is string => !!t)
        .concat(title.match(/@[\w-]+/g) ?? []),
    ),
  ];
  const id = testId(r.file, titles);
  if (r.tests.some((t) => t.id === id))
    throw Error(`Two tests named "${titles.join(' › ')}" in ${r.file}`);
  r.tests.push({
    id,
    file: r.file,
    titles,
    title: titles.join(' › '),
    options,
    fn: fn ?? (async () => {}),
    ...(scenario !== undefined ? { scenario } : {}),
    skip: !!mode.skip,
    only: !!mode.only,
    tags,
    ...(mode.kind ? { kind: mode.kind } : {}),
  });
}

type TestApi = {
  (title: string, fn: TestFn): void;
  (title: string, options: TestOptions, fn: TestFn): void;
  (title: string, plainWords: string, options?: TestOptions): void;
  only: TestApi;
  skip: TestApi;
  describe: (title: string, a: TestOptions | (() => void), b?: () => void) => void;
};
const make = (mode: { skip?: boolean; only?: boolean; kind?: 'mobile' }) =>
  ((title: string, a: any, b?: any) => add(title, a, b, mode)) as unknown as TestApi;

/** Declare a test. */
export const test: TestApi = make({});
test.only = make({ only: true });
test.skip = make({ skip: true });
test.describe = describe;

/**
 * The `test` of a device package (@testsy-ai/mobile): the same registry, describe blocks and options, its tests marked
 * so the runner hands them to that package's runner. Typed by the package with its own context.
 */
export function testFor(kind: 'mobile'): TestApi {
  const t = make({ kind });
  t.only = make({ only: true, kind });
  t.skip = make({ skip: true, kind });
  t.describe = describe;
  return t;
}

function describe(title: string, a: TestOptions | (() => void), b?: () => void) {
  const r = registry();
  const fn = (typeof a === 'function' ? a : b) as () => void;
  r.describe.push({ title, options: typeof a === 'function' ? {} : a });
  try {
    fn();
  } finally {
    r.describe.pop();
  }
}
