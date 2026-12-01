import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { runV12 } from '../src/run.js';
import { compileWarmLockV12 as compileWarmLock } from '../src/warm/lock.js'; // what the V12 CLI compiles with
import { afterStage, newPolicy } from '../src/cli/auto-policy.js';
import type { Ask } from '../src/model/ask.js';

const state = {
  page: 'p',
  subject: 's',
  phase: 'p',
  previousActionEffect: 'confirmed',
  effectEvidence: 'e',
};
const goal = (id: string) => ({
  requirementIds: [id],
  goal: 'g',
  progress: 'advanced',
  evidence: 'e',
});
const ref = (i: any, pred: (e: any) => boolean) => {
  const e = i.observation.elements.find(pred);
  assert.ok(e, 'fixture element observed');
  return e.ref;
};
function harness(
  plan: any,
  decide: (i: any, n: number) => any,
  verifyFn?: (i: any) => any,
  extra?: (purpose: string, i: any) => any,
): Ask {
  let n = 0;
  return async (_p, i, purpose) => {
    const x = extra?.(purpose, i);
    if (x !== undefined) return x;
    if (purpose === 'ui-inspection')
      return { status: 'no-visible-defect', reason: 'test', findings: [] };
    if (purpose === 'plan') return plan;
    if (purpose === 'plan-coverage') return { gaps: [] };
    if (purpose === 'final-consistency') return { issues: [], uncoveredRequirements: [] };
    if (purpose === 'verify-evidence')
      return { screenshotIds: [i.catalog.at(-1).id], reason: 'scripted' };
    if (purpose === 'verify')
      return verifyFn
        ? verifyFn(i)
        : {
            checks: i.assigned.map((o: any) => ({
              id: o.id,
              status: 'verified',
              reason: 'scripted',
              sources: (i.captures as any[])
                .filter((c) => c.requirements.includes(o.id))
                .map((c) => c.id)
                .concat(i.currentScreenshot ? [i.currentScreenshot] : [])
                .slice(0, 3),
            })),
          };
    if (purpose === 'warm-compile')
      return {
        steps: i.steps.map((s: any) => ({
          id: s.id,
          selection: 'identity',
          optional: false,
          reason: 'scripted',
        })),
      };
    if (purpose === 'warm-heal')
      return { match: 0, confidence: 'high', reason: 'scripted decline' };
    if (purpose === 'warm-locate')
      return { mark: 0, confidence: 'high', reason: 'scripted decline' };
    return decide(i, n++);
  };
}
const listen = async (srv: any) => {
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  return `http://127.0.0.1:${srv.address().port}`;
};
const base = {
  browser: { headless: true, deviceScaleFactor: 1 },
  recordVideo: false,
  timeoutMs: 120000,
};
const two = (a: string, b: string, qa: string, qb: string) => ({
  obligations: [
    { id: a, kind: 'action', requirement: qa, sourceQuote: qa, phase: 'checkpoint', dependsOn: [] },
    {
      id: b,
      kind: 'observation',
      requirement: qb,
      sourceQuote: qb,
      phase: 'checkpoint',
      dependsOn: [],
    },
  ],
});

test('vision mode reads ordinary page text from the DOM; only canvas content stays a screenshot reading', async () => {
  const srv = createServer((_q, res) => {
    res.setHeader('content-type', 'text/html');
    res.end(`<!doctype html><title>Desk</title><body style="margin:0;font:20px sans-serif"><h1 style="margin:10px">LAGKAPTEN desk</h1><p id="price" style="position:absolute;left:20px;top:80px;margin:0">$317</p>
<canvas id="c" width="200" height="60" style="position:absolute;left:20px;top:160px"></canvas><script>const x=document.getElementById('c').getContext('2d');x.font='20px sans-serif';x.fillText('Count: 5',10,35);</script>`);
  });
  const url = await listen(srv);
  const out = join(await mkdtemp(join(tmpdir(), 'v12-domfirst-')), 'run');
  let fb: any;
  const plan = {
    obligations: [
      {
        id: 'price',
        kind: 'observation',
        requirement: 'Record the price',
        sourceQuote: 'record the price',
        phase: 'checkpoint',
        dependsOn: [],
      },
      {
        id: 'count',
        kind: 'observation',
        requirement: 'Record the drawn count',
        sourceQuote: 'record the drawn count',
        phase: 'checkpoint',
        dependsOn: [],
      },
    ],
  };
  const ask = harness(plan, (i, n) => {
    if (n === 0)
      return {
        state,
        goal: goal('price'),
        next: {
          type: 'capture_visual',
          caption: 'price and count',
          captures: [
            {
              bbox: { x: 16, y: 76, width: 70, height: 30 },
              name: 'price',
              requirements: ['price'],
              kind: 'value',
              subject: 'desk',
              property: 'price',
              value: '$217',
              context: '',
              uncertainty: '',
              originActionId: null,
            },
            {
              bbox: { x: 20, y: 160, width: 200, height: 60 },
              name: 'count',
              requirements: ['count'],
              kind: 'value',
              subject: 'canvas',
              property: 'count',
              value: 'Count: 5',
              context: '',
              uncertainty: '',
              originActionId: null,
            },
          ],
        },
      };
    if (n === 1) fb = i.feedback;
    return { state, goal: goal('count'), next: { type: 'finish' } };
  });
  try {
    const { result } = await runV12(
      {
        url: url + '/',
        scenario: 'Please record the price and record the drawn count.',
        vision: 'always',
        ...base,
      } as any,
      { out, ask, usage: () => ({ calls: 0 }) },
    );
    assert.equal(result.status, 'passed', result.error ?? '');
    const caps = JSON.parse(await readFile(join(out, 'captures.json'), 'utf8'));
    const price = caps.find((c: any) => c.name === 'price'),
      count = caps.find((c: any) => c.name === 'count');
    assert.equal(price.value, '$317', 'the page text wins over the transcription');
    assert.equal(price.source, 'browser');
    assert.equal(count.value, 'Count: 5');
    assert.equal(count.source, 'screenshot', 'canvas content stays a screenshot reading');
    assert.ok(
      fb?.readFromPage?.[0]?.yourReading === '$217',
      'the controller is told its box was read from the page',
    );
    const html = await readFile(join(out, 'report.html'), 'utf8');
    assert.match(html, /read from the page text/);
    assert.match(html, /canvas-type content/);
  } finally {
    srv.close();
  }
});

test('warm: a covered saved button is replaced by a visible same-label copy without asking the controller', async () => {
  const cfg = { covered: false };
  const srv = createServer((req, res) => {
    const u = new URL(req.url!, 'http://x');
    res.setHeader('content-type', 'text/html');
    if (u.pathname === '/cart')
      return res.end('<!doctype html><title>Cart</title><p id="m">Cart: 1 item</p>');
    res.end(`<!doctype html><title>Product</title><body style="margin:0"><h1>Paper ream</h1><div style="height:200px"></div>
<button class="addToCart lg" onclick="location.href='/cart'">Add to Cart</button>
${cfg.covered ? `<div style="position:absolute;left:0;top:220px;width:400px;height:80px;background:rgba(255,255,255,.6);z-index:5"></div><div style="position:fixed;left:0;bottom:0;right:0;background:#eee;z-index:10;padding:8px"><button class="sticky" onclick="location.href='/cart'">Add to Cart</button></div>` : ''}<div style="height:1200px"></div>`);
  });
  const url = await listen(srv);
  const dir = await mkdtemp(join(tmpdir(), 'v12-cover-'));
  const plan = two('add', 'cart', 'Add to cart', 'record the cart');
  const cold = (i: any, n: number) =>
    n === 0
      ? {
          state,
          goal: goal('add'),
          next: {
            type: 'act',
            browser: { type: 'click', ref: ref(i, (e) => e.text === 'Add to Cart') },
            requirements: ['add'],
            fact: {
              description: 'Add to cart',
              target: 'Add to Cart',
              value: null,
              expectedEffect: 'cart',
            },
          },
        }
      : n === 1
        ? {
            state,
            goal: goal('cart'),
            next: {
              type: 'capture',
              caption: 'cart',
              captures: [
                {
                  refs: [ref(i, (e) => e.text === 'Cart: 1 item')],
                  name: 'cart',
                  requirements: ['cart'],
                  subject: 'cart',
                  property: 'items',
                },
              ],
            },
          }
        : { state, goal: goal('cart'), next: { type: 'finish' } };
  try {
    const c = await runV12(
      { url: url + '/', scenario: 'Add to cart and record the cart.', ...base },
      { out: join(dir, 'cold'), ask: harness(plan, cold), usage: () => ({ calls: 0 }) },
    );
    assert.equal(c.result.status, 'passed', c.result.error ?? '');
    const lock = await compileWarmLock(
      join(dir, 'cold'),
      harness(plan, () => null),
    );
    cfg.covered = true;
    let decides = 0;
    const w = await runV12(
      { url: url + '/', scenario: 'Add to cart and record the cart.', ...base },
      {
        out: join(dir, 'warm'),
        ask: harness(plan, () => {
          decides++;
          return null;
        }),
        usage: () => ({ calls: 0 }),
        warm: lock,
        policy: 'adaptive',
      },
    );
    assert.equal(w.result.status, 'passed', w.result.error ?? '');
    assert.equal(decides, 0);
    const trace = JSON.parse(await readFile(join(dir, 'warm', 'trace.json'), 'utf8'));
    assert.ok(
      trace.some((t: any) => /visible same-label control/.test(String(t.warm?.basis))),
      'replayed through the visible copy',
    );
    const html = await readFile(join(dir, 'warm', 'report.html'), 'utf8');
    assert.match(html, /Warm replay/);
    assert.match(html, /visible same-label control/);
    assert.match(html, /class="box"/);
  } finally {
    srv.close();
  }
});

test('warm: the fallback budget grows while each decision changes the page', async () => {
  const cfg = { wizard: false };
  const srv = createServer((req, res) => {
    const u = new URL(req.url!, 'http://x');
    res.setHeader('content-type', 'text/html');
    if (u.pathname === '/done') return res.end('<!doctype html><title>Done</title><p>Opened</p>');
    res.end(
      cfg.wizard
        ? `<!doctype html><title>Start</title><p id="s">Step 0</p><button id="b">Continue to step 1</button><script>let n=0;b.onclick=()=>{n++;s.textContent='Step '+n;b.textContent='Continue to step '+(n+1);if(n>=5){b.textContent='Open';b.onclick=()=>location.href='/done';}};</script>`
        : `<!doctype html><title>Start</title><button onclick="location.href='/done'">Open</button>`,
    );
  });
  const url = await listen(srv);
  const dir = await mkdtemp(join(tmpdir(), 'v12-budget-'));
  const plan = two('open', 'done', 'Open it', 'record the page');
  const cold = (i: any, n: number) =>
    n === 0
      ? {
          state,
          goal: goal('open'),
          next: {
            type: 'act',
            browser: { type: 'click', ref: ref(i, (e) => e.text === 'Open') },
            requirements: ['open'],
            fact: { description: 'Open', target: 'Open', value: null, expectedEffect: 'done' },
          },
        }
      : n === 1
        ? {
            state,
            goal: goal('done'),
            next: {
              type: 'capture',
              caption: 'done',
              captures: [
                {
                  refs: [ref(i, (e) => e.text === 'Opened')],
                  name: 'done',
                  requirements: ['done'],
                  subject: 'page',
                  property: 'text',
                },
              ],
            },
          }
        : { state, goal: goal('done'), next: { type: 'finish' } };
  try {
    const c = await runV12(
      { url: url + '/', scenario: 'Open it and record the page.', ...base },
      { out: join(dir, 'cold'), ask: harness(plan, cold), usage: () => ({ calls: 0 }) },
    );
    assert.equal(c.result.status, 'passed', c.result.error ?? '');
    const lock = await compileWarmLock(
      join(dir, 'cold'),
      harness(plan, () => null),
    );
    cfg.wizard = true;
    let decides = 0;
    const ask = harness(plan, (i) => {
      decides++;
      return {
        stepStatus: 'in-progress',
        uiChange: 'a short wizard now precedes Open',
        state,
        goal: goal('open'),
        next: {
          type: 'act',
          browser: { type: 'click', ref: ref(i, (e) => e.tag === 'button') },
          requirements: ['open'],
          fact: {
            description: 'Advance the wizard',
            target: 'Continue',
            value: null,
            expectedEffect: 'next step',
          },
        },
      };
    });
    const w = await runV12(
      { url: url + '/', scenario: 'Open it and record the page.', ...base },
      { out: join(dir, 'warm'), ask, usage: () => ({ calls: 0 }), warm: lock, policy: 'adaptive' },
    );
    assert.equal(w.result.status, 'passed', w.result.error ?? '');
    assert.equal(
      decides,
      5,
      'five page-changing fallback decisions were allowed (the old fixed budget was four)',
    );
  } finally {
    srv.close();
  }
});

test('reports a site-side block as blocked_by_site, and v11-auto does not count it as a replay failure', async () => {
  const srv = createServer((_q, res) => {
    res.setHeader('content-type', 'text/html');
    res.end(
      '<!doctype html><title>Human Verification</title><h1>Verify you are human</h1><p>Complete the check to continue.</p>',
    );
  });
  const url = await listen(srv);
  const out = join(await mkdtemp(join(tmpdir(), 'v12-blocked-')), 'run');
  const plan = two('open', 'details', 'Open the work', 'record its details');
  const ask = harness(
    plan,
    () => ({
      state,
      goal: goal('open'),
      next: {
        type: 'stop',
        reason: 'The site shows a human-verification gate before the work page.',
        blocker: 'human-verification',
      },
    }),
    (i) => ({
      checks: i.assigned.map((o: any) => ({
        id: o.id,
        status: 'missing',
        reason: 'gate',
        sources: [],
      })),
    }),
  );
  try {
    const { result } = await runV12(
      { url: url + '/', scenario: 'Open the work and record its details.', ...base },
      { out, ask, usage: () => ({ calls: 0 }) },
    );
    assert.equal(result.category, 'blocked_by_site', String(result.error));
    assert.match(String(result.error), /^\[human-verification\]/);
  } finally {
    srv.close();
  }
  const p = { ...newPolicy(), lock: 'x', mode: 'warm' as const, consecutiveReplayFailures: 1 };
  const step = afterStage('warm', { status: 'failed', category: 'blocked_by_site' }, p as any);
  assert.equal(step.next, 'cold');
  assert.equal(step.policy.consecutiveReplayFailures, 1, 'no demotion for a site block');
  assert.equal(
    afterStage('cold', { status: 'failed', category: 'blocked_by_site' }, p as any).next,
    null,
  );
});
