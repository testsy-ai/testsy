/**
 * Warm runs: params replay with this run's values; a step is recorded once a later check confirms it; a replay that
 * stops names why; tests run side by side; a plain-words test runs cold, records its warm lock, then replays it.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { resolveConfig } from '../src/project/config.js';
import { collectTests, findTestFiles } from '../src/project/load.js';
import { runTests } from '../src/project/runner.js';
import { templatize, instantiate } from '../src/project/cache.js';
import { stopReason } from '../src/project/agent-act.js';
import { project, serveTodo, todoModel } from './helpers/project-app.js';
import { portableLock, placedLock } from '../src/project/plain.js';

test('warm: params are recorded as placeholders and replayed with the next value', () => {
  assert.equal(templatize('qa+k3x9@example.com', { email: 'qa+k3x9@example.com' }), '{{email}}');
  assert.equal(templatize('Hello Ann, Ann', { who: 'Ann', x: '' }), 'Hello {{who}}, {{who}}');
  assert.equal(instantiate('{{email}}', { email: 'b@x.test' }), 'b@x.test');
  assert.throws(() => instantiate('{{email}}', {}), /param-missing/);
  assert.equal(
    stopReason(Error('locator.click: Timeout 3000ms exceeded.\n  - waiting for getByRole(...)')),
    'target-not-found',
  );
  assert.equal(
    stopReason(Error('strict mode violation: getByRole resolved to 2 elements')),
    'target-ambiguous',
  );
  assert.equal(stopReason(Error('element is not enabled')), 'target-not-actionable');
});

const FILES = {
  'tests/todo.testsy.ts': `import { test } from 'TESTSY_API';
test('adds a named todo', async ({ page, agent, expect }) => {
  await page.goto('/');
  await agent.act('add a todo called {name}', { params: { name: process.env.TODO_NAME ?? 'Buy milk' } });
  await expect(page.getByTestId('todo-item')).toHaveText(process.env.TODO_NAME ?? 'Buy milk');
});
test('confirmed before a later failure', async ({ page, agent, expect }) => {
  await page.goto('/');
  await agent.act('add a todo called Buy milk');
  await expect(page.getByTestId('count')).toHaveText('1 item left');
  await expect(page.getByTestId('count')).toHaveText('9 items left', { timeout: 200 });
});
test('a third test', async ({ page, expect }) => {
  await page.goto('/');
  await expect(page.getByRole('heading')).toHaveText('Todos');
});
`,
};

test('warm: params replay, record on a confirming check, named replay stops, workers', async () => {
  const app = await serveTodo();
  try {
    const root = await project(FILES);
    const config = resolveConfig({ baseURL: app.url, expectTimeout: 2000 }, root, null, {});
    const tests = await collectTests(findTestFiles(config.testDir), root);
    process.env.TODO_NAME = 'Buy milk';
    const r1 = await runTests(tests, config, {
      actLoop: 'snapshot',
      ask: todoModel().ask,
      workers: 2,
    });
    assert.deepEqual(
      r1.map((r) => r.title),
      ['adds a named todo', 'confirmed before a later failure', 'a third test'],
      'results keep the file order',
    );
    assert.deepEqual(
      r1.map((r) => r.status),
      ['passed', 'failed', 'passed'],
    );
    const named = JSON.parse(readFileSync(r1[0].cacheWritten[0], 'utf8'));
    assert.equal(named.actions[0].text, '{{name}}');
    assert.equal(
      r1[1].cacheWritten.length,
      1,
      'the act was confirmed by the passing expect after it, so the failing test still records it',
    );

    // Next run, another value: the recording replays with it and no act call is made.
    process.env.TODO_NAME = 'Walk the dog';
    const m2 = todoModel();
    const [r2] = await runTests(tests.slice(0, 1), config, { actLoop: 'snapshot', ask: m2.ask });
    assert.equal(r2.status, 'passed', r2.error);
    assert.equal(r2.steps[0].how, 'replay');
    assert.equal(m2.calls['agent-act'], undefined);

    // A recording whose element is gone: the replay names why and the agent heals it.
    const file = r1[0].cacheWritten[0];
    const broken = JSON.parse(readFileSync(file, 'utf8'));
    broken.actions[0].target = { role: 'textbox', name: 'Old label', nth: 0 };
    await writeFile(file, JSON.stringify(broken));
    const [r3] = await runTests(
      tests.slice(0, 1),
      resolveConfig({ baseURL: app.url, actionTimeout: 1000 }, root, null, {}),
      { actLoop: 'snapshot', ask: todoModel().ask },
    );
    assert.equal(r3.status, 'passed', r3.error);
    assert.equal(r3.steps[0].how, 'healed');
    assert.match(r3.steps[0].reason!, /target-not-found at action 1 of 2/);
  } finally {
    delete process.env.TODO_NAME;
    await app.close();
  }
});

test('warm: a plain-words test runs cold, records a warm lock, replays it, and in CI fails strict without one', async () => {
  const root = await project({
    'tests/plain.testsy.ts': `import { test } from 'TESTSY_API';\ntest('checkout total', 'Add the desk to the cart and check the total is $54.', { url: '/shop' });\n`,
  });
  const config = resolveConfig({ baseURL: 'http://shop.test' }, root, null, {});
  const tests = await collectTests(findTestFiles(config.testDir), root);
  assert.equal(tests[0].scenario, 'Add the desk to the cart and check the total is $54.');
  const seen: { url: string; warm: boolean }[] = [];
  const engine: any = async (req: any, opt: any) => {
    seen.push({ url: req.url, warm: !!opt.warm });
    await mkdir(opt.out, { recursive: true });
    return {
      result: {
        status: 'passed',
        category: 'accepted',
        calls: opt.warm ? 2 : 9,
        executionMs: 10,
        usage: { knownCostUsd: 0 },
        contract: {
          obligations: [{ id: 'total', kind: 'observation', requirement: 'The total is $54.' }],
        },
        audit: { checks: [{ id: 'total', status: 'verified', reason: 'the cart shows $54.00' }] },
      },
    };
  };
  const compile = async () => ({
    steps: [
      { kind: 'act', selection: 'identity' },
      { kind: 'act', selection: 'identity' },
    ],
    compile: { skipped: [] },
  });
  const [cold] = await runTests(tests, config, { engine, compile });
  assert.equal(cold.status, 'passed', cold.error);
  assert.equal(cold.steps[0].how, 'agent');
  assert.equal(cold.steps.find((s) => s.kind === 'assert')!.text, 'The total is $54.');
  assert.ok(existsSync(join(root, '.testsy/cache/tests/plain/checkout-total/warm-lock.json')));
  assert.equal(
    JSON.parse(
      readFileSync(join(root, '.testsy/cache/tests/plain/checkout-total/policy.json'), 'utf8'),
    ).mode,
    'warm',
  );
  const [warm] = await runTests(tests, config, { engine, compile });
  assert.equal(warm.steps[0].how, 'replay');
  assert.equal(warm.usage.calls, 2);
  assert.deepEqual(
    seen.map((s) => s.warm),
    [false, true],
  );
  assert.equal(seen[0].url, 'http://shop.test/shop');
  const ci = resolveConfig({ baseURL: 'http://shop.test', cacheDir: '.ci-cache' }, root, null, {});
  const [strict] = await runTests(tests, ci, {
    engine,
    compile,
    cache: 'read-only',
    strictCache: true,
  });
  assert.equal(strict.code, 'REPLAY_STALE');
  assert.equal(seen.length, 2, 'strict with no recording does not run the engine');
});

test('warm: a plain-words lock is portable: its saved looks travel with it, no local path stays', async () => {
  const root = await project({ 'run/focus/a1.png': 'png', 'cache/x': '' });
  const lock = {
    coldOut: join(root, 'run'),
    steps: [
      { id: 'a1', visual: { path: join(root, 'run/focus/a1.png') } },
      { id: 'a2', visual: { path: join(root, 'gone.png') } },
      { id: 'a3' },
    ],
  };
  const dir = join(root, 'cache');
  const p = await portableLock(lock, dir);
  assert.equal(p.coldOut, '(recorded)');
  assert.equal(p.steps[0].visual.path, 'visual/a1.png');
  assert.equal(
    p.steps[1].visual,
    undefined,
    'a look that cannot be copied is dropped, not left pointing away',
  );
  assert.ok(!JSON.stringify(p).includes(root));
  assert.equal(readFileSync(join(dir, 'visual/a1.png'), 'utf8'), 'png');
  assert.equal(placedLock(p, dir).steps[0].visual.path, join(dir, 'visual/a1.png'));
});
