import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { chromium } from 'playwright';
import { DOM_UI_SCRIPT } from '../src/web/browser/ui-monitor.js';

import { UI_FIXTURES } from './ui-fixtures.js';

test('UI checks: each planted defect is found and the clean look-alikes stay clean', async () => {
  const srv = createServer((q, res) => {
    const name = q.url!.slice(1);
    const f = UI_FIXTURES[name];
    if (!f) {
      res.statusCode = 404;
      return res.end('no');
    }
    res.setHeader('content-type', 'text/html');
    res.end(
      `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>${name}</title><body style="margin:0;font:16px sans-serif">${f.html}`,
    );
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const base = `http://127.0.0.1:${(srv.address() as any).port}/`;
  const browser = await chromium.launch();
  try {
    for (const [name, f] of Object.entries(UI_FIXTURES)) {
      const ctx = await browser.newContext(
        f.mobile
          ? { viewport: { width: 412, height: 914 }, isMobile: true, hasTouch: true }
          : { viewport: { width: 1280, height: 800 } },
      );
      const p = await ctx.newPage();
      await p.goto(base + name);
      await p.waitForTimeout(150);
      const r: any = await p.evaluate(DOM_UI_SCRIPT);
      const kinds = r.candidates.map((c: any) => c.kind);
      if (f.expect)
        assert.ok(
          kinds.includes(f.expect),
          name + ' should find ' + f.expect + ': ' + JSON.stringify(r.candidates),
        );
      else assert.deepEqual(kinds, [], name + ' should be clean: ' + JSON.stringify(r.candidates));
      await ctx.close();
    }
  } finally {
    await browser.close();
    srv.close();
  }
});

test('UI warnings run behind the test: the test does not wait for them, its verdict and call budget are unchanged, the report lists them', async () => {
  const { runV12 } = await import('../src/run.js');
  const { mkdtemp, readFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const page = `<!doctype html><title>Shop</title><body style="margin:0;font:16px sans-serif"><div style="position:relative;padding:20px"><button id="a" style="width:160px;height:40px" onclick="document.getElementById('r').textContent='Added'">Add to cart</button><button style="position:absolute;left:60px;top:22px;width:160px;height:40px">Save for later</button></div><p id="r">Empty</p><a href="/next">Next page</a>`;
  const srv = createServer((q, res) => {
    res.setHeader('content-type', 'text/html');
    res.end(
      q.url === '/next' ? '<!doctype html><title>Next</title><h1>Next</h1><p>Done</p>' : page,
    );
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const url = `http://127.0.0.1:${(srv.address() as any).port}/`;
  const plan = {
    obligations: [
      {
        id: 'add',
        kind: 'action',
        requirement: 'Open the next page',
        sourceQuote: 'open the next page',
        phase: 'checkpoint',
        dependsOn: [],
      },
    ],
  };
  const state = {
      page: 'p',
      subject: 's',
      phase: 'p',
      previousActionEffect: 'confirmed',
      effectEvidence: 'e',
    },
    goal = { requirementIds: ['add'], goal: 'g', progress: 'advanced', evidence: 'e' };
  for (const mode of ['on', 'off'] as const) {
    const log: { purpose: string; at: number }[] = [];
    let n = 0;
    const t0 = Date.now();
    const ask = async (_p: string, i: any, purpose: string) => {
      log.push({ purpose, at: Date.now() - t0 });
      if (purpose === 'plan') return plan;
      if (purpose === 'plan-coverage') return { gaps: [] };
      if (purpose === 'final-consistency') return { issues: [], uncoveredRequirements: [] };
      if (purpose === 'verify-evidence')
        return { screenshotIds: [i.catalog.at(-1).id], reason: 's' };
      if (purpose === 'verify')
        return {
          checks: i.assigned.map((o: any) => ({
            id: o.id,
            status: 'verified',
            reason: 's',
            sources: [i.currentScreenshot ?? i.sourceScreenshots?.[0]?.id].filter(Boolean),
          })),
        };
      if (purpose === 'ui-inspection') {
        await new Promise((r) => setTimeout(r, 1500));
        const c = i.candidates.findIndex((c: any) => c.kind === 'overlap');
        return c < 0
          ? { status: 'no-visible-defect', reason: 'clean', findings: [] }
          : {
              status: 'defects',
              reason: 'buttons overlap',
              findings: [
                {
                  kind: 'overlap',
                  description: 'Save for later covers Add to cart',
                  affectedControl: 'Add to cart',
                  bbox: i.candidates[c].box,
                  evidence: 'second button drawn over the first',
                  severity: 'major',
                  impact: { requestedWorkflow: 'no-visible-risk', requirementIds: [] },
                  fromCandidate: c,
                },
              ],
            };
      }
      const k = n++;
      if (k === 0)
        return {
          state,
          goal,
          next: {
            type: 'act',
            browser: {
              type: 'click',
              ref: i.observation.elements.find((e: any) => e.text === 'Next page').ref,
            },
            requirements: ['add'],
            fact: {
              description: 'Open next',
              target: 'Next page',
              value: null,
              expectedEffect: 'next',
            },
          },
        };
      return { state, goal, next: { type: 'finish' } };
    };
    const out = join(await mkdtemp(join(tmpdir(), 'v12-uimon-')), mode);
    try {
      const { result } = await runV12(
        {
          url,
          scenario: 'Open the shop and open the next page.',
          browser: { headless: true, deviceScaleFactor: 1 },
          recordVideo: false,
          timeoutMs: 60000,
          maxModelCalls: 6,
          uiInspection: mode,
        },
        { out, ask: ask as any, usage: () => ({ calls: 0 }) },
      );
      assert.equal(result.status, 'passed', result.error ?? '');
      const ui = log.filter((l) => l.purpose === 'ui-inspection');
      if (mode === 'off') {
        assert.equal(ui.length, 0);
        assert.equal((result as any).uiWarnings.length, 0);
        continue;
      }
      assert.equal(
        ui.length,
        2,
        'one look per new page path: ' + JSON.stringify(log.map((l) => l.purpose)),
      );
      const firstDecide = log.find((l) => l.purpose === 'decide')!.at,
        secondDecide = log.filter((l) => l.purpose === 'decide')[1]?.at ?? Infinity;
      assert.ok(
        secondDecide - firstDecide < 1500,
        'the test did not wait for the 1.5 s UI look: ' + (secondDecide - firstDecide),
      );
      const w = (result as any).uiWarnings;
      assert.equal(w.length, 1);
      assert.equal(w[0].kind, 'overlap');
      assert.equal(w[0].source, 'dom+vision');
      assert.equal(w[0].severity, 'major');
      assert.equal((result as any).ui.affectsResult, false);
      assert.ok(w[0].crop);
      const html = await readFile(join(out, 'report.html'), 'utf8');
      assert.match(html, /UI warnings/);
      assert.match(html, /Save for later covers Add to cart/);
    } finally {
    }
  }
  srv.close();
});

test('UI: a page wider than a phone screen is kept as a measured warning even when the vision look sees nothing', async () => {
  const { runV12 } = await import('../src/run.js');
  const { mkdtemp } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { fixturePage } = await import('./ui-fixtures.js');
  const srv = createServer((_q, res) => {
    res.setHeader('content-type', 'text/html');
    res.end(fixturePage('sideways'));
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const url = `http://127.0.0.1:${(srv.address() as any).port}/`;
  const plan = {
    obligations: [
      {
        id: 'h',
        kind: 'observation',
        requirement: 'Record the heading',
        sourceQuote: 'record the heading',
        phase: 'checkpoint',
        dependsOn: [],
      },
    ],
  };
  const state = {
      page: 'p',
      subject: 's',
      phase: 'p',
      previousActionEffect: 'confirmed',
      effectEvidence: 'e',
    },
    goal = { requirementIds: ['h'], goal: 'g', progress: 'advanced', evidence: 'e' };
  let n = 0;
  const ask = async (_p: string, i: any, purpose: string) => {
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
          sources: (i.captures as any[]).map((c: any) => c.id),
        })),
      };
    if (purpose === 'ui-inspection')
      return { status: 'no-visible-defect', reason: 'looks fine', findings: [] };
    if (n++ === 0)
      return {
        state,
        goal,
        next: {
          type: 'capture',
          caption: 'h',
          captures: [
            {
              refs: [i.observation.elements.find((e: any) => e.text === 'Orders').ref],
              name: 'heading',
              requirements: ['h'],
              subject: 'page',
              property: 'heading',
            },
          ],
        },
      };
    return { state, goal, next: { type: 'finish' } };
  };
  try {
    const out = join(await mkdtemp(join(tmpdir(), 'v12-uiwide-')), 'run');
    const { result } = await runV12(
      {
        url,
        scenario: 'Open the page and record the heading.',
        browser: { headless: true, deviceScaleFactor: 1 },
        recordVideo: false,
        timeoutMs: 60000,
        device: 'mobile',
      },
      { out, ask: ask as any, usage: () => ({ calls: 0 }) },
    );
    assert.equal(result.status, 'passed', result.error ?? '');
    const w = (result as any).uiWarnings;
    assert.equal(w.length, 1, JSON.stringify(w));
    assert.equal(w[0].kind, 'horizontal-overflow');
    assert.equal(w[0].source, 'dom');
    assert.equal(w[0].severity, 'major');
  } finally {
    srv.close();
  }
});
