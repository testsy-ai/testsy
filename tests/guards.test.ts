import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { runV12 } from '../src/run.js';
import type { Ask } from '../src/model/ask.js';

// Generic fixture: sticky header over content, a permanently covered fixed element, a stay-change button,
// and a first response that is a transient 502.
let hits = 0;
const server = () =>
  createServer((req, res) => {
    res.setHeader('content-type', 'text/html');
    if (req.url === '/flaky' && hits++ === 0) {
      res.statusCode = 502;
      return res.end('<h1>Oops</h1><p>Error code: 502</p>');
    }
    res.end(`<!doctype html><html><head><title>Rates</title><style>header{position:sticky;top:0;height:90px;background:#fff;z-index:5;border-bottom:1px solid #000}#promo{position:fixed;left:20px;bottom:20px;width:300px}#banner{position:fixed;left:0;bottom:0;width:400px;height:120px;background:#eee;z-index:9}</style></head><body>
<header><h2>Your choices</h2></header>
<div style="height:1200px"></div>
<p id="terms">Free cancellation before 16 November 2026</p>
<button onclick="document.getElementById('stay').textContent='24-27 Nov'">Change stay</button><span id="stay">17-20 Nov</span>
<div style="height:1500px"></div>
<p id="promo">Covered promotional text</p><div id="banner"></div>
<script>addEventListener('load',()=>{const t=document.getElementById('terms');window.scrollTo(0,t.getBoundingClientRect().top+scrollY-10);});</script>
</body></html>`);
  });
const plan = {
  obligations: [
    {
      id: 'terms',
      kind: 'observation',
      requirement: 'Record the cancellation terms of the rate',
      sourceQuote: 'Read the cancellation terms',
      phase: 'checkpoint',
      dependsOn: [],
    },
    {
      id: 'change',
      kind: 'action',
      requirement: 'Change the stay',
      sourceQuote: 'change the stay',
      phase: 'checkpoint',
      dependsOn: [],
      preconditions: ['terms'],
    },
  ],
};
const state = {
  page: 'Rates',
  subject: 'rate',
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
function scripted(decide: (i: any, n: number) => any, log: any[]): Ask {
  let n = 0;
  return async (_p, i, purpose) => {
    if (purpose === 'ui-inspection')
      return { status: 'no-visible-defect', reason: 'test', findings: [] };
    if (purpose === 'plan') return plan;
    if (purpose === 'plan-coverage') return { gaps: [] };
    if (purpose === 'final-consistency') return { issues: [], uncoveredRequirements: [] };
    if (purpose === 'verify-evidence')
      return { screenshotIds: [i.catalog.at(-1).id], reason: 'scripted' };
    if (purpose === 'verify')
      return {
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
    log.push(i.feedback);
    return decide(i, n++);
  };
}
const ref = (i: any, pred: (e: any) => boolean) => {
  const e = i.observation.elements.find(pred);
  assert.ok(e, 'fixture element observed');
  return e.ref;
};

test('capture: an element under a sticky header is re-centred before capture; a permanently covered one is refused', async () => {
  const srv = server();
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const url = `http://127.0.0.1:${(srv.address() as any).port}/`,
    out = join(await mkdtemp(join(tmpdir(), 'v12-cover-')), 'run');
  const log: any[] = [];
  const ask = scripted((i, n) => {
    if (n === 0)
      return {
        state,
        goal: goal('terms'),
        next: {
          type: 'capture',
          caption: 'promo',
          captures: [
            {
              refs: [ref(i, (e) => e.text === 'Covered promotional text')],
              name: 'promo',
              requirements: ['terms'],
              subject: 's',
              property: 'p',
            },
          ],
        },
      };
    if (n === 1)
      return {
        state,
        goal: goal('terms'),
        next: {
          type: 'capture',
          caption: 'terms',
          captures: [
            {
              refs: [ref(i, (e) => e.text.startsWith('Free cancellation before'))],
              name: 'terms',
              requirements: ['terms'],
              subject: 'rate',
              property: 'cancellation terms',
            },
          ],
        },
      };
    if (n === 2)
      return {
        state,
        goal: goal('change'),
        next: {
          type: 'act',
          browser: { type: 'click', ref: ref(i, (e) => e.text === 'Change stay') },
          requirements: ['change'],
          fact: {
            description: 'Change stay',
            target: 'button',
            value: null,
            expectedEffect: 'new dates',
          },
        },
      };
    return { state, goal: goal('change'), next: { type: 'finish' } };
  }, log);
  try {
    const { result } = await runV12(
      {
        url,
        scenario: 'Read the cancellation terms, then change the stay.',
        browser: { headless: true, deviceScaleFactor: 1 },
        recordVideo: false,
        timeoutMs: 120000,
      },
      { out, ask, usage: () => ({ calls: 0 }) },
    );
    assert.equal(result.status, 'passed', result.error ?? '');
    assert.match(
      String(log[1]?.captureRejected),
      /covered by another element/,
      'fixed element under a banner is refused',
    );
    const caps = JSON.parse(await readFile(join(out, 'captures.json'), 'utf8'));
    assert.equal(caps.length, 1);
    assert.ok(
      caps[0].bbox.y >= 90,
      'terms crop is below the sticky header after re-centring: ' + JSON.stringify(caps[0].bbox),
    );
  } finally {
    srv.close();
  }
});

test('retries a transient 5xx on the first page load before the controller sees it', async () => {
  hits = 0;
  const srv = server();
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const url = `http://127.0.0.1:${(srv.address() as any).port}/flaky`,
    out = join(await mkdtemp(join(tmpdir(), 'v12-5xx-')), 'run');
  const log: any[] = [];
  let title = '';
  const ask = scripted((i, n) => {
    if (n === 0) {
      title = i.observation.title;
      return {
        state,
        goal: goal('terms'),
        next: {
          type: 'capture',
          caption: 'terms',
          captures: [
            {
              refs: [ref(i, (e) => e.text.startsWith('Free cancellation before'))],
              name: 'terms',
              requirements: ['terms'],
              subject: 'rate',
              property: 'terms',
            },
          ],
        },
      };
    }
    if (n === 1)
      return {
        state,
        goal: goal('change'),
        next: {
          type: 'act',
          browser: { type: 'click', ref: ref(i, (e) => e.text === 'Change stay') },
          requirements: ['change'],
          fact: {
            description: 'Change stay',
            target: 'button',
            value: null,
            expectedEffect: 'new dates',
          },
        },
      };
    return { state, goal: goal('change'), next: { type: 'finish' } };
  }, log);
  try {
    const { result } = await runV12(
      {
        url,
        scenario: 'Read the cancellation terms, then change the stay.',
        browser: { headless: true, deviceScaleFactor: 1 },
        recordVideo: false,
        timeoutMs: 120000,
      },
      { out, ask, usage: () => ({ calls: 0 }) },
    );
    assert.equal(result.status, 'passed', result.error ?? '');
    assert.equal(title, 'Rates', 'controller first saw the recovered page');
    const trace = JSON.parse(await readFile(join(out, 'trace.json'), 'utf8'));
    assert.deepEqual(trace[0].serverErrorRetries, [{ status: 502, waitMs: 4000 }]);
    assert.equal(trace[0].finalStatus, 200);
  } finally {
    srv.close();
  }
});

test('reproduce before reporting: reproduced -> bug; tester cause -> recovers; unexplained -> intermittent_mismatch', async () => {
  for (const mode of ['reproduced', 'tester-cause', 'intermittent'] as const) {
    const srv = server();
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    const url = `http://127.0.0.1:${(srv.address() as any).port}/`,
      out = join(await mkdtemp(join(tmpdir(), 'v12-repro-')), 'run');
    let sawRepro = false,
      sawQuestion = false;
    const base = scripted((i, n) => {
      if (i.feedback?.operation === 'reproduce-mismatch') {
        sawRepro = true;
        return {
          state,
          goal: goal('terms'),
          next: {
            type: 'capture',
            caption: 'terms again',
            captures: [
              {
                refs: [ref(i, (e) => e.text.startsWith('Free cancellation before'))],
                name: 'terms-repro',
                requirements: ['terms'],
                subject: 'rate',
                property: 'terms',
              },
            ],
          },
        };
      }
      if (n === 0)
        return {
          state,
          goal: goal('terms'),
          next: {
            type: 'capture',
            caption: 'terms',
            captures: [
              {
                refs: [ref(i, (e) => e.text.startsWith('Free cancellation before'))],
                name: 'terms',
                requirements: ['terms'],
                subject: 'rate',
                property: 'terms',
              },
            ],
          },
        };
      if (n === 1)
        return {
          state,
          goal: goal('change'),
          next: {
            type: 'act',
            browser: { type: 'click', ref: ref(i, (e) => e.text === 'Change stay') },
            requirements: ['change'],
            fact: {
              description: 'Change stay',
              target: 'button',
              value: null,
              expectedEffect: 'new dates',
            },
          },
        };
      return { state, goal: goal('change'), next: { type: 'finish' } };
    }, []);
    const ask: Ask = async (p, i, purpose, images) => {
      if (purpose === 'verify' && i.assigned.some((o: any) => o.id === 'terms')) {
        const q = JSON.stringify(i.consistencyIssues ?? []);
        const asking = /Reproduction check/.test(q);
        if (asking) sawQuestion = true;
        const st = (status: string, reason: string) => ({
          checks: i.assigned.map((o: any) => ({
            id: o.id,
            status: o.id === 'terms' ? status : 'verified',
            reason: o.id === 'terms' ? reason : 'ok',
            sources: (i.captures as any[]).map((c: any) => c.id).slice(0, 2),
          })),
        });
        if (!asking) return st('mismatch', 'terms shown contradict the requirement');
        if (mode === 'reproduced')
          return st('mismatch', 'the reproduced page shows the same contradiction');
        if (mode === 'tester-cause')
          return st(
            'verified',
            'TESTER-CAUSE: the first reading was taken before the page settled; the reproduced terms satisfy the requirement',
          );
        return st(
          'mismatch',
          'INTERMITTENT: the reproduced terms satisfy the requirement and no tester-side cause is visible',
        );
      }
      return base(p, i, purpose, images);
    };
    try {
      const { result } = await runV12(
        {
          url,
          scenario: 'Read the cancellation terms, then change the stay.',
          browser: { headless: true, deviceScaleFactor: 1 },
          recordVideo: false,
          timeoutMs: 120000,
        },
        { out, ask, usage: () => ({ calls: 0 }) },
      );
      assert.ok(sawRepro, mode + ': the controller was asked to reproduce');
      assert.ok(sawQuestion, mode + ': the verifier got the reproduction question');
      if (mode === 'reproduced') assert.equal(result.category, 'assertion_failure');
      if (mode === 'tester-cause') assert.equal(result.status, 'passed', result.error ?? '');
      if (mode === 'intermittent') assert.equal(result.category, 'intermittent_mismatch');
      const rec = JSON.parse(await readFile(join(out, 'recoveries.json'), 'utf8'));
      assert.equal(rec.filter((r: any) => r.reason === 'reproduce-mismatch').length, 1);
    } finally {
      srv.close();
    }
  }
});

test('retries a first page load that times out, once, with a longer timeout', async () => {
  let n = 0;
  const slow = createServer((req, res) => {
    n++;
    if (n === 1) {
      setTimeout(() => {
        try {
          res.end('<title>late</title>');
        } catch {}
      }, 20000);
      return;
    }
    res.setHeader('content-type', 'text/html');
    res.end(
      '<!doctype html><title>Rates</title><p>Free cancellation before 16 November 2026</p><button>Change stay</button>',
    );
  });
  await new Promise<void>((r) => slow.listen(0, '127.0.0.1', () => r()));
  const url = `http://127.0.0.1:${(slow.address() as any).port}/`,
    out = join(await mkdtemp(join(tmpdir(), 'v12-slow-')), 'run');
  const ask = scripted(
    (i, k) =>
      k === 0
        ? {
            state,
            goal: goal('terms'),
            next: {
              type: 'capture',
              caption: 'terms',
              captures: [
                {
                  refs: [ref(i, (e) => e.text.startsWith('Free cancellation before'))],
                  name: 'terms',
                  requirements: ['terms'],
                  subject: 'rate',
                  property: 'terms',
                },
              ],
            },
          }
        : k === 1
          ? {
              state,
              goal: goal('change'),
              next: {
                type: 'act',
                browser: { type: 'click', ref: ref(i, (e) => e.text === 'Change stay') },
                requirements: ['change'],
                fact: {
                  description: 'Change stay',
                  target: 'button',
                  value: null,
                  expectedEffect: 'x',
                },
              },
            }
          : { state, goal: goal('change'), next: { type: 'finish' } },
    [],
  );
  try {
    const { result } = await runV12(
      {
        url,
        scenario: 'Read the cancellation terms, then change the stay.',
        browser: { headless: true, deviceScaleFactor: 1 },
        recordVideo: false,
        timeoutMs: 120000,
      },
      { out, ask, usage: () => ({ calls: 0 }) },
    );
    assert.equal(result.status, 'passed', result.error ?? '');
    const trace = JSON.parse(await readFile(join(out, 'trace.json'), 'utf8'));
    assert.equal(trace[0].serverErrorRetries.length, 1);
    assert.match(trace[0].serverErrorRetries[0].error, /Timeout/);
  } finally {
    slow.closeAllConnections?.();
    slow.close();
  }
});
