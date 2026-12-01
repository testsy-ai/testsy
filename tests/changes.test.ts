import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pageChanges, urlChanges } from '../src/evidence/changes.js';
import { runV12 } from '../src/run.js';
import { compileWarmLockV12 as compileWarmLock } from '../src/warm/lock.js'; // what the V12 CLI compiles with
import { shop, scenario, scriptedAsk, withFinish, type ShopConfig } from './helpers/v12-shop.js';
import type { Ask } from '../src/model/ask.js';

const el = (ref: string, text: string, extra: any = {}) => ({
  ref,
  tag: 'input',
  role: 'checkbox',
  name: text,
  text: '',
  box: { x: 0, y: 0, width: 1, height: 1 },
  inViewport: true,
  interactive: true,
  ...extra,
});

test('change report: URL parameters, target state after the action, appeared/disappeared/state-changed controls', () => {
  const u = urlChanges(
    'https://s.test/results?q=desk&page=1',
    'https://s.test/results?q=desk&page=2&filter=fc%3D2',
  );
  assert.deepEqual(u, { added: ['filter=fc=2'], removed: [], changed: ['page: 1 → 2'] });
  assert.equal(urlChanges('https://s.test/a?x=1', 'https://s.test/a?x=1'), undefined);
  const before = [el('e1', 'Free cancellation'), el('e2', 'Very good: 8+')];
  const after = [
    el('e7', 'Free cancellation', { state: ['checked'] }),
    el('e8', 'Very good: 8+'),
    { ...el('e9', 'Remove filter: Free cancellation'), tag: 'button', role: null },
  ];
  const c = pageChanges(
    before as any,
    after as any,
    'https://s.test/r?q=1',
    'https://s.test/r?q=1&nflt=fc',
    before[0] as any,
  );
  assert.deepEqual(
    c.target,
    { found: true, state: ['checked'] },
    'acted-on control found by identity even though its ref changed',
  );
  assert.deepEqual(c.url?.added, ['nflt=fc']);
  assert.ok(c.stateChanged.some((x) => x.includes('Free cancellation') && x.includes('checked')));
  assert.ok(c.appeared.some((x) => x.includes('Remove filter')));
  const nav = pageChanges(before as any, [] as any, 'https://s.test/r', 'https://s.test/p/1');
  assert.ok(
    nav.url?.path && nav.note && nav.appeared.length === 0,
    'navigation is reported as a page change, not a list of diffs',
  );
});

test('action feedback carries the change report to the controller', async () => {
  const server = shop('$317');
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as any).port,
    out = join(await mkdtemp(join(tmpdir(), 'v12-chg-')), 'run');
  const inner = withFinish(scriptedAsk([]));
  const fb: any[] = [];
  const ask: Ask = async (p, i, purpose, images) => {
    if (purpose === 'decide' && i.feedback) fb.push(i.feedback);
    return inner(p, i, purpose, images);
  };
  try {
    const { result } = await runV12(
      {
        url: `http://127.0.0.1:${port}/`,
        scenario,
        browser: { headless: true, deviceScaleFactor: 1 },
        recordVideo: false,
        timeoutMs: 120000,
      },
      { out, ask, usage: () => ({ calls: 0 }) },
    );
    assert.equal(result.status, 'passed', result.error ?? '');
    const withChanges = fb.filter((f) => f.changes);
    assert.ok(withChanges.length >= 1, 'action/batch feedback includes changes');
    assert.ok(
      withChanges.some((f) => f.changes.url?.path || f.changes.url?.added?.length),
      'a navigation or URL change is reported',
    );
  } finally {
    server.close();
  }
});

test('warm re-try: once the fallback controller has revealed the saved control, the engine replays the saved step itself', async () => {
  const config: ShopConfig = { price: '$317' };
  const server = shop(() => config);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const url = `http://127.0.0.1:${(server.address() as any).port}/`,
    dir = await mkdtemp(join(tmpdir(), 'v12-retry-'));
  const base = {
    scenario,
    browser: { headless: true, deviceScaleFactor: 1 },
    recordVideo: false,
    timeoutMs: 120000,
  };
  const verify = scriptedAsk([]);
  let decides = 0;
  const ask =
    (fallback?: (i: any) => any): Ask =>
    async (p, i, purpose, images) => {
      if (purpose === 'warm-compile')
        return {
          steps: i.steps.map((s: any) => ({
            id: s.id,
            selection:
              s.intent?.description === 'Open first result'
                ? 'position'
                : s.action === 'press'
                  ? 'not-applicable'
                  : 'identity',
            optional: false,
            reason: 'scripted',
          })),
        };
      if (purpose === 'decide' || purpose === 'recover') {
        decides++;
        if (!fallback) throw Error('no controller expected');
        return fallback(i);
      }
      return verify(p, i, purpose, images);
    };
  try {
    const cold = await runV12(
      { url, ...base },
      { out: join(dir, 'cold'), ask: withFinish(scriptedAsk([])), usage: () => ({ calls: 0 }) },
    );
    assert.equal(cold.result.status, 'passed');
    const lock = await compileWarmLock(join(dir, 'cold'), ask());
    config.collapsedHelp = true; // the footer links are now behind a "Show help links" button
    const reveal = (i: any) => {
      const b = i.observation.elements.find((e: any) => e.text === 'Show help links');
      assert.ok(b, 'reveal control listed');
      return {
        state: {
          page: 'p',
          subject: 's',
          phase: 'p',
          previousActionEffect: 'confirmed',
          effectEvidence: 'help links collapsed',
        },
        goal: { requirementIds: ['returns'], goal: 'g', progress: 'advanced', evidence: 'e' },
        stepStatus: 'in-progress',
        uiChange: 'Help links are collapsed behind a button',
        next: {
          type: 'act',
          browser: { type: 'click', ref: b.ref },
          requirements: ['returns'],
          fact: {
            description: 'Reveal help links',
            target: 'Show help links',
            value: null,
            expectedEffect: 'links visible',
          },
        },
      };
    };
    const warm = await runV12(
      { url, ...base },
      {
        out: join(dir, 'warm'),
        ask: ask(reveal),
        usage: () => ({ calls: 0 }),
        warm: lock,
        policy: 'adaptive',
      },
    );
    assert.equal(
      warm.result.status,
      'passed',
      JSON.stringify({ c: warm.result.category, e: warm.result.error, w: warm.result.warm }),
    );
    assert.equal(
      decides,
      1,
      'one controller decision (reveal), then the engine replayed the saved click',
    );
    assert.ok(warm.result.warm?.fallbacks.some((f: any) => f.reason === 'retry-replayed'));
    assert.equal(warm.result.warm?.completed, true);
  } finally {
    server.close();
  }
});
