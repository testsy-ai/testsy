import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runV12 } from '../src/run.js';
import { recommendMode } from '../src/warm/core.js';
import { compileWarmLockV12 as compileWarmLock } from '../src/warm/lock.js'; // what the V12 CLI compiles with
import { firstStage, afterStage, newPolicy, withCompiledMode } from '../src/cli/auto-policy.js';
import { shop, scenario, scriptedAsk, withFinish } from './helpers/v12-shop.js';
import type { Ask } from '../src/model/ask.js';

const base = {
  scenario,
  browser: { headless: true, deviceScaleFactor: 1 },
  recordVideo: false,
  timeoutMs: 120000,
};
function warmAsk(log: string[], fallback?: (input: any) => any): Ask {
  const verify = scriptedAsk(log);
  return async (prompt, input, purpose, images) => {
    if (purpose === 'warm-compile')
      return {
        steps: input.steps.map((s: any) => ({
          id: s.id,
          selection:
            s.intent?.description === 'Open first result'
              ? 'choice'
              : s.action === 'press' || s.action === 'scroll'
                ? 'not-applicable'
                : 'identity',
          optional: false,
          reason: 'scripted',
        })),
      };
    if (purpose === 'decide' || purpose === 'recover') {
      log.push(purpose);
      if (!fallback) throw Error('controller not expected: ' + JSON.stringify(input.warmStep?.id));
      return fallback(input);
    }
    return verify(prompt, input, purpose, images);
  };
}

test('guided warm re-decides choice steps with the controller; regular warm replays them as position picks', async () => {
  const server = shop('$317');
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const url = `http://127.0.0.1:${(server.address() as any).port}/`,
    dir = await mkdtemp(join(tmpdir(), 'v12-guided-'));
  try {
    const cold = await runV12(
      { url, ...base },
      { out: join(dir, 'cold'), ask: withFinish(scriptedAsk([])), usage: () => ({ calls: 0 }) },
    );
    assert.equal(cold.result.status, 'passed');
    const lock = await compileWarmLock(join(dir, 'cold'), warmAsk([]));
    const choice = lock.steps.find((s: any) => s.kind === 'act' && s.selection === 'choice') as any;
    assert.ok(choice, 'compile marks the qualifying pick as a choice');
    // regular (adaptive) warm: the choice replays like a position pick, no controller call
    const regular = await runV12(
      { url, ...base },
      {
        out: join(dir, 'warm'),
        ask: warmAsk([]),
        usage: () => ({ calls: 0 }),
        warm: lock,
        policy: 'adaptive',
      },
    );
    assert.equal(regular.result.status, 'passed', regular.result.error ?? '');
    // guided warm: the choice is handed to the controller with the route guide; everything else replays
    const seen: any[] = [];
    const fallback = (input: any) => {
      seen.push(input.warmStep);
      const link = input.observation.elements.find((e: any) => e.text === 'LAGKAPTEN / ALEX');
      const state = {
          page: 'Results',
          subject: 'desk',
          phase: 'choose',
          previousActionEffect: 'confirmed',
          effectEvidence: 'results listed',
        },
        goal = {
          requirementIds: ['open'],
          goal: 'open a qualifying result',
          progress: 'advanced',
          evidence: 'first qualifying card',
        };
      return {
        state,
        goal,
        stepStatus: 'done',
        uiChange: null,
        next: {
          type: 'act',
          browser: { type: 'click', ref: link.ref },
          requirements: ['open'],
          fact: {
            description: 'Open first result',
            target: 'result link',
            value: null,
            expectedEffect: 'product page',
          },
          checkpoint: true,
        },
      };
    };
    const log: string[] = [];
    const guided = await runV12(
      { url, ...base },
      {
        out: join(dir, 'guided'),
        ask: warmAsk(log, fallback),
        usage: () => ({ calls: 0 }),
        warm: lock,
        policy: 'guided',
      },
    );
    assert.equal(
      guided.result.status,
      'passed',
      JSON.stringify({ c: guided.result.category, e: guided.result.error, w: guided.result.warm }),
    );
    assert.equal(
      log.filter((p) => p === 'decide').length,
      1,
      'controller consulted once, only for the choice',
    );
    assert.equal(seen[0].unresolved.reason, 'choice-redecide');
    assert.ok(
      seen[0].routeGuide.some((l: string) => l.startsWith('CURRENT') && l.includes('[choice]')),
    );
    assert.equal(guided.result.warm?.completed, true);
    assert.equal(guided.result.warm?.policy, 'guided');
    // compile-time decision: a lock with a choice step runs guided; without one it runs regular warm
    assert.equal(recommendMode(lock).mode, 'guided');
    const noChoice = {
      ...lock,
      steps: lock.steps.map((st: any) =>
        st.selection === 'choice' ? { ...st, selection: 'position' } : st,
      ),
    };
    assert.equal(recommendMode(noChoice as any).mode, 'warm');
    const visionHeavy = {
      ...lock,
      steps: lock.steps
        .filter((st: any) => st.kind !== 'act')
        .concat(lock.steps.filter((st: any) => st.kind === 'act').slice(0, 1)),
      compile: {
        ...lock.compile,
        skipped: [
          { id: 'a9', reason: 'coordinate/keyboard vision action is not replayable' },
          { id: 'a10', reason: 'coordinate/keyboard vision action is not replayable' },
        ],
      },
    };
    assert.equal(recommendMode(visionHeavy as any).mode, 'cold-only');
  } finally {
    server.close();
  }
});

test('run policy: mode decided at compile; replay failure completes the QA cold; two in a row demote to cold-only; mismatches never retried', () => {
  let p = newPolicy();
  assert.equal(firstStage(p), 'cold');
  let s = afterStage('cold', { status: 'passed', category: 'accepted' }, p);
  assert.equal(s.compileLock, true);
  assert.equal(s.next, null);
  p = withCompiledMode(p, 'x/warm-lock.json', { mode: 'guided', reason: 'r', stats: {} });
  assert.equal(firstStage(p), 'guided');
  assert.equal(
    afterStage('cold', { status: 'passed', category: 'accepted' }, p).compileLock,
    false,
    'lock compiled once',
  );
  s = afterStage('guided', { status: 'passed', category: 'accepted' }, p);
  assert.equal(s.next, null);
  s = afterStage('guided', { status: 'failed', category: 'assertion_failure' }, p);
  assert.equal(s.next, null, 'a real mismatch is the result, never retried');
  const f1 = afterStage('guided', { status: 'failed', category: 'engine_failure' }, p);
  assert.equal(f1.next, 'cold', 'QA completed cold this run');
  assert.equal(f1.policy.mode, 'guided', 'one flake does not demote');
  const f2 = afterStage('guided', { status: 'failed', category: 'ui_change_failure' }, f1.policy);
  assert.equal(f2.policy.mode, 'cold-only');
  assert.equal(firstStage(f2.policy), 'cold');
  const ok = afterStage('guided', { status: 'passed', category: 'accepted' }, f1.policy);
  assert.equal(ok.policy.consecutiveReplayFailures, 0, 'a pass resets the strike count');
  const w = withCompiledMode(newPolicy(), 'l', { mode: 'warm', reason: 'r', stats: {} });
  assert.equal(firstStage(w), 'warm');
  assert.equal(
    afterStage('warm', { status: 'failed', category: 'engine_failure' }, w).next,
    'cold',
    'no trial of other warm modes at run time',
  );
  const c = withCompiledMode(newPolicy(), 'l', { mode: 'cold-only', reason: 'r', stats: {} });
  assert.equal(firstStage(c), 'cold');
});

test('warm fallback resync: acting on the saved element completes the identity step even when reported in-progress', async () => {
  const { fallbackHitsSavedElement } = await import('../src/warm/core.js');
  const target = {
    tag: 'span',
    role: 'checkbox',
    name: 'Tuesday, 17 November 2026',
    text: '17',
    sig: {},
    ordinal: 41,
    structureKey: 'k',
  };
  const step: any = {
    id: 'a5',
    kind: 'act',
    action: { type: 'click', ref: 'e1' },
    intent: {},
    requirements: [],
    checkpoint: false,
    target,
    selection: 'identity',
    optional: false,
    reason: '',
    expect: { navigated: false, urlAfterPath: null },
  };
  const el: any = {
    ref: 'e9',
    tag: 'span',
    role: 'checkbox',
    name: 'Tuesday,  17 November 2026',
    text: '17',
    box: { x: 0, y: 0, width: 1, height: 1 },
    inViewport: true,
    interactive: true,
  };
  assert.equal(fallbackHitsSavedElement(step, el, { type: 'click', ref: 'e9' }), true);
  assert.equal(
    fallbackHitsSavedElement(
      step,
      { ...el, name: 'Friday, 20 November 2026', text: '20' },
      { type: 'click', ref: 'e9' },
    ),
    false,
    'a different day is a different element',
  );
  assert.equal(
    fallbackHitsSavedElement({ ...step, selection: 'choice' }, el, { type: 'click', ref: 'e9' }),
    false,
    'choices are re-decided, never resynced by identity',
  );
  assert.equal(fallbackHitsSavedElement(step, el, { type: 'hover', ref: 'e9' }), false);
});

test('controller memory is journal only; old journal requests still parse, removed options are rejected', async () => {
  const { v12Request } = await import('../src/run.js');
  const base = {
    url: 'https://example.test/',
    scenario: 'x',
    browser: { headless: true, deviceScaleFactor: 1 },
  };
  assert.ok(v12Request.safeParse(base).success);
  assert.ok(
    v12Request.safeParse({ ...base, controllerMemory: 'journal' }).success,
    'saved journal requests keep working',
  );
  for (const removed of [
    { controllerMemory: 'stateless' },
    { controllerMemory: 'conversation' },
    { fastTargeting: 'jev' },
  ])
    assert.equal(
      v12Request.safeParse({ ...base, ...removed }).success,
      false,
      JSON.stringify(removed),
    );
});
