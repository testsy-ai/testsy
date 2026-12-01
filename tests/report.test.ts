import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { chromium } from 'playwright';
import { writeRunReport } from '../src/report/html.js';
import { QA_REPORT_SCHEMA, verdictOf } from '../src/report/model.js';

/** A small but complete run: two requirements (one verified via a capture region, one via a step), two steps with
 * before/after screenshots and a click marker, a focus crop, a UI warning with a crop, a very long URL and value. */
async function fixtureRun() {
  const out = await mkdtemp(join(tmpdir(), 'v12-report-'));
  await mkdir(join(out, 'focus'));
  await mkdir(join(out, 'ui'));
  const png = (w: number, h: number) =>
    sharp({ create: { width: w, height: h, channels: 3, background: { r: 230, g: 235, b: 245 } } })
      .png()
      .toBuffer();
  for (const f of ['screen-0.png', 'screen-1.png', 'screen-2.png'])
    await sharp(await png(1280, 800)).toFile(join(out, f));
  await sharp(await png(400, 120)).toFile(join(out, 'focus/a1.png'));
  await sharp(await png(300, 80)).toFile(join(out, 'ui/w0.png'));
  const long =
    'https://shop.example.com/' + 'very-long-segment/'.repeat(12) + '?q=' + 'x'.repeat(80);
  const views = [0, 1, 2].map((i) => ({
    id: 's' + i,
    screenshot: join(out, `screen-${i}.png`),
    url: long,
    width: 1280,
    height: 800,
  }));
  const result = {
    engine: 'v11-dom-first',
    mode: 'cold',
    runId: 'run-1',
    status: 'passed',
    category: 'accepted',
    executionMs: 83500,
    actions: 2,
    calls: 9,
    usage: { calls: 9, knownCostUsd: 0.0123, basis: 'provider-token-accounting-not-invoice' },
    observationSummary: { observations: 3, screenshotsToModel: 0, finds: 1 },
    device: { name: 'mobile', width: 412, height: 914, touch: true },
    request: {
      url: long,
      scenario: 'Open the shop, search for a desk and record its price. '.repeat(3),
      maxModelCalls: 200,
    },
    contract: {
      obligations: [
        { id: 'price', kind: 'observation', requirement: 'Record the desk price' },
        { id: 'open', kind: 'action', requirement: 'Open the first result' },
      ],
    },
    audit: {
      checks: [
        {
          id: 'price',
          status: 'verified',
          reason: 'The captured price matches the screenshot.',
          sources: ['s2-region-c0', 'c0'],
        },
        {
          id: 'open',
          status: 'verified',
          reason: 'The click opened the product.',
          sources: ['a1', 's1'],
        },
      ],
    },
    ui: { enabled: true, states: 3, visionCalls: 1, notInspected: 0 },
    uiWarnings: [
      {
        id: 'w0',
        kind: 'text-clipped',
        severity: 'minor',
        description: 'Button label is cut off',
        affectedControl: 'Add to cart',
        evidence: 'measured in the page',
        source: 'dom+vision',
        impact: { requestedWorkflow: 'uncertain', requirementIds: [] },
        seenOn: ['s1'],
        crop: 'ui/w0.png',
        url: long,
      },
    ],
    videos: ['native-tab-0.mp4'],
  };
  const trace = [
    {
      id: 'a0',
      op: 'navigate',
      status: 'passed',
      url: long,
      after: 's0',
      requirements: [],
      at: '2026-10-08T00:00:00Z',
    },
    {
      id: 'a1',
      op: 'act',
      action: { type: 'click', ref: 'e9' },
      intent: { description: 'Open the first result', expectedEffect: 'Product page opens' },
      requirements: ['open'],
      before: 's0',
      after: 's1',
      status: 'passed',
      url: long,
      metadata: { click_x: 640, click_y: 300 },
      focus: {
        path: 'focus/a1.png',
        box: { x: 600, y: 280, width: 120, height: 40 },
        clip: { x: 500, y: 240, width: 400, height: 120 },
      },
      preClick: { status: 'confirmed', observedTarget: 'First result card' },
      receipt: { dispatched: true, navigated: true, urlAfter: long },
    },
  ];
  const captures = [
    {
      id: 'c0',
      name: 'Desk price',
      requirements: ['price'],
      subject: 'MICKE desk',
      property: 'price',
      value: '$119 ' + '(long text) '.repeat(40),
      observation: 's2',
      bbox: { x: 100, y: 200, width: 80, height: 30 },
      url: long,
    },
  ];
  const observations = views.map((v) => ({
    view: v.id,
    url: v.url,
    listed: 50,
    total: 200,
    canvases: 0,
    iframes: 0,
    shadowRoots: 0,
    dialogs: [],
  }));
  return {
    out,
    args: [
      result,
      trace,
      views,
      captures,
      observations,
      { status: 'unavailable', reason: 'Recording disabled' },
      [],
    ] as const,
  };
}

test('report: standard qa-report/1 object with linked evidence, rendered as one responsive page (phone and desktop)', async () => {
  const { out, args } = await fixtureRun();
  const [result, trace, views, captures, observations, review, heals] = args as any;
  await writeRunReport(out, result, trace, views, captures, observations, review, heals);
  const r = JSON.parse(await readFile(join(out, 'report.json'), 'utf8'));
  assert.equal(r.schema, QA_REPORT_SCHEMA);
  assert.equal(r.request.platform, 'web');
  assert.equal(r.request.app, null);
  assert.equal(r.verdict, 'passed');
  assert.equal(r.headline, 'All 2 requirements verified');
  assert.deepEqual(r.metrics.requirements, { total: 2, verified: 2, failed: 0, open: 0 });
  assert.deepEqual(
    r.requirements[0].evidence.map((e: any) => [e.kind, e.anchor]),
    [
      ['capture', 'cap-c0'],
      ['capture', 'cap-c0'],
    ],
  );
  assert.deepEqual(
    r.requirements[1].evidence.map((e: any) => e.kind),
    ['step', 'screenshot'],
  );
  assert.equal(r.captures[0].shot.path, 'screen-2.png');
  assert.deepEqual(r.captures[0].region, { left: 7.81, top: 25, width: 6.25, height: 3.75 });
  assert.deepEqual(r.steps[1].before.marker, { left: 50, top: 37.5 });
  assert.deepEqual(r.steps[1].focus.box, { left: 25, top: 33.33, width: 30, height: 33.33 });
  assert.equal(r.media.reviewVideo, null);
  assert.equal(r.uiWarnings.items[0].crop, 'ui/w0.png');
  const html = await readFile(join(out, 'report.html'), 'utf8');
  assert.match(html, /name="viewport"/);
  assert.match(html, /href="#cap-c0"/);
  assert.match(html, /id="step-a1"/);
  const b = await chromium.launch();
  try {
    for (const width of [360, 390, 768, 1280]) {
      const p = await b.newPage({ viewport: { width, height: 900 } });
      await p.goto('file://' + join(out, 'report.html'));
      const sw = await p.evaluate(() => document.documentElement.scrollWidth);
      assert.ok(sw <= width, `no horizontal page scroll at ${width}px (scrollWidth ${sw})`);
      const imgs = await p.evaluate(
        () =>
          [...document.images].filter((i) => i.getBoundingClientRect().right > innerWidth + 1)
            .length,
      );
      assert.equal(imgs, 0, `images fit at ${width}px`);
      await p.close();
    }
  } finally {
    await b.close();
  }
});

test('report verdict mapping matches the job states', () => {
  assert.equal(verdictOf('passed', 'accepted'), 'passed');
  assert.equal(verdictOf('failed', 'assertion_failure'), 'failed');
  assert.equal(verdictOf('failed', 'blocked_by_site'), 'blocked');
  assert.equal(verdictOf('failed', 'tester_limitation'), 'blocked');
  assert.equal(verdictOf('failed', 'engine_failure'), 'error');
  assert.equal(verdictOf('failed', 'evidence_failure'), 'inconclusive');
  assert.equal(verdictOf('failed', 'stalled'), 'inconclusive');
});
