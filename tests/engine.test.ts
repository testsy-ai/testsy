import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runV12 } from '../src/run.js';
import type { Ask } from '../src/model/ask.js';
import { shop, scenario, scriptedAsk, withFinish } from './helpers/v12-shop.js';

async function run(productPrice: string, recordVideo = false) {
  const server = shop(productPrice);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as any).port,
    out = join(await mkdtemp(join(tmpdir(), 'v12-test-')), 'run'),
    log: string[] = [];
  try {
    const { result, review } = await runV12(
      {
        url: `http://127.0.0.1:${port}/`,
        scenario,
        browser: { headless: true, deviceScaleFactor: 1 },
        recordVideo,
        timeoutMs: 120000,
      },
      { out, ask: withFinish(scriptedAsk(log)), usage: () => ({ calls: log.length, costUsd: 0 }) },
    );
    return { result, review, out, log };
  } finally {
    server.close();
  }
}

test('DOM-first healthy journey passes with engine-read captures and zero screenshots to the model', async () => {
  const { result, out, log } = await run('$317');
  assert.equal(
    result.status,
    'passed',
    JSON.stringify(
      { category: result.category, error: result.error, checks: result.audit.checks },
      null,
      1,
    ),
  );
  assert.equal(result.category, 'accepted');
  const captures = JSON.parse(await readFile(join(out, 'captures.json'), 'utf8'));
  assert.equal(captures.find((c: any) => c.name === 'productPrice').value, '$317');
  assert.equal(captures.find((c: any) => c.name === 'productName').value, 'LAGKAPTEN / ALEX');
  assert.match(captures.find((c: any) => c.name === 'policy').value, /365 days/);
  for (const c of captures) {
    assert.equal(c.source, 'browser');
    assert.ok(c.bbox.width > 0 && c.bbox.height > 0);
    assert.ok(c.screenshot.endsWith('.png'));
  }
  assert.equal(result.observationSummary.screenshotsToModel, 0, 'routine turns are text-only');
  assert.equal(result.observationSummary.finds, 1);
  const trace = JSON.parse(await readFile(join(out, 'trace.json'), 'utf8'));
  const clicks = trace.filter((t: any) => t.action?.type === 'click');
  assert.equal(clicks.length, 2);
  assert.ok(clicks.every((t: any) => t.receipt.dispatched && t.receipt.navigated));
  assert.ok(
    !log.includes('pre-click') && !log.includes('action-verify'),
    'no routine vision reviews',
  );
  assert.ok((await readdir(out)).includes('report.html'));
  assert.ok(
    (await readdir(out)).some((f) => /dom-readbacks\.json$/.test(f)),
    'stray verifier corrections for DOM captures are recorded, not applied',
  );
  // The whole-page find reached the offscreen footer link without any scroll decision.
  assert.ok(!trace.some((t: any) => t.action?.type === 'scroll'));
});

test('seeded wrong product price fails as an assertion mismatch, never adapted into a pass', async () => {
  const { result, out } = await run('$299');
  assert.equal(result.status, 'failed');
  assert.equal(result.category, 'assertion_failure');
  const check = result.audit.checks.find((c: any) => c.id === 'product_match');
  assert.equal(check?.status, 'mismatch');
  const audits = JSON.parse(await readFile(join(out, 'audits.json'), 'utf8'));
  assert.ok(
    audits.some((a: any) =>
      a.checks.some((c: any) => c.id === 'product_match' && /\$299/.test(c.reason)),
    ),
    'first-round reason cites the engine-read wrong price',
  );
});

test('renders the shared native-motion review video and click markers without model calls', async () => {
  const { result, review, out } = await run('$317', true);
  assert.equal(result.status, 'passed');
  assert.equal(review?.status, 'available', JSON.stringify(review));
  assert.ok((await readdir(join(out, 'customer'))).includes('review.mp4'));
  assert.ok((await readdir(out)).includes('video-clock.jsonl'));
  const trace = JSON.parse(await readFile(join(out, 'trace.json'), 'utf8'));
  const click = trace.find((t: any) => t.action?.type === 'click');
  assert.ok(
    Number.isFinite(click.metadata.click_x) &&
      Number.isFinite(click.motion.startMs) &&
      click.motion.endMs >= click.motion.startMs,
  );
  const html = await readFile(join(out, 'report.html'), 'utf8');
  assert.match(html, /customer\/review\.mp4/);
  assert.match(html, /class="click"/);
  assert.ok(!/playbackRate|0\.25/.test(html));
});

test('follows a target=_blank link into its new tab and reports it', async () => {
  const { createServer } = await import('node:http');
  const server = createServer((req, res) => {
    res.setHeader('content-type', 'text/html');
    if (req.url === '/detail') return res.end('<title>Detail</title><h1>Detail page</h1>');
    res.end(
      '<title>List</title><nav><a href="/x">x</a><a href="/y">y</a><button>b</button></nav><a id="open" href="/detail" target="_blank">See availability</a>',
    );
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const url = `http://127.0.0.1:${(server.address() as any).port}/`;
  const plan = {
    obligations: [
      {
        id: 'open',
        kind: 'action',
        requirement: 'Open detail',
        sourceQuote: 'Open detail',
        phase: 'final',
        dependsOn: [],
      },
    ],
  };
  let turn = 0;
  const ask: Ask = async (p, input, purpose) => {
    if (purpose === 'ui-inspection')
      return { status: 'no-visible-defect', reason: 'test', findings: [] };
    if (purpose === 'plan') return plan;
    if (purpose === 'plan-coverage') return { gaps: [] };
    if (purpose === 'final-consistency') return { issues: [], uncoveredRequirements: [] };
    if (purpose === 'verify')
      return {
        checks: [
          {
            id: 'open',
            status: 'verified',
            reason: 'detail reached',
            sources: [input.currentScreenshot ?? input.sourceScreenshots[0].id],
          },
        ],
      };
    turn++;
    const state = {
        page: 'x',
        subject: 'x',
        phase: 'x',
        previousActionEffect: turn === 1 ? 'not-applicable' : 'confirmed',
        effectEvidence: 'x',
      },
      goal = { requirementIds: ['open'], goal: 'g', progress: 'advanced', evidence: 'e' };
    if (turn === 1) {
      const a = input.observation.elements.find((e: any) => e.text === 'See availability');
      assert.ok(a.state?.includes('opens-new-tab'));
      return {
        state,
        goal,
        next: {
          type: 'act',
          browser: { type: 'click', ref: a.ref },
          requirements: ['open'],
          fact: { description: 'open', target: 'link', value: null, expectedEffect: 'new tab' },
          checkpoint: true,
        },
      };
    }
    if (turn === 2) {
      assert.equal(input.feedback.receipt.newTab, true, 'receipt reports the new tab');
      assert.equal(input.observation.title, 'Detail');
      return { state, goal, next: { type: 'finish' } };
    }
    throw Error('unexpected turn');
  };
  const out = join(await mkdtemp(join(tmpdir(), 'v12-tab-')), 'run');
  try {
    const { result } = await runV12(
      {
        url,
        scenario: 'Open detail',
        browser: { headless: true, deviceScaleFactor: 1 },
        recordVideo: false,
        timeoutMs: 60000,
      },
      { out, ask, usage: () => ({ calls: 0 }) },
    );
    assert.equal(result.status, 'passed', result.error ?? '');
  } finally {
    server.close();
  }
});

test('converts a premature stop into a final review when evidence already suffices', async () => {
  const server = shop('$317');
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as any).port,
    out = join(await mkdtemp(join(tmpdir(), 'v12-stop-')), 'run'),
    log: string[] = [];
  const inner = withFinish(scriptedAsk(log));
  let stopped = false;
  const ask: Ask = async (p, i, purpose, images) => {
    const v = await inner(p, i, purpose, images);
    if (purpose === 'decide' && v?.next?.type === 'finish' && !stopped) {
      stopped = true;
      return { ...v, next: { type: 'stop', reason: 'I cannot verify the policy myself' } };
    }
    return v;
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
      { out, ask, usage: () => ({ calls: log.length }) },
    );
    assert.equal(result.status, 'passed', JSON.stringify({ c: result.category, e: result.error }));
    const stops = JSON.parse(await readFile(join(out, 'stop-requests.json'), 'utf8'));
    assert.equal(stops.length, 1);
  } finally {
    server.close();
  }
});

test('planning gate: two repairs, then one rebuild from the request, then stops hard', async () => {
  const server = shop('$317');
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as any).port,
    base = await mkdtemp(join(tmpdir(), 'v12-gate-'));
  const gated = (rejections: number) => {
    const inner = withFinish(scriptedAsk([]));
    let coverageCalls = 0,
      repairs = 0,
      rebuilds = 0;
    const ask: Ask = async (p, i, purpose, images) => {
      if (purpose === 'plan' && i.reviewerObjections) {
        rebuilds++;
        assert.equal(i.reviewerObjections.length, 3, 'rebuild sees every objection');
        assert.ok(!i.previous, 'rebuild starts from the request, not the last repair');
      }
      if (purpose === 'plan-coverage') {
        coverageCalls++;
        return coverageCalls <= rejections ? { gaps: ['gap ' + coverageCalls] } : { gaps: [] };
      }
      if (purpose === 'plan-repair') {
        repairs++;
        assert.equal(i.earlierGaps.length, repairs - 1, 'repair sees every earlier gap list');
        assert.equal(i.earlierVersions.length, repairs - 1);
        return inner(p, i, 'plan', images);
      }
      return inner(p, i, purpose, images);
    };
    return { ask, stats: () => ({ coverageCalls, repairs, rebuilds }) };
  };
  try {
    const two = gated(2);
    const ok = await runV12(
      {
        url: `http://127.0.0.1:${port}/`,
        scenario,
        browser: { headless: true, deviceScaleFactor: 1 },
        recordVideo: false,
        timeoutMs: 120000,
      },
      { out: join(base, 'two'), ask: two.ask, usage: () => ({ calls: 0 }) },
    );
    assert.equal(ok.result.status, 'passed', ok.result.error ?? '');
    assert.deepEqual(two.stats(), { coverageCalls: 3, repairs: 2, rebuilds: 0 });
    assert.equal(
      JSON.parse(await readFile(join(base, 'two', 'coverage.json'), 'utf8')).rounds.length,
      3,
    );
    const three = gated(3);
    const rebuilt = await runV12(
      {
        url: `http://127.0.0.1:${port}/`,
        scenario,
        browser: { headless: true, deviceScaleFactor: 1 },
        recordVideo: false,
        timeoutMs: 120000,
      },
      { out: join(base, 'three'), ask: three.ask, usage: () => ({ calls: 0 }) },
    );
    assert.equal(rebuilt.result.status, 'passed', rebuilt.result.error ?? '');
    assert.deepEqual(three.stats(), { coverageCalls: 4, repairs: 2, rebuilds: 1 });
    assert.equal(
      JSON.parse(await readFile(join(base, 'three', 'coverage.json'), 'utf8')).rebuilt,
      true,
    );
    const four = gated(4);
    const bad = await runV12(
      {
        url: `http://127.0.0.1:${port}/`,
        scenario,
        browser: { headless: true, deviceScaleFactor: 1 },
        recordVideo: false,
        timeoutMs: 120000,
      },
      { out: join(base, 'four'), ask: four.ask, usage: () => ({ calls: 0 }) },
    );
    assert.equal(bad.result.status, 'failed');
    assert.match(bad.result.error ?? '', /two repairs and one rebuild/);
    assert.deepEqual(four.stats(), { coverageCalls: 4, repairs: 2, rebuilds: 1 });
  } finally {
    server.close();
  }
});

test('does not stall when the controller keeps calling a quiet page "loading": one wait, then the operation runs', async () => {
  const server = shop('$317');
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as any).port,
    out = join(await mkdtemp(join(tmpdir(), 'v12-loading-')), 'run'),
    log: string[] = [];
  const inner = withFinish(scriptedAsk(log));
  let waits = 0,
    overrides = 0,
    decides = 0;
  const ask: Ask = async (p, i, purpose, images) => {
    if (purpose === 'decide') {
      decides++;
      if (i.feedback?.operation === 'loading-wait') waits++;
      if (i.loadingAssessment) {
        overrides++;
        assert.equal(i.loadingAssessment.engineReadiness.readyState, 'complete');
      }
    }
    const v = await inner(p, i, purpose, images);
    if (purpose === 'decide' && v?.next?.type === 'act')
      return { ...v, state: { ...v.state, previousActionEffect: 'loading' } };
    return v;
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
      { out, ask, usage: () => ({ calls: log.length }) },
    );
    assert.equal(result.status, 'passed', JSON.stringify({ c: result.category, e: result.error }));
    assert.equal(waits, 1, 'exactly one courtesy wait for a quiet page');
    assert.ok(overrides >= 1, 'later loading claims were overridden and executed: ' + overrides);
    assert.ok(decides <= 14, 'no loading loop: ' + decides);
  } finally {
    server.close();
  }
});
