/** The test-file API without a model: expect, the registry and filters, the config, argument parsing. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { expect, ExpectError, setExpectTimeout } from '../src/project/expect.js';
import { collectTests, filterTests, findTestFiles } from '../src/project/load.js';
import { resolveConfig, ConfigError, loadConfig } from '../src/project/config.js';
import { parseArgs, many, one } from '../src/project/args.js';
import { worst } from '../src/project/cli.js';
import { classify } from '../src/project/runner.js';
import { targetOf, targetCode } from '../src/project/snapshot.js';
import { project, serveTodo } from './helpers/project-app.js';

test('project expect: locator and page matchers wait, .not inverts, failures name what the page showed', async () => {
  const app = await serveTodo();
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.goto(app.url + '/#/x');
    setExpectTimeout(1500);
    await expect(page.getByRole('heading')).toHaveText('Todos');
    await expect(page.getByTestId('count')).toContainText('0 items');
    await expect(page).toHaveURL('/#/x');
    await expect(page).toHaveTitle('Todos');
    await expect(page.getByTestId('todo-item')).toHaveCount(0);
    await page.getByRole('textbox', { name: 'New todo' }).fill('Buy milk');
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('todo-item')).toHaveText(['Buy milk']);
    await expect(page.getByTestId('count')).not.toContainText('0 items');
    await assert.rejects(
      expect(page.getByTestId('count')).toHaveText('2 items left', { timeout: 300 }),
      (e: any) => e instanceof ExpectError && /1 item left/.test(e.message),
    );
    expect(3).toBeGreaterThan(2);
    expect({ a: [1] }).toEqual({ a: [1] });
    expect('abc').not.toContain('z');
    assert.throws(() => expect(1).toBe(2), ExpectError);
  } finally {
    await browser.close();
    await app.close();
  }
});

test('project registry: describe titles and options, tags, only, skip; files found under the test folder', async () => {
  const root = await project({
    'tests/a.testsy.ts': `import { test } from 'TESTSY_API';
test.describe('cart', { tag: '@shop', maxCostUsd: 0.2 }, () => {
  test('adds an item @smoke', async () => {});
  test.skip('removes an item', async () => {});
});
test('home', { device: 'mobile' }, async () => {});`,
    'tests/sub/b.testsy.ts': `import { test } from 'TESTSY_API';\ntest('other', async () => {});`,
    'tests/not-a-test.ts': `throw Error('must not be loaded')`,
  });
  const files = findTestFiles(root + '/tests');
  assert.deepEqual(
    files.map((f) => f.slice(root.length + 1)),
    ['tests/a.testsy.ts', 'tests/sub/b.testsy.ts'],
  );
  const tests = await collectTests(files, root);
  assert.deepEqual(
    tests.map((t) => t.id),
    [
      'tests/a/cart/adds-an-item-smoke',
      'tests/a/cart/removes-an-item',
      'tests/a/home',
      'tests/sub/b/other',
    ],
  );
  const add = tests[0];
  assert.equal(add.title, 'cart › adds an item @smoke');
  assert.deepEqual(add.tags.sort(), ['@shop', '@smoke']);
  assert.equal(add.options.maxCostUsd, 0.2);
  assert.equal(tests[1].skip, true);
  assert.equal(tests[2].options.device, 'mobile');
  assert.deepEqual(
    filterTests(tests, { tag: ['smoke'] }).map((t) => t.id),
    ['tests/a/cart/adds-an-item-smoke'],
  );
  assert.deepEqual(filterTests(tests, { grep: 'home|other' }).length, 2);
  assert.deepEqual(filterTests(tests, { grepInvert: 'cart' }).length, 2);
  assert.equal(
    (await collectTests(files, root)).length,
    4,
    'a file loaded before still yields its tests',
  );
});

test('project config: defaults, CI defaults, unknown keys name the nearest valid one', () => {
  const c = resolveConfig({ baseURL: 'http://localhost:3000' }, '/p', null, {});
  assert.equal(c.cache, 'read-write');
  assert.equal(c.retries, 0);
  assert.equal(c.testDir, '/p/tests');
  assert.equal(c.cacheDir, '/p/.testsy/cache');
  const ci = resolveConfig({}, '/p', null, { CI: 'true' });
  assert.equal(ci.cache, 'read-only');
  assert.equal(ci.retries, 1);
  assert.throws(
    () => resolveConfig({ baseUrl: 'x' } as any, '/p', null, {}),
    (e: any) => e instanceof ConfigError && /did you mean "baseURL"/.test(e.message),
  );
  assert.throws(() => resolveConfig({ baseURL: 'localhost:3000' }, '/p', null, {}), ConfigError);
});

test('project cli: arguments, exit-code order, error classes', () => {
  const p = parseArgs(
    ['a.testsy.ts', '--grep', 'cart', '--reporter=list,junit', '--headed', '--tag', 'smoke'],
    ['grep', 'reporter', 'tag'],
  );
  assert.deepEqual(p.positional, ['a.testsy.ts']);
  assert.equal(one(p, 'grep'), 'cart');
  assert.deepEqual(many(p, 'reporter'), ['list', 'junit']);
  assert.ok(p.flags.has('headed'));
  assert.equal(worst([0, 1, 3, 2]), 3);
  assert.equal(worst([1, 130, 4]), 130);
  assert.equal(worst([]), 0);
  assert.equal(classify(Error('OPENAI_API_KEY missing')).exit, 2);
  assert.equal(
    classify(Error('page.goto: net::ERR_CONNECTION_REFUSED at http://localhost:3000/')).exit,
    3,
  );
  assert.equal(classify(Error('locator.click: Timeout 5000ms exceeded.')).code, 'ACTION_TIMEOUT');
});

test('project snapshot: a ref becomes role, name and position, and back into code', () => {
  const snap = `- button "Add" [ref=e3]\n- list:\n  - listitem [ref=e5]\n  - button "Add" [ref=e7] [cursor=pointer]\n- textbox "Say \\"hi\\"" [ref=e9]`;
  assert.deepEqual(targetOf(snap, 'e7'), { role: 'button', name: 'Add', nth: 1 });
  assert.deepEqual(targetOf(snap, 'e9'), { role: 'textbox', name: 'Say "hi"', nth: 0 });
  assert.deepEqual(targetOf(snap, 'e5'), { role: 'listitem', name: '', nth: 0 });
  assert.equal(targetOf(snap, 'e99'), null);
  assert.equal(
    targetCode({ role: 'button', name: 'Add', nth: 1 }),
    'page.getByRole("button", { name: "Add", exact: true }).nth(1)',
  );
});

test('project config: a TypeScript config loads in a CommonJS project and in an ES module project', async () => {
  for (const type of ['commonjs', 'module']) {
    const root = await project({
      'package.json': JSON.stringify({ name: 'app', type }),
      'testsy.config.ts': `const config = { baseURL: 'http://localhost:4000', retries: 2 };\nexport default config;\n`,
    });
    const c = await loadConfig(root);
    assert.equal(c.baseURL, 'http://localhost:4000', type);
    assert.equal(c.retries, 2, type);
  }
});

test('expect.poll reads the value again until the matcher holds, and fails with the last value at the timeout', async () => {
  let n = 0;
  await expect.poll(() => ++n, { timeout: 2000, intervals: [10] }).toBe(3);
  assert.equal(n, 3);
  await expect.poll(async () => 'ready').not.toBe('loading');
  await assert.rejects(
    expect.poll(() => 'loading', { timeout: 150 }).toBe('ready'),
    /toBe\("ready"\) failed/,
  );
});

test('device tests: testFor marks them, the run hands them to the device runner a package registered', async () => {
  const { registry, testFor } = await import('../src/project/registry.js');
  const { runTests } = await import('../src/project/runner.js');
  const { DEVICE_RUNNER } = await import('../src/project/outcome.js');
  const r = registry();
  r.file = 'tests/app.testsy.ts';
  r.tests = [];
  r.describe = [];
  testFor('mobile')('opens the app', async () => {});
  const [t] = r.tests;
  r.file = null;
  assert.equal(t!.kind, 'mobile');
  const config = resolveConfig(
    { app: { platform: 'android', id: 'com.example' } },
    process.cwd(),
    null,
  );
  const seen: string[] = [];
  const g = globalThis as Record<symbol, unknown>;
  const before = g[DEVICE_RUNNER];
  g[DEVICE_RUNNER] = {
    runOne: async (x: { id: string; title: string; file: string }) => (
      seen.push(x.id),
      {
        id: x.id,
        title: x.title,
        file: x.file,
        status: 'passed',
        exit: 0,
        attempts: 1,
        ms: 1,
        steps: [],
        usage: { calls: 0, costUsd: 0 },
        out: '',
        cacheWritten: [],
      }
    ),
  };
  try {
    const [res] = await runTests([t!], config);
    assert.equal(res!.status, 'passed');
    assert.deepEqual(seen, [t!.id]);
  } finally {
    g[DEVICE_RUNNER] = before;
  }
  assert.throws(
    () => resolveConfig({ app: { platform: 'web', id: 'x' } } as never, process.cwd(), null),
    /app.platform must be android or ios/,
  );
});
