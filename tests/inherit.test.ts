import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runV12, v12Request } from '../src/run.js';
import { runCli } from '../src/cli/commands.js';
import { shop, scenario, scriptedAsk, withFinish } from './helpers/v12-shop.js';

/** inherits the V11 offline journeys run through runV12 (the forked engine) with the same outcomes, plus the V12 request extras. */
async function run(productPrice: string, extras: Record<string, unknown> = {}) {
  const server = shop(productPrice);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as any).port,
    out = join(await mkdtemp(join(tmpdir(), 'v12-test-')), 'run'),
    log: string[] = [];
  try {
    const { result } = await runV12(
      {
        url: `http://127.0.0.1:${port}/`,
        scenario,
        browser: { headless: true, deviceScaleFactor: 1 },
        recordVideo: false,
        timeoutMs: 120000,
        ...extras,
      },
      { out, ask: withFinish(scriptedAsk(log)), usage: () => ({ calls: log.length, costUsd: 0 }) },
    );
    return { result, out, log };
  } finally {
    server.close();
  }
}

test('runs the V11 healthy journey unchanged and records the inherited engine', async () => {
  const { result, out } = await run('$317', {
    services: [
      {
        service: 'email',
        actions: [
          {
            name: 'await',
            description: "Wait for an email to this run's mailbox and answer a question about it",
          },
        ],
        identity: { address: 'run-test@inbox.example' },
      },
    ],
    actors: [{ name: 'shopper', role: 'public visitor' }],
  });
  assert.equal(
    result.status,
    'passed',
    JSON.stringify({ category: result.category, error: result.error }, null, 1),
  );
  assert.equal(result.category, 'accepted');
  assert.equal(result.engine, 'v12-services');
  assert.equal((result as any).inherits, 'v11-dom-first');
  const captures = JSON.parse(await readFile(join(out, 'captures.json'), 'utf8'));
  assert.equal(captures.find((c: any) => c.name === 'productPrice').value, '$317');
  assert.equal(result.observationSummary.screenshotsToModel, 0);
  const services = JSON.parse(await readFile(join(out, 'services.json'), 'utf8'));
  assert.equal(services.origin, 'request');
  assert.equal(services.catalog[0].service, 'email');
  assert.equal(services.endpoint, null);
  assert.deepEqual((result as any).services, {
    origin: 'request',
    tools: ['email.await'],
    calls: 0,
    failed: 0,
  });
  assert.deepEqual((result as any).declaredActors, [
    { name: 'shopper', role: 'public visitor', isolation: 'tab' },
  ]);
  assert.equal((result as any).actors, undefined, 'one declared actor: a single-actor run');
  assert.ok((await readdir(out)).includes('report.html'));
});

test('keeps the V11 seeded-defect outcome: an assertion failure, never a pass', async () => {
  const { result } = await run('$399');
  assert.equal(result.status, 'failed');
  assert.equal(result.category, 'assertion_failure');
});

test('request: V11 keys unchanged, services/actors validated, unknown keys rejected', () => {
  const base = { url: 'https://example.com', scenario: 'x' };
  const parsed = v12Request.parse(base);
  assert.deepEqual(parsed.services, []);
  assert.deepEqual(parsed.actors, []);
  assert.equal(parsed.maxCostUsd, 1);
  assert.throws(
    () => v12Request.parse({ ...base, actors: [{ name: 'Dashboard Admin', role: 'r' }] }),
    /actor name/,
  );
  assert.throws(
    () => v12Request.parse({ ...base, services: [{ service: 'email', actions: [] }] }),
    /at least 1|too_small|Too small/i,
  );
  assert.throws(() => v12Request.parse({ ...base, controller: 'x' }), /Unrecognized|unrecognized/);
});

test('CLI prints its own usage and exits 2 without a command', async () => {
  const err = console.error;
  let text = '';
  console.error = (...a: any[]) => {
    text += a.join(' ');
  };
  try {
    assert.equal(await runCli([]), 2);
  } finally {
    console.error = err;
  }
  assert.match(text, /usage: testsy/);
});

test('retries a model call that timed out at the provider once, instead of ending the run as an engine failure', async () => {
  const server = shop('$317');
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as any).port,
    out = join(await mkdtemp(join(tmpdir(), 'v12-test-')), 'run'),
    log: string[] = [];
  const inner = withFinish(scriptedAsk(log));
  let thrown = 0;
  const ask = async (p: string, i: any, purpose: string, images?: any) => {
    if (purpose === 'decide' && thrown === 0) {
      thrown++;
      const e = new Error('TimeoutError: The operation was aborted due to timeout');
      throw e;
    }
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
      { out, ask: ask as any, usage: () => ({ calls: log.length, costUsd: 0 }) },
    );
    assert.equal(thrown, 1);
    assert.equal(
      result.status,
      'passed',
      JSON.stringify({ category: result.category, error: result.error }),
    );
    const rec = JSON.parse(await readFile(join(out, 'recoveries.json'), 'utf8'));
    assert.ok(
      rec.some((r: any) => r.reason === 'model-timeout-retry'),
      JSON.stringify(rec).slice(0, 300),
    );
  } finally {
    server.close();
  }
});
