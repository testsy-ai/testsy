/**
 * Running a project with a scripted model: agent.act is done live and recorded, then replayed with no model call;
 * --strict-cache fails without a recording; a failed exact check fails the test with trace.md and junit; written steps
 * that stop working are healed by the agent.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { resolveConfig } from '../src/project/config.js';
import { collectTests, findTestFiles } from '../src/project/load.js';
import { runTests } from '../src/project/runner.js';
import { finishReports } from '../src/project/reporters.js';
import { project, serveTodo, todoModel } from './helpers/project-app.js';

const ADD = `import { test } from 'TESTSY_API';
test('adds a todo', async ({ page, agent, expect }) => {
  await page.goto('/');
  await agent.act('add a todo called Buy milk');
  await expect(page.getByTestId('todo-item')).toHaveText('Buy milk');
  await expect(page.getByTestId('count')).toHaveText('1 item left');
  await agent.assert('the list shows Buy milk');
});
test('fails on a wrong count', async ({ page, expect }) => {
  await page.goto('/');
  await expect(page.getByTestId('count')).toHaveText('3 items left', { timeout: 300 });
});
test('heals written steps', async ({ page, agent, expect }) => {
  await page.goto('/');
  await agent.act('add a todo called Buy milk', async () => {
    await page.getByRole('textbox', { name: 'Old label' }).fill('Buy milk', { timeout: 300 });
  });
  await expect(page.getByTestId('todo-item')).toHaveText('Buy milk');
});
`;

test('project run: record, replay with no model call, strict cache, failures, healing, reports', async () => {
  const app = await serveTodo();
  try {
    const root = await project({ 'tests/todo.testsy.ts': ADD });
    const config = resolveConfig({ baseURL: app.url, expectTimeout: 2000 }, root, null, {});
    const tests = await collectTests(findTestFiles(config.testDir), root);
    assert.equal(tests.length, 3);

    // First run: the agent acts live (3 act calls: fill, press, done) and the passing test records the step.
    const m1 = todoModel();
    const r1 = await runTests(tests, config, { actLoop: 'snapshot', ask: m1.ask });
    const [add, wrong, heal] = r1;
    assert.equal(add.status, 'passed', add.error);
    assert.equal(
      m1.calls['agent-act'],
      3 + 3,
      'three act turns for the live test, three more to heal the third test',
    );
    assert.equal(add.steps.find((s) => s.kind === 'act')!.how, 'agent');
    assert.equal(add.cacheWritten.length, 1);
    const cached = JSON.parse(readFileSync(add.cacheWritten[0], 'utf8'));
    assert.deepEqual(
      cached.actions.map((a: any) => a.type),
      ['fill', 'press'],
    );
    assert.deepEqual(cached.actions[0].target, { role: 'textbox', name: 'New todo', nth: 0 });
    assert.ok(add.steps.find((s) => s.kind === 'assert')!.proof!.endsWith('.png'));

    assert.equal(wrong.status, 'failed');
    assert.equal(wrong.code, 'EXPECT_FAILED');
    assert.equal(wrong.exit, 1);
    assert.match(readFileSync(join(wrong.out, 'trace.md'), 'utf8'), /1 item|0 items left/);
    assert.ok(existsSync(join(wrong.out, 'failure.png')));

    assert.equal(heal.status, 'passed', heal.error);
    const healed = heal.steps.find((s) => s.kind === 'act')!;
    assert.equal(healed.how, 'healed');
    assert.equal(
      heal.cacheWritten.length,
      0,
      'a healed written step is not recorded: the code is the record',
    );

    // Second run: the recording replays; the only model call is the assert.
    const m2 = todoModel();
    const r2 = await runTests(tests.slice(0, 1), config, { actLoop: 'snapshot', ask: m2.ask });
    assert.equal(r2[0].status, 'passed', r2[0].error);
    assert.equal(r2[0].steps.find((s) => s.kind === 'act')!.how, 'replay');
    assert.deepEqual(m2.calls, { 'agent-assert': 1 });
    assert.equal(r2[0].cacheWritten.length, 0, 'an unchanged recording is not rewritten');

    // Read-only replays but never records; strict cache with no recording fails instead of calling the model.
    const m3 = todoModel();
    const other = resolveConfig({ baseURL: app.url, cacheDir: '.other-cache' }, root, null, {});
    const r3 = await runTests(tests.slice(0, 1), other, {
      actLoop: 'snapshot',
      ask: m3.ask,
      strictCache: true,
    });
    assert.equal(r3[0].status, 'failed');
    assert.equal(r3[0].code, 'REPLAY_STALE');
    assert.equal(m3.calls['agent-act'], undefined);
    const r4 = await runTests(tests.slice(0, 1), other, {
      actLoop: 'snapshot',
      ask: todoModel().ask,
      cache: 'read-only',
    });
    assert.equal(r4[0].status, 'passed');
    assert.equal(r4[0].cacheWritten.length, 0);

    // A failed assert fails the test with the agent's reason.
    const r5 = await runTests(tests.slice(0, 1), config, {
      actLoop: 'snapshot',
      ask: todoModel({ assert: 'failed' }).ask,
    });
    assert.equal(r5[0].code, 'ASSERT_FAILED');

    await finishReports(['junit', 'markdown'], r1, 1000, config.outputDir, root, () => {});
    const junit = readFileSync(join(config.outputDir, 'junit.xml'), 'utf8');
    assert.match(junit, /tests="3" failures="1"/);
    assert.match(junit, /type="EXPECT_FAILED"/);
    assert.match(
      readFileSync(join(config.outputDir, 'report.md'), 'utf8'),
      /fails on a wrong count/,
    );
    assert.ok(readdirSync(config.outputDir).includes('results.json'));
  } finally {
    await app.close();
  }
});

test('project run: a test with code and a url option opens the url first', async () => {
  const app = await serveTodo();
  try {
    const root = await project({
      'tests/start.testsy.ts': `import { test } from 'TESTSY_API';
test('starts at its url', { url: '/' }, async ({ page, expect }) => {
  await expect(page).toHaveTitle('Todos');
});`,
    });
    const config = resolveConfig({ baseURL: app.url }, root, null, {});
    const [r] = await runTests(await collectTests(findTestFiles(config.testDir), root), config, {});
    assert.equal(r.status, 'passed', r.error);
  } finally {
    await app.close();
  }
});
