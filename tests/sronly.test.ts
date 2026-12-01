import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { observePage, findElements, visibleTwins } from '../src/web/browser/observe.js';
import { runV12 } from '../src/run.js';
import type { Ask } from '../src/model/ask.js';

/** Retail card pattern: the price is written twice, once for screen readers (clipped 1x1) and once on screen
 * (aria-hidden, split into currency and amount spans). Plus a modal that hides the page behind it with aria-hidden,
 * and an aria-hidden icon-font ligature. */
const SR =
  'position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap';
const card = `<!doctype html><title>Desks</title><body style="margin:0;font:16px sans-serif">
<style>.icon{font-family:"Material Icons",monospace}</style>
<div class="card" style="width:220px;margin:40px;padding:8px;border:1px solid #ccc">
 <h3>MICKE Desk, white</h3>
 <div class="price-wrap"><span style="${SR}">Price $ 119</span><span aria-hidden="true" class="price"><span>$</span><span style="font-size:24px">119</span></span></div>
 <span aria-hidden="true" class="icon">shopping_cart</span>
 <div style="position:relative;height:40px"><span style="position:absolute;clip-path:inset(50%)">Inset hidden</span><span style="position:absolute;left:0;top:0;clip-path:inset(0 0 30% 0)">Partly clipped badge</span></div>
</div>`;
const modal = `<!doctype html><title>Modal</title><body style="margin:0">
<div id="app" aria-hidden="true" style="width:100vw;height:100vh"><p>Background paragraph</p><button>Background button</button></div>
<div role="dialog" aria-label="Choose store" style="position:fixed;left:100px;top:100px;width:300px;background:#fff"><p>Pick a store</p></div>`;

test('observe: screen-reader-only text is flagged and its on-screen aria-hidden twin is listed; modal backgrounds and icon glyphs stay out', async () => {
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1000, height: 700 } });
  try {
    await page.setContent(card);
    const obs = await observePage(page);
    const sr = obs.elements.find((e) => e.text === 'Price $ 119');
    assert.ok(sr?.state?.includes('screen-reader-only'), JSON.stringify(sr));
    const amount = obs.elements.find((e) => e.text === '119');
    assert.deepEqual(amount?.state, ['aria-hidden'], 'visible price listed and flagged');
    assert.ok(
      !obs.elements.some((e) => e.text === 'shopping_cart'),
      'icon-font ligature is not text',
    );
    assert.ok(
      obs.elements.find((e) => e.text === 'Inset hidden')?.state?.includes('screen-reader-only'),
    );
    assert.ok(
      !obs.elements
        .find((e) => e.text === 'Partly clipped badge')
        ?.state?.includes('screen-reader-only'),
      'a partial clip is not screen-reader-only',
    );
    const f = await findElements(page, '119');
    assert.equal(f.matches[0].text, '119', 'visible twin ranks first');
    assert.equal(f.strongMatches, 1, 'sr-only match drops below strong');
    const tw = await visibleTwins(page, sr!.ref);
    assert.equal(tw[0]?.text, '$119', JSON.stringify(tw));
    assert.equal(tw.length, 1, 'nested twin spans collapse to one');
    await page.setContent(modal);
    const m = await observePage(page);
    assert.ok(
      !m.elements.some((e) => e.text === 'Background paragraph'),
      'text behind a modal (large aria-hidden region) stays out',
    );
    assert.ok(m.elements.some((e) => e.text === 'Pick a store'));
  } finally {
    await browser.close();
  }
});

test('capture: a screen-reader-only target is rejected with its on-screen twin; capturing the twin passes', async () => {
  const srv = createServer((_q, res) => {
    res.setHeader('content-type', 'text/html');
    res.end(card);
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const url = `http://127.0.0.1:${(srv.address() as any).port}/`;
  const out = join(await mkdtemp(join(tmpdir(), 'v12-sr-')), 'run');
  const state = {
    page: 'p',
    subject: 's',
    phase: 'p',
    previousActionEffect: 'confirmed',
    effectEvidence: 'e',
  };
  const goal = { requirementIds: ['price'], goal: 'g', progress: 'advanced', evidence: 'e' };
  const plan = {
    obligations: [
      {
        id: 'price',
        kind: 'observation',
        requirement: 'Record the desk price',
        sourceQuote: 'record the price',
        phase: 'checkpoint',
        dependsOn: [],
      },
    ],
  };
  let n = 0,
    rejection = '';
  const ask: Ask = async (_p, i, purpose) => {
    if (purpose === 'ui-inspection')
      return { status: 'no-visible-defect', reason: 'test', findings: [] };
    if (purpose === 'plan') return plan;
    if (purpose === 'plan-coverage') return { gaps: [] };
    if (purpose === 'final-consistency') return { issues: [], uncoveredRequirements: [] };
    if (purpose === 'verify-evidence') return { screenshotIds: [i.catalog.at(-1).id], reason: 's' };
    if (purpose === 'verify')
      return {
        checks: i.assigned.map((o: any) => ({
          id: o.id,
          status: 'verified',
          reason: 's',
          sources: (i.captures as any[]).map((c) => c.id).slice(0, 3),
        })),
      };
    const cap = (ref: string) => ({
      state,
      goal,
      next: {
        type: 'capture',
        caption: 'Price',
        captures: [
          {
            refs: [ref],
            name: 'Desk price',
            requirements: ['price'],
            subject: 'MICKE desk',
            property: 'price',
          },
        ],
      },
    });
    if (n++ === 0) {
      const sr = i.observation.elements.find((e: any) => e.text === 'Price $ 119');
      return cap(sr.ref);
    }
    if (n === 2) {
      rejection = String(i.feedback?.captureRejected ?? '');
      const twin = /twin: (e\d+)/.exec(rejection)?.[1];
      assert.ok(twin, rejection);
      return cap(twin!);
    }
    return { state, goal, next: { type: 'finish' } };
  };
  try {
    const { result } = await runV12(
      {
        url,
        scenario: 'Open the page and record the desk price.',
        browser: { headless: true, deviceScaleFactor: 1 },
        recordVideo: false,
        timeoutMs: 120000,
        vision: 'never',
      },
      { out, ask, usage: () => ({ calls: 0 }) },
    );
    assert.match(rejection, /screen-reader-only/);
    assert.match(rejection, /"\$119"/);
    assert.equal(result.status, 'passed', result.error ?? '');
    const caps = JSON.parse(await readFile(join(out, 'captures.json'), 'utf8'));
    assert.deepEqual(
      caps.map((c: any) => c.value),
      ['$119'],
    );
  } finally {
    srv.close();
  }
});

/** Card-wide click targets: a stretched-link pseudo-element and an empty transparent overlay paint nothing over the
 * price, so the price can be captured; a semi-opaque overlay paints over it and the capture is refused. */
const cards = `<!doctype html><title>Cards</title><body style="margin:0;font:16px sans-serif">
<style>.card{position:relative;width:240px;height:120px;margin:30px;border:1px solid #ccc}.stretch::after{content:"";position:absolute;inset:0}</style>
<div class="card"><a class="stretch" href="#a">Desk A</a><p><span>Price A $317</span></p></div>
<div class="card"><a href="#b">Desk B</a><p><span>Price B $99</span></p><div style="position:absolute;inset:0"></div></div>
<div class="card"><a href="#c">Desk C</a><p><span>Price C $45</span></p><div style="position:absolute;inset:0;background:rgba(255,255,255,.9)"></div></div>`;

test('capture looks through layers that paint nothing (stretched links, empty overlays) and refuses a painted cover', async () => {
  const srv = createServer((_q, res) => {
    res.setHeader('content-type', 'text/html');
    res.end(cards);
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const url = `http://127.0.0.1:${(srv.address() as any).port}/`;
  const out = join(await mkdtemp(join(tmpdir(), 'v12-cover-')), 'run');
  const state = {
    page: 'p',
    subject: 's',
    phase: 'p',
    previousActionEffect: 'confirmed',
    effectEvidence: 'e',
  };
  const goal = { requirementIds: ['price'], goal: 'g', progress: 'advanced', evidence: 'e' };
  const plan = {
    obligations: [
      {
        id: 'price',
        kind: 'observation',
        requirement: 'Record the prices',
        sourceQuote: 'record the prices',
        phase: 'checkpoint',
        dependsOn: [],
      },
    ],
  };
  const fb: any[] = [];
  let n = 0;
  const ask: Ask = async (_p, i, purpose) => {
    if (purpose === 'ui-inspection')
      return { status: 'no-visible-defect', reason: 'test', findings: [] };
    if (purpose === 'plan') return plan;
    if (purpose === 'plan-coverage') return { gaps: [] };
    if (purpose === 'final-consistency') return { issues: [], uncoveredRequirements: [] };
    if (purpose === 'verify-evidence') return { screenshotIds: [i.catalog.at(-1).id], reason: 's' };
    if (purpose === 'verify')
      return {
        checks: i.assigned.map((o: any) => ({
          id: o.id,
          status: 'verified',
          reason: 's',
          sources: (i.captures as any[]).map((c) => c.id).slice(0, 3),
        })),
      };
    fb.push(i.feedback);
    const k = n++;
    const text = ['Price A $317', 'Price B $99', 'Price C $45'][k];
    if (!text) return { state, goal, next: { type: 'finish' } };
    const el = i.observation.elements.find((e: any) => e.text === text);
    return {
      state,
      goal,
      next: {
        type: 'capture',
        caption: text,
        captures: [
          {
            refs: [el.ref],
            name: text,
            requirements: ['price'],
            subject: 'card',
            property: 'price',
          },
        ],
      },
    };
  };
  try {
    await runV12(
      {
        url,
        scenario: 'Open the page and record the prices.',
        browser: { headless: true, deviceScaleFactor: 1 },
        recordVideo: false,
        timeoutMs: 120000,
        vision: 'never',
      },
      { out, ask, usage: () => ({ calls: 0 }) },
    );
    const caps = JSON.parse(await readFile(join(out, 'captures.json'), 'utf8'));
    assert.deepEqual(
      caps.map((c: any) => c.value),
      ['Price A $317', 'Price B $99'],
    );
    assert.match(
      String(fb[3]?.captureRejected),
      /covered by another element/,
      'semi-opaque overlay is a real cover',
    );
  } finally {
    srv.close();
  }
});
