import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runV12 } from '../src/run.js';
import { resolveSignature } from '../src/warm/core.js';
import { compileWarmLockV12 as compileWarmLock } from '../src/warm/lock.js'; // what the V12 CLI compiles with
import { shop, scenario, scriptedAsk, withFinish, type ShopConfig } from './helpers/v12-shop.js';
import type { Ask } from '../src/model/ask.js';

/** Warm asks: the verifier is scripted exactly like cold; any controller decision
 * is either forbidden (pure replay) or scripted for the fallback step. */
function warmAsk(log: string[], fallback?: (input: any) => any): Ask {
  const verify = scriptedAsk(log);
  return async (prompt, input, purpose, images) => {
    if (purpose === 'warm-compile')
      return {
        steps: input.steps.map((s: any) => ({
          id: s.id,
          selection:
            s.intent?.description === 'Open first result'
              ? 'position'
              : s.action === 'press' || s.action === 'scroll'
                ? 'not-applicable'
                : 'identity',
          optional: false,
          reason: 'scripted',
        })),
      };
    if (purpose === 'decide' || purpose === 'recover') {
      log.push(purpose);
      if (!fallback)
        throw Error(
          'Pure warm replay must not consult the controller: ' +
            JSON.stringify(input.warmStep?.id ?? input.feedback),
        );
      return fallback(input);
    }
    return verify(prompt, input, purpose, images);
  };
}
async function withShop(fn: (url: string, config: ShopConfig) => Promise<void>) {
  const config: ShopConfig = { price: '$317' };
  const server = shop(() => config);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  try {
    await fn(`http://127.0.0.1:${(server.address() as any).port}/`, config);
  } finally {
    server.close();
  }
}
const base = {
  scenario,
  browser: { headless: true, deviceScaleFactor: 1 },
  recordVideo: false,
  timeoutMs: 120000,
};

test('warm: compile from a passed cold run, replay with zero controller calls, fresh values, strict/adaptive UI change policy', async () => {
  await withShop(async (url, config) => {
    const dir = await mkdtemp(join(tmpdir(), 'v12-warm-'));
    const coldLog: string[] = [];
    const cold = await runV12(
      { url, ...base },
      {
        out: join(dir, 'cold'),
        ask: withFinish(scriptedAsk(coldLog)),
        usage: () => ({ calls: coldLog.length }),
      },
    );
    assert.equal(cold.result.status, 'passed');
    const trace = JSON.parse(await readFile(join(dir, 'cold', 'trace.json'), 'utf8'));
    assert.ok(
      trace
        .filter((t: any) => t.op === 'act')
        .every((t: any) => t.target || t.action.ref === undefined || t.action.ref === null),
      'cold actions carry element signatures',
    );
    const compileLog: string[] = [];
    const lock = await compileWarmLock(join(dir, 'cold'), warmAsk(compileLog));
    assert.equal(
      lock.steps.length,
      trace.filter((t: any) => t.op === 'act' && t.status !== 'failed').length +
        cold.result.captures.length,
    );
    assert.equal(lock.steps.find((s: any) => s.id === 'a3')?.kind, 'act');
    const open = lock.steps.find(
      (s: any) => s.kind === 'act' && s.intent?.description === 'Open first result',
    ) as any;
    assert.equal(open.selection, 'position');
    assert.ok(open.target.structureKey.startsWith('a|link'));

    // 1. Pure replay: no decide calls at all; only verifier + consistency.
    const warmLog: string[] = [];
    const warm = await runV12(
      { url, ...base },
      {
        out: join(dir, 'warm'),
        ask: warmAsk(warmLog),
        usage: () => ({ calls: warmLog.length }),
        warm: lock,
        policy: 'strict',
      },
    );
    assert.equal(
      warm.result.status,
      'passed',
      JSON.stringify(
        { c: warm.result.category, e: warm.result.error, w: warm.result.warm },
        null,
        1,
      ),
    );
    assert.equal(warm.result.warm?.completed, true);
    assert.equal(warm.result.warm?.fallbacks.length, 0);
    assert.ok(!warmLog.includes('decide'), 'no controller decision in pure replay');
    assert.ok(warm.result.calls <= 4, 'warm used only verification calls: ' + warm.result.calls);
    assert.equal(warm.result.captures.find((c: any) => c.name === 'productPrice')?.value, '$317');

    // 2. Values are read fresh: a changed price fails as an assertion mismatch, the lock cannot carry the old value.
    config.price = '$299';
    const reproLog: string[] = [];
    const wrong = await runV12(
      { url, ...base },
      {
        out: join(dir, 'warm-wrong'),
        ask: warmAsk(reproLog, (i: any) => {
          assert.equal(
            i.feedback?.operation,
            'reproduce-mismatch',
            'the only controller turn is the reproduction request',
          );
          return {
            state: {
              page: 'p',
              subject: 's',
              phase: 'reproduce',
              previousActionEffect: 'confirmed',
              effectEvidence: 'e',
            },
            goal: {
              requirementIds: ['product_match'],
              goal: 'g',
              progress: 'advanced',
              evidence: 'e',
            },
            next: { type: 'finish' },
          };
        }),
        usage: () => ({ calls: 0 }),
        warm: lock,
        policy: 'adaptive',
      },
    );
    assert.equal(wrong.result.status, 'failed');
    assert.equal(
      wrong.result.category,
      'assertion_failure',
      'a reproduced mismatch is still a bug',
    );
    assert.equal(reproLog.filter((p) => p === 'decide').length, 1);
    config.price = '$317';

    // 3. The search box is replaced: strict fails as ui_change_failure, adaptive routes through the controller once per unresolved step and passes with a warning.
    config.searchLabel = 'Find items';
    config.searchName = 'query';
    const fallback = (input: any) => {
      const step = input.warmStep;
      const box = input.observation.elements.find((e: any) => e.name === 'Find items');
      const state = {
          page: input.observation.title,
          subject: 't',
          phase: 't',
          previousActionEffect: 'confirmed',
          effectEvidence: 's',
        },
        goal = { requirementIds: ['search'], goal: 'g', progress: 'advanced', evidence: 'e' };
      const uiChange = 'Search field renamed from Search products to Find items';
      if (step.action.type === 'fill')
        return {
          state,
          goal,
          stepStatus: 'done',
          uiChange,
          next: {
            type: 'act',
            browser: { type: 'fill', ref: box.ref, text: 'desk' },
            requirements: ['search'],
            fact: {
              description: 'Type desk',
              target: 'search',
              value: 'desk',
              expectedEffect: 'typed',
            },
          },
        };
      return {
        state,
        goal,
        stepStatus: 'done',
        uiChange,
        next: {
          type: 'act',
          browser: { type: 'press', ref: box.ref, key: 'Enter' },
          requirements: ['search'],
          fact: { description: 'Submit', target: 'search', value: null, expectedEffect: 'results' },
          checkpoint: true,
        },
      };
    };
    const strict = await runV12(
      { url, ...base },
      {
        out: join(dir, 'warm-strict'),
        ask: warmAsk([], fallback),
        usage: () => ({ calls: 0 }),
        warm: lock,
        policy: 'strict',
      },
    );
    assert.equal(strict.result.status, 'failed');
    assert.equal(strict.result.category, 'ui_change_failure');
    assert.match(strict.result.error ?? '', /renamed/);
    const adaptiveLog: string[] = [];
    const adaptive = await runV12(
      { url, ...base },
      {
        out: join(dir, 'warm-adaptive'),
        ask: warmAsk(adaptiveLog, fallback),
        usage: () => ({ calls: 0 }),
        warm: lock,
        policy: 'adaptive',
      },
    );
    assert.equal(
      adaptive.result.status,
      'passed',
      JSON.stringify(
        { c: adaptive.result.category, e: adaptive.result.error, w: adaptive.result.warm },
        null,
        1,
      ),
    );
    assert.equal(adaptive.result.warm?.uiWarnings.length, 1);
    assert.ok((adaptive.result.warm?.fallbacks.length ?? 0) >= 1);
    assert.equal(adaptive.result.warm?.completed, true);
    assert.ok(
      adaptiveLog.filter((p) => p === 'decide').length <= 2,
      'fallback consulted the controller only for the unresolved steps',
    );
  });
});

test('warm resolver: identity vs position matching, ambiguity and occlusion', () => {
  const el = (ref: string, text: string, ordinal: number, extra: any = {}) => ({
    ref,
    tag: 'a',
    role: 'link',
    name: '',
    text,
    box: { x: 0, y: 0, width: 10, height: 10 },
    inViewport: true,
    interactive: true,
    href: 'http://x/p/' + ref,
    landmark: 'main',
    sig: { classes: ['card-link'] },
    ordinal,
    ...extra,
  });
  const index = [
    el('e1', 'Alpha desk', 0),
    el('e2', 'Beta desk', 1),
    el('e3', 'Alpha desk', 2, {
      landmark: 'footer',
      sig: { classes: ['footer-link'] },
      ordinal: 0,
    }),
  ];
  const saved = {
    tag: 'a',
    role: 'link',
    name: '',
    text: 'Beta desk',
    href: 'http://old/p/e2',
    landmark: 'main',
    sig: { classes: ['card-link'] },
    ordinal: 1,
    structureKey: 'a|link|card-link|main|',
  };
  const byIdentity = resolveSignature(index as any, saved as any, 'identity');
  assert.equal(byIdentity.status, 'unique');
  assert.equal((byIdentity as any).element.ref, 'e2');
  const first = { ...saved, text: 'Gamma desk', ordinal: 0 };
  const byPosition = resolveSignature(index as any, first as any, 'position');
  assert.equal(byPosition.status, 'unique');
  assert.equal(
    (byPosition as any).element.ref,
    'e1',
    'position ignores historical text and takes the same ordinal',
  );
  const dup = resolveSignature(
    index as any,
    { ...saved, text: 'Alpha desk', ordinal: 5, sig: {}, landmark: 'nowhere' } as any,
    'identity',
  );
  assert.equal(dup.status, 'ambiguous');
  const tie = resolveSignature(
    index as any,
    {
      ...saved,
      text: 'Alpha desk',
      ordinal: 0,
      sig: {},
      landmark: 'footer',
      structureKey: 'a|link|footer-link|footer|',
    } as any,
    'identity',
  );
  assert.equal(tie.status, 'unique');
  assert.equal((tie as any).element.ref, 'e3', 'identity ties break by landmark');
  const covered = resolveSignature(
    [el('e9', 'Beta desk', 1, { occluded: true })] as any,
    saved as any,
    'identity',
  );
  assert.equal(covered.status, 'blocked');
  assert.equal(resolveSignature([] as any, saved as any, 'identity').status, 'missing');
});
