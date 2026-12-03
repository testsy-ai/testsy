/**
 * The `agent` a test receives: steps that need judgment. `act` reaches a goal (replayed from the cache when it can),
 * `assert` decides a claim from a screenshot and the page's text and keeps that screenshot as the proof, `extract`
 * reads a value, `waitFor` repeats an assert until it holds. Every step is logged for the report and trace.md.
 */
import { join } from 'node:path';
import { mkdir } from 'node:fs/promises';
import { z } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';
import type { Page } from 'playwright';
import type { ModelHandle } from './model.js';
import { instantiate, templatize, type RecordedAction, type StepCache } from './cache.js';
import { checkPassed } from './checks.js';
import { actLive, describe, replay, ActError, MAX_ACT_STEPS } from './agent-act.js';
import { engineAct, recordAct } from './engine-act.js';
import { snapshot } from './snapshot.js';
import { judgeClaim } from './agent-assert.js';

/** Wait until the page stops changing (no DOM change for 300 ms, at most 3 s), so a screenshot shows a settled page. */
export async function quiet(page: Page) {
  await page.waitForLoadState('domcontentloaded', { timeout: 5000 }).catch(() => {});
  await page
    .evaluate(
      () =>
        new Promise<void>((done) => {
          let idle: any;
          const finish = () => {
            observer.disconnect();
            clearTimeout(idle);
            clearTimeout(cap);
            done();
          };
          const observer = new MutationObserver(() => {
            clearTimeout(idle);
            idle = setTimeout(finish, 300);
          });
          observer.observe(document, {
            subtree: true,
            childList: true,
            attributes: true,
            characterData: true,
          });
          idle = setTimeout(finish, 300);
          const cap = setTimeout(finish, 3000);
        }),
    )
    .catch(() => {});
}

export interface StepLog {
  kind: 'act' | 'assert' | 'extract' | 'waitFor' | 'step';
  text: string;
  status: 'passed' | 'failed';
  /** act: how it was done. */
  how?: 'code' | 'replay' | 'agent' | 'healed';
  reason?: string;
  actions?: string[];
  proof?: string;
  ms: number;
}

export class AgentError extends Error {
  constructor(
    message: string,
    readonly code:
      | 'ASSERT_FAILED'
      | 'ASSERT_BLOCKED'
      | 'ACT_FAILED'
      | 'REPLAY_STALE'
      | 'EXTRACT_FAILED'
      | 'WAIT_TIMEOUT',
  ) {
    super(message);
    this.name = 'AgentError';
  }
}

const EXTRACT = `Read ONE value from the current web page (screenshot and aria snapshot). Return it exactly as shown.
found=false when the page does not show it.`;

export interface AgentOptions {
  page: Page;
  model: ModelHandle;
  cache: StepCache;
  testId: string;
  out: string;
  /** false under --no-heal: a failing recorded or written step fails the test instead of asking the agent. */
  heal: boolean;
  /** The test's params, available to every act. */
  params: Record<string, string>;
  log: StepLog[];
  /**
   * How `act` reaches a goal: `engine` (default), the engine's own actor with vision, gestures, dialogs, tabs and
   * files; `snapshot`, a small loop over the page's aria snapshot (kept for model stand-ins in tests).
   */
  loop?: 'engine' | 'snapshot';
  /** The test's dollar cap, for the engine's steps. */
  capUsd?: number;
  /** A named account from QA_CREDENTIALS_FILE (what `credential(name)` in a test returns). */
  credentialFor?: (name: string) => { username: string; password: string };
  /** How long agent.assert keeps looking at a page that is still loading (the test's expect timeout). */
  assertWaitMs?: number;
  /** The account a param value is the password of (a test that passes `credential(name).password` as a param). */
  accountOf?: (value: string) => { name: string; username: string } | undefined;
  signal?: AbortSignal;
}

export interface ActOptions {
  /** Values that change per run, named in the goal as `{name}`. */
  params?: Record<string, string>;
  /** Actions the agent may take for this goal (default 20, at most 100): raise it for a long scroll or a long form. */
  maxSteps?: number;
  /**
   * A sign-in account for this goal: a name from QA_CREDENTIALS_FILE, or `{ username, password }`. The agent sees the
   * username and types the password without seeing it; the password never reaches the model or the recording.
   */
  credential?: string | { username: string; password: string };
}

export class Agent {
  private actIndex = 0;
  private shot = 0;
  constructor(private o: AgentOptions) {}

  /**
   * Reach a goal. With `code`, the exact steps run first (an exported test passes them) and the agent takes over only if
   * they fail. Without it, the cached recording replays, or the agent does it live and the run records it. Values that
   * change per run go in `params` and are named in the goal as `{name}`: the recording keeps `{{name}}` and replays with
   * the next run's values.
   */
  async act(
    goal: string,
    a?: (() => Promise<unknown>) | ActOptions,
    b?: () => Promise<unknown>,
  ): Promise<void> {
    const code = typeof a === 'function' ? a : b;
    const params = { ...this.o.params, ...(typeof a === 'object' ? (a.params ?? {}) : {}) };
    const maxSteps = Math.min(
      100,
      Math.max(1, (typeof a === 'object' && a.maxSteps) || MAX_ACT_STEPS),
    );
    // A param that is an account's password (the test passed `credential(name).password`) makes that account the
    // step's credential: the actor types it with fill_credential and never sees it. Every other param reaches the
    // actor as a value it may type; a goal that names the password shows the account instead.
    const secretKey = Object.keys(params).find((k) => this.o.accountOf?.(params[k]));
    const shown = goal.replace(/\{(\w+)\}/g, (m, k) =>
      k === secretKey
        ? `the password of the "${this.o.accountOf!(params[k])!.name}" account`
        : k in params
          ? params[k]
          : m,
    );
    const given = typeof a === 'object' ? a.credential : undefined;
    const credential =
      given !== undefined
        ? typeof given === 'string'
          ? { name: given, ...this.credentialNamed(given) }
          : { name: 'account', ...given }
        : secretKey
          ? { ...this.o.accountOf!(params[secretKey])!, password: params[secretKey] }
          : undefined;
    const values = Object.fromEntries(
      Object.entries(params).filter(([k, v]) => k !== secretKey && !goal.includes(`{${k}}`) && v),
    );
    const t0 = Date.now(),
      index = this.actIndex++;
    const log = (
      how: StepLog['how'],
      status: StepLog['status'],
      extra: Partial<StepLog> = {},
    ): void => {
      this.o.log.push({ kind: 'act', text: shown, how, status, ms: Date.now() - t0, ...extra });
    };
    const record = (actions: RecordedAction[]) =>
      this.o.cache.stage(this.o.testId, index, {
        version: 1,
        goal,
        actions: actions.map((x) => ({
          ...x,
          ...(x.text !== undefined ? { text: templatize(x.text, params) } : {}),
          ...(x.url !== undefined ? { url: templatize(x.url, params) } : {}),
        })),
      });
    let note: string | undefined;
    if (code) {
      try {
        await code();
        return log('code', 'passed');
      } catch (e) {
        if (!this.o.heal) {
          log('code', 'failed', { reason: String(e).split('\n')[0] });
          throw e;
        }
        note = `the written steps failed (${String(e).split('\n')[0].slice(0, 160)}); reach the goal from the page as it is now`;
      }
    } else {
      const cached = await this.o.cache.read(this.o.testId, index, goal);
      if (cached?.version === 2) {
        const r = await this.engine(shown, index, {
          lock: cached.lock,
          ...(cached.params ? { lockParams: cached.params } : {}),
          params,
          values,
          strict: this.o.cache.strict,
          maxSteps,
          credential,
        });
        if (r.passed) {
          log(r.healed ? 'healed' : 'replay', 'passed', {
            actions: r.actions,
            ...(r.healed
              ? { reason: 'the page differed from the recording; the engine finished the step' }
              : {}),
          });
          return;
        }
        if (this.o.cache.strict) {
          log('replay', 'failed', { reason: r.error });
          throw new AgentError(
            `Recording for "${shown}" no longer replays (${r.error}); run without --strict-cache to record it again`,
            'REPLAY_STALE',
          );
        }
        note = `a recorded replay stopped (${String(r.error).slice(0, 160)}); reach the goal from the page as it is now`;
      } else if (cached?.version === 1) {
        const r = await replay(this.o.page, cached.actions, params);
        if (r.ran === cached.actions.length)
          return log('replay', 'passed', { actions: cached.actions.map(describe) });
        if (this.o.cache.strict) {
          log('replay', 'failed', { reason: r.error });
          throw new AgentError(
            `Recording for "${shown}" no longer matches the page (${r.error}); run without --strict-cache to heal it`,
            'REPLAY_STALE',
          );
        }
        note = `a recorded replay stopped: ${r.error}`;
        if (this.o.loop === 'snapshot') {
          const done = cached.actions.slice(0, r.ran).map((x) => ({
            ...x,
            ...(x.text !== undefined ? { text: instantiate(x.text, params) } : {}),
            ...(x.url !== undefined ? { url: instantiate(x.url, params) } : {}),
          }));
          const actions = await this.live(shown, done, note, log, true, params, maxSteps);
          record([...done, ...actions]);
          return;
        }
      } else if (this.o.cache.strict) {
        log('replay', 'failed', { reason: 'no recording' });
        throw new AgentError(
          `No recording for "${shown}"; run it once without --strict-cache and commit the cache`,
          'REPLAY_STALE',
        );
      }
    }
    if (this.o.loop === 'snapshot') {
      const actions = await this.live(shown, [], note, log, !!code, params, maxSteps);
      if (!code) record(actions);
      return;
    }
    const how = code || note ? 'healed' : 'agent';
    const r = await this.engine(shown, index, { note, params, values, maxSteps, credential });
    if (!r.passed) {
      log(how, 'failed', { reason: r.error, actions: r.actions });
      throw new AgentError(`agent.act could not reach "${shown}": ${r.error}`, 'ACT_FAILED');
    }
    log(how, 'passed', { actions: r.actions, ...(note ? { reason: note } : {}) });
    if (!code)
      this.o.cache.stage(this.o.testId, index, {
        version: 2,
        goal,
        ...(await recordAct(r.runDir, this.o.model.ask, params)),
      });
  }

  private credentialNamed(name: string) {
    if (!this.o.credentialFor)
      throw new AgentError(
        `agent.act: no credential source for "${name}" (set QA_CREDENTIALS_FILE)`,
        'ACT_FAILED',
      );
    return this.o.credentialFor(name);
  }

  /** One act step on the engine's actor (src/project/engine-act.ts), its run kept under the test's results. */
  private engine(
    goal: string,
    index: number,
    o: {
      note?: string;
      lock?: unknown;
      lockParams?: string[];
      params: Record<string, string>;
      values?: Record<string, string>;
      strict?: boolean;
      maxSteps: number;
      credential?: { name: string; username: string; password: string };
    },
  ) {
    return engineAct({
      page: this.o.page,
      ask: this.o.model.ask,
      usage: () => this.o.model.usage() as any,
      out: join(this.o.out, `act-${index + 1}${o.lock ? '-replay' : ''}`),
      goal,
      ...(o.note ? { note: o.note } : {}),
      maxSteps: o.maxSteps,
      capUsd: this.o.capUsd ?? 1,
      ...(o.lock ? { lock: o.lock } : {}),
      ...(o.lockParams ? { lockParams: o.lockParams } : {}),
      params: o.params,
      ...(o.values && Object.keys(o.values).length ? { values: o.values } : {}),
      ...(o.strict ? { strict: true } : {}),
      ...(o.credential ? { credential: o.credential } : {}),
      ...(this.o.signal ? { signal: this.o.signal } : {}),
    });
  }

  private async live(
    goal: string,
    done: any[],
    note: string | undefined,
    log: (how: any, s: any, x?: any) => void,
    healed: boolean,
    params: Record<string, string>,
    maxSteps = MAX_ACT_STEPS,
  ) {
    try {
      const actions = await actLive(
        this.o.page,
        this.o.model.ask,
        goal,
        done,
        note,
        params,
        maxSteps,
      );
      log(healed ? 'healed' : 'agent', 'passed', {
        actions: actions.map(describe),
        ...(note ? { reason: note } : {}),
      });
      return actions;
    } catch (e) {
      log(healed ? 'healed' : 'agent', 'failed', {
        reason: String(e),
        actions: e instanceof ActError ? e.actions.map(describe) : [],
      });
      throw e instanceof ActError ? new AgentError(e.message, 'ACT_FAILED') : e;
    }
  }

  private async look(): Promise<{ input: any; image: { id: string; path: string } }> {
    await mkdir(join(this.o.out, 'proof'), { recursive: true });
    const path = join(this.o.out, 'proof', `${++this.shot}.png`);
    await quiet(this.o.page);
    await this.o.page.screenshot({ path });
    return {
      input: {
        url: this.o.page.url(),
        title: await this.o.page.title(),
        snapshot: await snapshot(this.o.page),
      },
      image: { id: 'screen', path },
    };
  }

  private async judge(claim: string) {
    const { input, image } = await this.look();
    return { ...(await judgeClaim(this.o.model.ask, claim, input, image)), proof: image.path };
  }

  /** Decide a claim about the page now; fails the test unless the page shows it is true. */
  async assert(claim: string): Promise<void> {
    const t0 = Date.now();
    let r = await this.judge(claim);
    // A page still rendering can show the moment before the change: one more look a second later decides. A page the
    // judge sees loading is looked at again until it settles or the test's expect timeout passes, as expect waits (at
    // most four more looks); content still loading then is content that did not arrive, so the claim fails.
    const deadline = t0 + Math.max(this.o.assertWaitMs ?? 5000, 1000);
    for (
      let tries = 0;
      r.verdict !== 'passed' && tries < 4 && (tries === 0 || (r.loading && Date.now() < deadline));
      tries++
    ) {
      await this.o.page.waitForTimeout(1000);
      r = await this.judge(claim);
    }
    if (r.verdict !== 'passed' && r.loading)
      r = {
        ...r,
        verdict: 'failed',
        reason: `still loading after ${Math.round((Date.now() - t0) / 1000)} s: ${r.reason}`,
      };
    this.o.log.push({
      kind: 'assert',
      text: claim,
      status: r.verdict === 'passed' ? 'passed' : 'failed',
      reason: `${r.reason} (${r.evidence})`,
      proof: r.proof,
      ms: Date.now() - t0,
    });
    if (r.verdict !== 'passed')
      throw new AgentError(
        `agent.assert("${claim}") ${r.verdict}: ${r.reason}`,
        r.verdict === 'failed' ? 'ASSERT_FAILED' : 'ASSERT_BLOCKED',
      );
    checkPassed();
  }

  /** Repeat an assert until it holds (default 30 s, a look every 2 s). */
  async waitFor(claim: string, o: { timeout?: number; interval?: number } = {}): Promise<void> {
    const t0 = Date.now(),
      end = t0 + (o.timeout ?? 30000);
    let last = '';
    for (;;) {
      const r = await this.judge(claim);
      last = r.reason;
      if (r.verdict === 'passed') {
        this.o.log.push({
          kind: 'waitFor',
          text: claim,
          status: 'passed',
          reason: r.reason,
          proof: r.proof,
          ms: Date.now() - t0,
        });
        checkPassed();
        return;
      }
      if (Date.now() + (o.interval ?? 2000) > end) break;
      await this.o.page.waitForTimeout(o.interval ?? 2000);
    }
    this.o.log.push({
      kind: 'waitFor',
      text: claim,
      status: 'failed',
      reason: last,
      ms: Date.now() - t0,
    });
    throw new AgentError(`agent.waitFor("${claim}") timed out: ${last}`, 'WAIT_TIMEOUT');
  }

  /** Read a value from the page: a string, or what `schema` (zod) describes. */
  async extract<T = string>(what: string, schema?: z.ZodType<T>): Promise<T> {
    const t0 = Date.now();
    const shape = z.object({
      found: z.boolean(),
      value: (schema ?? z.string()) as z.ZodTypeAny,
      reason: z.string(),
    });
    const { input, image } = await this.look();
    const r = shape.parse(
      await this.o.model.ask(
        EXTRACT,
        { what, ...input, responseSchema: zodToJsonSchema(shape) },
        'agent-extract',
        [image],
      ),
    );
    this.o.log.push({
      kind: 'extract',
      text: what,
      status: r.found ? 'passed' : 'failed',
      reason: r.found ? JSON.stringify(r.value) : r.reason,
      proof: image.path,
      ms: Date.now() - t0,
    });
    if (!r.found) throw new AgentError(`agent.extract("${what}"): ${r.reason}`, 'EXTRACT_FAILED');
    return r.value as T;
  }
}
