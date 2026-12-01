import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runV12, sameSite } from '../src/run.js';
import {
  addPageError,
  breakingError,
  ownError,
  pageErrorVerdict,
  pageErrorsForController,
  parseStack,
  reportPageErrors,
  thirdPartyScript,
  type PageError,
} from '../src/evidence/page-errors.js';
import type { Ask } from '../src/model/ask.js';

const ctx = (over: Partial<Parameters<typeof addPageError>[2]> = {}) => ({
  pageUrl: 'https://shop.example/cart',
  step: 's3',
  decision: 4,
  at: 1000,
  sameSite,
  redact: (s: string) => s,
  ...over,
});
const err = (message: string, stack: string, name = 'TypeError') => ({
  name,
  message,
  stack: `${name}: ${message}\n${stack}`,
});

test('page errors: the stack is parsed; own code vs analytics, widgets, extensions and hidden cross-origin errors', () => {
  const p = parseStack(
    'TypeError: x\n    at placeOrder (https://shop.example/assets/app.js:10:5)\n    at HTMLButtonElement.onclick (https://shop.example/cart:1:1)',
  );
  assert.deepEqual(p, {
    frames: [
      'at placeOrder (https://shop.example/assets/app.js:10:5)',
      'at HTMLButtonElement.onclick (https://shop.example/cart:1:1)',
    ],
    source: 'https://shop.example/assets/app.js',
  });
  assert.equal(parseStack(undefined).source, null);
  const own = (m: string, src: string | null) =>
    ownError(m, src, 'https://shop.example/cart', sameSite);
  assert.equal(own('x', 'https://cdn.shop.example/app.js'), true, 'own subdomain');
  assert.equal(
    own('x', 'https://d1234.cloudfront.net/app.js'),
    true,
    "an unknown host serving the bundle counts as the site's",
  );
  assert.equal(own('x', 'https://www.googletagmanager.com/gtm.js'), false);
  assert.equal(own('x', 'https://static.hotjar.com/c/hotjar.js'), false);
  assert.equal(own('x', 'https://widget.intercom.io/widget/abc'), false);
  assert.equal(own('x', 'chrome-extension://abcdef/content.js'), false);
  assert.equal(own('Script error.', null), false, 'cross-origin without CORS');
  assert.equal(own('x', null), true, 'inline script');
  assert.equal(thirdPartyScript('https://connect.facebook.net/en_US/fbevents.js'), true);
});

test('page errors: one record per distinct error (counted), capped; the controller hears only recent own-code ones', () => {
  const list: PageError[] = [];
  addPageError(
    list,
    err(
      "Cannot read properties of null (reading 'total')",
      '    at placeOrder (https://shop.example/app.js:10:5)',
    ),
    ctx(),
  );
  addPageError(
    list,
    err(
      "Cannot read properties of null (reading 'total')",
      '    at placeOrder (https://shop.example/app.js:10:5)',
    ),
    ctx({ decision: 5 }),
  );
  addPageError(
    list,
    err(
      'fbq is not defined',
      '    at https://connect.facebook.net/fbevents.js:1:1',
      'ReferenceError',
    ),
    ctx({ step: 's1', decision: 1 }),
  );
  assert.equal(list.length, 2);
  assert.equal(list[0]!.count, 2);
  assert.equal(list[0]!.summary, "TypeError: Cannot read properties of null (reading 'total')");
  assert.equal(list[1]!.firstParty, false);
  assert.deepEqual(pageErrorsForController(list, 4)?.recent, [
    {
      error: "TypeError: Cannot read properties of null (reading 'total')",
      afterStep: 's3',
      times: 2,
    },
  ]);
  assert.equal(pageErrorsForController(list, 5), null, 'nothing new since the last decision');
  for (let i = 0; i < 60; i++) addPageError(list, err('e' + i, ''), ctx());
  assert.equal(list.length, 50);
  assert.deepEqual(
    reportPageErrors(list, list[0]!)
      .slice(0, 1)
      .map((e) => [e.kind, e.step, e.count]),
    [['crash', 's3', 2]],
  );
  assert.ok(
    reportPageErrors(list, null).every((e) => e.kind === 'exception'),
    'third-party errors are not in the report records',
  );
});

test('page error verdict: a step that broke on own code fails an inconclusive run; strict fails on any; a found FAIL or a server block stays', () => {
  const list: PageError[] = [];
  addPageError(
    list,
    err('boom', '    at go (https://shop.example/app.js:1:1)'),
    ctx({ step: 's2' }),
  );
  const brokenTrace = [
      { id: 's2', op: 'act', status: 'done', effect: { assessment: 'not-observed' } },
    ],
    fineTrace = [{ id: 's2', op: 'act', status: 'done', effect: { assessment: 'confirmed' } }];
  const label = (id: string) => 'click Place order ' + id;
  assert.equal(breakingError(list, brokenTrace)?.message, 'boom');
  assert.equal(breakingError(list, fineTrace), null);
  const v = pageErrorVerdict(
    list,
    brokenTrace,
    { passed: false, category: 'evidence_failure', serverErrors: 0 },
    'report',
    label,
  )!;
  assert.equal(
    v.error,
    '[page-error] The page threw an error after step s2 (click Place order s2): TypeError: boom',
  );
  assert.ok(
    pageErrorVerdict(
      list,
      brokenTrace,
      {
        passed: false,
        category: 'blocked_by_site',
        error: '[site-error] Place order does nothing',
        serverErrors: 0,
      },
      'report',
      label,
    ),
    'the page was the site error',
  );
  assert.equal(
    pageErrorVerdict(
      list,
      brokenTrace,
      { passed: false, category: 'blocked_by_site', error: '[site-error] 503', serverErrors: 2 },
      'report',
      label,
    ),
    null,
    'the server failed first',
  );
  assert.equal(
    pageErrorVerdict(
      list,
      brokenTrace,
      { passed: false, category: 'assertion_failure', serverErrors: 0 },
      'report',
      label,
    ),
    null,
  );
  assert.equal(
    pageErrorVerdict(
      list,
      fineTrace,
      { passed: true, category: 'accepted', serverErrors: 0 },
      'report',
      label,
    ),
    null,
    'reported, not failed',
  );
  assert.equal(
    pageErrorVerdict(
      list,
      fineTrace,
      { passed: false, category: 'evidence_failure', serverErrors: 0 },
      'report',
      label,
    ),
    null,
    'the error broke nothing the run saw',
  );
  assert.ok(
    pageErrorVerdict(
      list,
      fineTrace,
      { passed: true, category: 'accepted', serverErrors: 0 },
      'fail',
      label,
    ),
    'strict',
  );
});

// ── Engine: a shop whose "Place order" throws (broken) or whose page throws on load but works (noisy) ──
const page = (title: string, body: string) =>
  `<!doctype html><html><head><title>${title}</title></head><body><main>${body}</main></body></html>`;
function shop(kind: 'broken' | 'noisy'): Server {
  return createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    const html = (t: string, b: string) => {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(page(t, b));
    };
    if (url.pathname === '/') {
      const onLoad =
        kind === 'noisy'
          ? '<script>function initPromo(){ return window.promo.start(); } setTimeout(initPromo, 0);</script>'
          : '';
      const place =
        kind === 'broken'
          ? '<script>function placeOrder(){ const session = null; location.href = "/done?total=" + session.total; }</script><button type="button" onclick="placeOrder()">Place order</button>'
          : '<form action="/done"><button type="submit">Place order</button></form>';
      return html('Cart', '<h1>Cart</h1><p>1 × Linen shirt, $29.99</p>' + place + onLoad);
    }
    if (url.pathname === '/done')
      return html(
        'Confirmed',
        '<h1>Order confirmed</h1><p id="msg">Thank you, your order is confirmed.</p>',
      );
    res.writeHead(404);
    res.end('nf');
  });
}
const plan = {
  obligations: [
    {
      id: 'order',
      kind: 'action',
      requirement: 'Place the order',
      sourceQuote: 'place the order',
      phase: 'checkpoint',
      dependsOn: [],
    },
    {
      id: 'confirm',
      kind: 'observation',
      requirement: 'The order confirmation is shown',
      sourceQuote: 'verify the confirmation',
      phase: 'final',
      dependsOn: ['order'],
    },
  ],
};
function controller(seen: any[]): Ask {
  const ref = (obs: any, pred: (e: any) => boolean) => {
    const e = (obs.elements ?? []).find(pred);
    if (!e) {
      seen.push({
        purpose: 'ref-miss',
        keys: Object.keys(obs),
        els: JSON.stringify(obs.elements ?? obs).slice(0, 700),
      });
      throw Error('fixture element not observed');
    }
    return e.ref;
  };
  let step = 0;
  return async (_prompt, input, purpose) => {
    if (purpose === 'plan') return plan;
    if (purpose === 'plan-coverage') return { gaps: [] };
    if (purpose === 'final-consistency') return { issues: [], uncoveredRequirements: [] };
    if (purpose === 'verify-evidence') {
      const ids = input.catalog.map((c: any) => c.id).slice(0, 8);
      return { screenshotIds: ids.length ? ids : [input.catalog[0].id], reason: 'scripted' };
    }
    if (purpose === 'verify') {
      seen.push({ purpose, pageErrors: input.pageErrors ?? null });
      if (input.previousConclusion)
        return {
          checks: [
            { ...input.previousConclusion, reason: input.previousConclusion.reason ?? 'again' },
          ],
          corrections: [],
        };
      const caps = input.captures as any[];
      return {
        checks: input.assigned.map((o: any) => {
          const c = caps.find((x) => x.name === 'confirmation');
          return c
            ? { id: o.id, status: 'verified', reason: c.value, sources: [c.id] }
            : { id: o.id, status: 'missing', reason: 'no confirmation was captured', sources: [] };
        }),
      };
    }
    if (purpose === 'ui-inspection')
      return { status: 'no-visible-defect', reason: 'scripted', findings: [] };
    if (!input.observation) throw Error('scripted controller: unexpected call ' + purpose);
    const obs = input.observation;
    step++;
    seen.push({
      purpose,
      title: obs.title,
      pageErrors: input.pageErrors ?? null,
      feedback: input.feedback,
    });
    const state = {
      page: obs.title,
      subject: 'order',
      phase: 'step ' + step,
      previousActionEffect:
        step === 1 ? 'not-applicable' : obs.title === 'Cart' ? 'not-observed' : 'confirmed',
      effectEvidence: 'scripted',
    };
    const goal = {
      requirementIds: ['order'],
      goal: 'scripted',
      progress: 'advanced',
      evidence: 'scripted',
    };
    if (obs.title === 'Cart' && step === 1)
      return {
        state,
        goal,
        next: {
          type: 'act',
          browser: {
            type: 'click',
            ref: ref(obs, (e) =>
              /Place order/.test(String(e.text ?? '') + ' ' + String(e.name ?? '')),
            ),
          },
          requirements: ['order'],
          fact: {
            description: 'Place the order',
            target: 'Place order button',
            value: null,
            expectedEffect: 'order confirmation',
          },
        },
      };
    if (obs.title === 'Cart')
      return {
        state,
        goal,
        next: {
          type: 'stop',
          reason: 'Place order does nothing: the page stays on the cart.',
          blocker: 'site-error',
        },
      };
    if (!input.saved.captures.some((c: string) => c.includes('confirmation')))
      return {
        state,
        goal,
        next: {
          type: 'capture',
          caption: 'Confirmation',
          captures: [
            {
              refs: [ref(obs, (e) => /your order is confirmed/.test(String(e.text ?? '')))],
              name: 'confirmation',
              requirements: ['confirm'],
              subject: 'order',
              property: 'confirmation message',
            },
          ],
        },
      };
    return { state, goal, next: { type: 'finish' } };
  };
}
async function runShop(kind: 'broken' | 'noisy', jsErrors?: 'fail') {
  const s = shop(kind);
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));
  const url = 'http://127.0.0.1:' + (s.address() as any).port + '/';
  const out = join(await mkdtemp(join(tmpdir(), 'v12-pe-')), 'run'),
    seen: any[] = [];
  try {
    const { result } = await runV12(
      {
        url,
        scenario: 'Place the order and verify the order confirmation.',
        browser: { headless: true, deviceScaleFactor: 1 },
        recordVideo: false,
        uiInspection: 'off',
        timeoutMs: 120000,
        ...(jsErrors ? { jsErrors } : {}),
      },
      { out, ask: controller(seen), usage: () => ({ calls: seen.length, costUsd: 0 }) },
    );
    return { result: result as any, out, seen };
  } finally {
    s.close();
  }
}

test('engine: "Place order" throws and does nothing → the controller is told, the run FAILs with the page error and its stack', async () => {
  const { result, out, seen } = await runShop('broken');
  const dbg = async () =>
    JSON.stringify({
      category: result.category,
      error: result.error,
      appErrors: result.appErrors,
      pageErrors: result.pageErrors,
      trace: JSON.parse(await readFile(join(out, 'trace.json'), 'utf8')).map((t: any) => ({
        id: t.id,
        op: t.op,
        status: t.status,
        effect: t.effect?.assessment,
        url: t.url,
      })),
      seen: seen.map((x) => ({ p: x.purpose, t: x.title, e: !!x.pageErrors, miss: x.els })),
    }).slice(0, 4000);
  assert.equal(result.status, 'failed', await dbg());
  assert.equal(result.category, 'assertion_failure', await dbg());
  assert.match(
    String(result.error),
    /^\[page-error\] The page threw an error after step \S+ \(Place the order\): TypeError: Cannot read properties of null \(reading 'total'\)/,
  );
  const told = seen.find((x) => x.purpose !== 'verify' && x.pageErrors);
  assert.ok(told, 'the controller heard about the error');
  assert.match(told.pageErrors.recent[0].error, /reading 'total'/);
  assert.ok(
    seen.some((x) => x.purpose === 'verify' && x.pageErrors),
    'the verifier saw it too',
  );
  assert.equal(result.appErrors.length, 1);
  assert.equal(result.appErrors[0].kind, 'crash');
  assert.match(result.appErrors[0].detail[0], /^at placeOrder \(http:\/\/127\.0\.0\.1:\d+\//);
  const report = JSON.parse(await readFile(join(out, 'report.json'), 'utf8'));
  assert.equal(report.appErrors[0].kind, 'crash');
  assert.ok(
    report.steps.some((st: any) => st.id === report.appErrors[0].step),
    'the error names a report step',
  );
});

test('engine: an error on load that breaks nothing is reported, not failed — unless the test fails on any JS error', async () => {
  const a = await runShop('noisy');
  assert.equal(
    a.result.status,
    'passed',
    JSON.stringify({
      category: a.result.category,
      error: a.result.error,
      appErrors: a.result.appErrors,
      trace: JSON.parse(await readFile(join(a.out, 'trace.json'), 'utf8')).map((t: any) => ({
        id: t.id,
        op: t.op,
        status: t.status,
        effect: t.effect?.assessment,
        url: t.url,
        action: t.action,
      })),
      seen: a.seen.map((x) => ({ p: x.purpose, t: x.title, e: !!x.pageErrors })),
    }).slice(0, 3000),
  );
  assert.deepEqual(
    a.result.appErrors.map((e: any) => [e.kind, e.summary]),
    [['exception', "TypeError: Cannot read properties of undefined (reading 'start')"]],
  );
  const b = await runShop('noisy', 'fail');
  assert.equal(b.result.status, 'failed');
  assert.equal(b.result.category, 'assertion_failure');
  assert.match(String(b.result.error), /^\[page-error\] The page threw an error: TypeError/);
  assert.equal(b.result.pageErrors.mode, 'fail');
});
