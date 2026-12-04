/**
 * `expect`: exact checks with no model. Locator and page matchers wait (poll) until they hold or time out, like
 * Playwright's; value matchers check at once. `.not` inverts any matcher. A failure throws an ExpectError naming what
 * was expected and what the page showed.
 */
import type { Locator, Page } from 'playwright';
import { checkPassed } from './checks.js';

export class ExpectError extends Error {
  constructor(
    message: string,
    readonly expected: unknown,
    readonly actual: unknown,
  ) {
    super(message);
    this.name = 'ExpectError';
  }
}

type Wait = { timeout?: number };
type TextLike = string | RegExp;
const norm = (s: string) => s.replace(/\s+/g, ' ').trim();
const show = (v: unknown) => (v instanceof RegExp ? String(v) : JSON.stringify(v));
const matches = (actual: string, want: TextLike, contains: boolean) =>
  want instanceof RegExp
    ? want.test(actual)
    : contains
      ? norm(actual).includes(norm(want))
      : norm(actual) === norm(want);
const isLocator = (v: any): v is Locator =>
  !!v && typeof v.allInnerTexts === 'function' && typeof v.count === 'function';
const isPage = (v: any): v is Page =>
  !!v && typeof v.goto === 'function' && typeof v.url === 'function';

let defaultTimeout = 5000;
/** The runner sets the project's expect timeout here. */
export function setExpectTimeout(ms: number) {
  defaultTimeout = ms;
}

async function poll(
  check: () => Promise<{ pass: boolean; actual: unknown }>,
  negate: boolean,
  timeout: number,
): Promise<{ ok: boolean; actual: unknown }> {
  const end = Date.now() + timeout;
  let last: unknown;
  for (;;) {
    try {
      const r = await check();
      last = r.actual;
      if (r.pass !== negate) return { ok: true, actual: r.actual };
    } catch (e) {
      last = String(e);
    }
    if (Date.now() >= end) return { ok: false, actual: last };
    await new Promise((z) => setTimeout(z, 100));
  }
}

function locatorMatchers(target: Locator, negate: boolean) {
  const run = async (
    name: string,
    expected: unknown,
    check: () => Promise<{ pass: boolean; actual: unknown }>,
    o?: Wait,
  ) => {
    const r = await poll(check, negate, o?.timeout ?? defaultTimeout);
    if (!r.ok)
      throw new ExpectError(
        `expect(${String(target)}).${negate ? 'not.' : ''}${name}(${expected === undefined ? '' : show(expected)}) failed: the page showed ${show(r.actual)}`,
        expected,
        r.actual,
      );
    checkPassed();
  };
  const texts = async () => (await target.allInnerTexts()).map(norm);
  return {
    toBeVisible: (o?: Wait) =>
      run(
        'toBeVisible',
        undefined,
        async () => ({
          pass: await target.first().isVisible(),
          actual:
            (await target.count()) +
            ' matching, first visible: ' +
            (await target.first().isVisible()),
        }),
        o,
      ),
    toBeHidden: (o?: Wait) =>
      run(
        'toBeHidden',
        undefined,
        async () => ({
          pass: !(await target.first().isVisible()),
          actual: 'visible: ' + (await target.first().isVisible()),
        }),
        o,
      ),
    toHaveText: (want: TextLike | TextLike[], o?: Wait) =>
      run(
        'toHaveText',
        want,
        async () => {
          const t = await texts();
          const pass = Array.isArray(want)
            ? t.length === want.length && want.every((w, i) => matches(t[i], w, false))
            : t.length === 1 && matches(t[0], want, false);
          return { pass, actual: t.length === 1 ? t[0] : t };
        },
        o,
      ),
    toContainText: (want: TextLike, o?: Wait) =>
      run(
        'toContainText',
        want,
        async () => {
          const t = await texts();
          return { pass: t.some((x) => matches(x, want, true)), actual: t.length === 1 ? t[0] : t };
        },
        o,
      ),
    toHaveValue: (want: TextLike, o?: Wait) =>
      run(
        'toHaveValue',
        want,
        async () => {
          const v = await target.first().inputValue();
          return { pass: matches(v, want, false), actual: v };
        },
        o,
      ),
    toHaveCount: (n: number, o?: Wait) =>
      run(
        'toHaveCount',
        n,
        async () => {
          const c = await target.count();
          return { pass: c === n, actual: c };
        },
        o,
      ),
    toBeChecked: (o?: Wait) =>
      run(
        'toBeChecked',
        undefined,
        async () => {
          const c = await target.first().isChecked();
          return { pass: c, actual: 'checked: ' + c };
        },
        o,
      ),
    toBeEnabled: (o?: Wait) =>
      run(
        'toBeEnabled',
        undefined,
        async () => {
          const c = await target.first().isEnabled();
          return { pass: c, actual: 'enabled: ' + c };
        },
        o,
      ),
    toBeDisabled: (o?: Wait) =>
      run(
        'toBeDisabled',
        undefined,
        async () => {
          const c = await target.first().isDisabled();
          return { pass: c, actual: 'disabled: ' + c };
        },
        o,
      ),
    toHaveAttribute: (name: string, want?: TextLike, o?: Wait) =>
      run(
        'toHaveAttribute',
        want === undefined ? name : [name, want],
        async () => {
          const v = await target.first().getAttribute(name);
          return {
            pass: want === undefined ? v !== null : v !== null && matches(v, want, false),
            actual: v,
          };
        },
        o,
      ),
  };
}

function pageMatchers(page: Page, negate: boolean) {
  const run = async (name: string, want: TextLike, read: () => Promise<string>, o?: Wait) => {
    const r = await poll(
      async () => {
        const a = await read();
        return { pass: matches(a, want, false), actual: a };
      },
      negate,
      o?.timeout ?? defaultTimeout,
    );
    if (!r.ok)
      throw new ExpectError(
        `expect(page).${negate ? 'not.' : ''}${name}(${show(want)}) failed: the page showed ${show(r.actual)}`,
        want,
        r.actual,
      );
    checkPassed();
  };
  return {
    /** A string is matched as the full URL or, when it starts with `/`, as its path and what follows. */
    toHaveURL: (want: TextLike, o?: Wait) =>
      run(
        'toHaveURL',
        want,
        async () => {
          const u = page.url();
          if (typeof want === 'string' && want.startsWith('/')) {
            const p = new URL(u);
            return p.pathname + p.search + p.hash;
          }
          return u;
        },
        o,
      ),
    toHaveTitle: (want: TextLike, o?: Wait) => run('toHaveTitle', want, () => page.title(), o),
  };
}

function deepEqual(a: any, b: any): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || !a || !b) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a),
    kb = Object.keys(b);
  return ka.length === kb.length && ka.every((k) => deepEqual(a[k], b[k]));
}

function valueMatchers(v: any, negate: boolean) {
  const check = (name: string, want: unknown, pass: boolean) => {
    if (pass === negate)
      throw new ExpectError(
        `expect(${show(v)}).${negate ? 'not.' : ''}${name}(${want === undefined ? '' : show(want)}) failed`,
        want,
        v,
      );
  };
  return {
    toBe: (w: unknown) => check('toBe', w, Object.is(v, w)),
    toEqual: (w: unknown) => check('toEqual', w, deepEqual(v, w)),
    toContain: (w: unknown) =>
      check(
        'toContain',
        w,
        typeof v === 'string' ? v.includes(String(w)) : Array.isArray(v) && v.includes(w),
      ),
    toMatch: (w: TextLike) => check('toMatch', w, typeof v === 'string' && matches(v, w, true)),
    toBeTruthy: () => check('toBeTruthy', undefined, !!v),
    toBeFalsy: () => check('toBeFalsy', undefined, !v),
    toBeDefined: () => check('toBeDefined', undefined, v !== undefined),
    toBeNull: () => check('toBeNull', undefined, v === null),
    toBeGreaterThan: (w: number) => check('toBeGreaterThan', w, v > w),
    toBeGreaterThanOrEqual: (w: number) => check('toBeGreaterThanOrEqual', w, v >= w),
    toBeLessThan: (w: number) => check('toBeLessThan', w, v < w),
    toBeLessThanOrEqual: (w: number) => check('toBeLessThanOrEqual', w, v <= w),
  };
}

type LocatorMatchers = ReturnType<typeof locatorMatchers>;
type PageMatchers = ReturnType<typeof pageMatchers>;
type ValueMatchers = ReturnType<typeof valueMatchers>;
type Polled<M> = {
  [K in keyof M]: M[K] extends (...a: infer A) => unknown ? (...a: A) => Promise<void> : never;
};
export type Expect = {
  (target: Locator): LocatorMatchers & { not: LocatorMatchers };
  (target: Page): PageMatchers & { not: PageMatchers };
  <T>(target: T): ValueMatchers & { not: ValueMatchers };
  /** A value read again until the matcher holds or the timeout passes, as Playwright's and e2e's expect.poll. */
  poll: (
    fn: () => unknown,
    o?: { timeout?: number; intervals?: number[] },
  ) => Polled<ValueMatchers> & { not: Polled<ValueMatchers> };
};

/** Exact checks with no model call. */
export const expect: Expect = ((target: any) => {
  if (isLocator(target))
    return { ...locatorMatchers(target, false), not: locatorMatchers(target, true) };
  if (isPage(target)) return { ...pageMatchers(target, false), not: pageMatchers(target, true) };
  return { ...valueMatchers(target, false), not: valueMatchers(target, true) };
}) as Expect;

function polled(fn: () => unknown, negate: boolean, o: { timeout?: number; intervals?: number[] }) {
  const names = Object.keys(valueMatchers(undefined, negate)) as (keyof ValueMatchers)[];
  return Object.fromEntries(
    names.map((name) => [
      name,
      async (...args: unknown[]) => {
        const end = Date.now() + (o.timeout ?? defaultTimeout);
        for (let i = 0; ; i++) {
          let failure: unknown;
          try {
            (valueMatchers(await fn(), negate)[name] as (...a: unknown[]) => void)(...args);
            return;
          } catch (e) {
            failure = e;
          }
          if (Date.now() >= end) throw failure;
          const wait = o.intervals?.[Math.min(i, o.intervals.length - 1)] ?? 100;
          await new Promise((z) => setTimeout(z, wait));
        }
      },
    ]),
  ) as Polled<ValueMatchers>;
}
expect.poll = (fn, o = {}) => ({ ...polled(fn, false, o), not: polled(fn, true, o) });
