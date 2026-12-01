import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { chromium } from 'playwright';
import { runV12, mutationCount } from '../src/run.js';
import {
  present,
  SHOW_SCRIPT,
  showPointer,
  showSelect,
  showHide,
} from '../src/web/browser/present.js';
import { snapQuotes } from '../src/protocol/controller.js';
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
function harness(plan: any, decide: (i: any, n: number) => any): Ask {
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
const plan = {
  obligations: [
    {
      id: 'go',
      kind: 'action',
      requirement: 'Open the details',
      sourceQuote: 'Open the details',
      phase: 'checkpoint',
      dependsOn: [],
    },
    {
      id: 'rec',
      kind: 'observation',
      requirement: 'record the result',
      sourceQuote: 'record the result',
      phase: 'checkpoint',
      dependsOn: [],
    },
  ],
};
const scenario = 'Open the details and record the result.';

const page = (
  overlay: string,
) => `<!doctype html><title>Home</title><body style="margin:0;font:16px sans-serif"><header style="position:sticky;top:0;height:70px;background:#ddd;z-index:3">Header</header>
<div style="height:1800px">Intro</div><button id="go" onclick="document.getElementById('r').textContent='Details opened'">Open details</button><p id="r">Closed</p><div style="height:900px"></div>${overlay}`;

test('acts like a person: the target is scrolled into view first and the click lands on screen', async () => {
  const srv = createServer((_q, res) => {
    res.setHeader('content-type', 'text/html');
    res.end(page(''));
  });
  const url = await listen(srv);
  const out = join(await mkdtemp(join(tmpdir(), 'v12-scroll-')), 'run');
  const ask = harness(plan, (i, n) =>
    n === 0
      ? {
          state,
          goal: goal('go'),
          next: {
            type: 'act',
            browser: { type: 'click', ref: ref(i, (e) => e.text === 'Open details') },
            requirements: ['go'],
            fact: {
              description: 'Open details',
              target: 'Open details',
              value: null,
              expectedEffect: 'opened',
            },
          },
        }
      : n === 1
        ? {
            state,
            goal: goal('rec'),
            next: {
              type: 'capture',
              caption: 'r',
              captures: [
                {
                  refs: [ref(i, (e) => e.text === 'Details opened')],
                  name: 'result',
                  requirements: ['rec'],
                  subject: 'page',
                  property: 'state',
                },
              ],
            },
          }
        : { state, goal: goal('rec'), next: { type: 'finish' } },
  );
  try {
    const { result } = await runV12(
      { url: url + '/', scenario, ...base },
      { out, ask, usage: () => ({ calls: 0 }) },
    );
    assert.equal(result.status, 'passed', result.error ?? '');
    const a = JSON.parse(await readFile(join(out, 'trace.json'), 'utf8')).find(
      (t: any) => t.id === 'a1',
    );
    assert.equal(a.presented?.scrolled, true, 'scrolled before acting');
    assert.ok(
      a.metadata.click_y > 70 && a.metadata.click_y < 800,
      'click point is on screen and below the sticky header: ' + a.metadata.click_y,
    );
  } finally {
    srv.close();
  }
});

test('closes a covering dialog through its own Close control before acting; one with only sign-in/accept is never clicked through', async () => {
  for (const kind of ['closable', 'locked'] as const) {
    const overlay =
      kind === 'closable'
        ? `<div role="dialog" aria-modal="true" id="d" style="position:fixed;inset:0;background:rgba(0,0,0,.4);z-index:50"><div style="background:#fff;margin:120px auto;width:360px;padding:20px">Join our club<button>Sign in</button><button aria-label="Close Drawer" onclick="document.getElementById('d').remove()">×</button></div></div>`
        : `<div role="dialog" aria-modal="true" style="position:fixed;inset:0;background:rgba(0,0,0,.4);z-index:50"><div style="background:#fff;margin:120px auto;width:360px;padding:20px">Sign in to continue<button>Sign in</button><button>Accept all</button></div></div>`;
    const srv = createServer((_q, res) => {
      res.setHeader('content-type', 'text/html');
      res.end(page(overlay));
    });
    const url = await listen(srv);
    const out = join(await mkdtemp(join(tmpdir(), 'v12-overlay-')), 'run');
    let feedback: any;
    const ask = harness(plan, (i, n) => {
      if (n === 1) feedback = i.feedback;
      if (n === 0)
        return {
          state,
          goal: goal('go'),
          next: {
            type: 'act',
            browser: { type: 'click', ref: ref(i, (e) => e.text === 'Open details') },
            requirements: ['go'],
            fact: {
              description: 'Open details',
              target: 'Open details',
              value: null,
              expectedEffect: 'opened',
            },
          },
        };
      if (kind === 'closable' && n === 1)
        return {
          state,
          goal: goal('rec'),
          next: {
            type: 'capture',
            caption: 'r',
            captures: [
              {
                refs: [ref(i, (e) => e.text === 'Details opened')],
                name: 'result',
                requirements: ['rec'],
                subject: 'page',
                property: 'state',
              },
            ],
          },
        };
      if (kind === 'locked')
        return {
          state,
          goal: goal('go'),
          next: {
            type: 'stop',
            reason: 'A sign-in dialog covers the page with no close control.',
            blocker: 'sign-in-wall',
          },
        };
      return { state, goal: goal('rec'), next: { type: 'finish' } };
    });
    try {
      const { result } = await runV12(
        { url: url + '/', scenario, ...base },
        { out, ask, usage: () => ({ calls: 0 }) },
      );
      const a = JSON.parse(await readFile(join(out, 'trace.json'), 'utf8')).find(
        (t: any) => t.id === 'a1',
      );
      if (kind === 'closable') {
        assert.equal(result.status, 'passed', result.error ?? '');
        assert.match(JSON.stringify(a.presented?.closed), /Close/);
      } else {
        assert.equal(a.status, 'failed');
        assert.match(String(a.error), /covered by overlay/);
        assert.match(String(feedback?.receipt?.error ?? JSON.stringify(feedback)), /covered/);
        const caps = JSON.parse(await readFile(join(out, 'captures.json'), 'utf8'));
        assert.equal(caps.length, 0);
        assert.ok(!a.actual?.dispatched, 'the covered button was never activated');
      }
    } finally {
      srv.close();
    }
  }
});

test('review presentation: pointer and select list are drawn on the page, ignored by effect detection, and removed', async () => {
  const browser = await chromium.launch({ headless: true });
  const p = await browser.newPage();
  try {
    await p.setContent(
      '<select id="s"><option>Small</option><option>Medium</option><option>Large</option></select><button id="b">Go</button>',
    );
    await p.evaluate(SHOW_SCRIPT);
    const m0 = await mutationCount(p);
    await showPointer(p, 40, 40, true);
    assert.equal(
      await p.evaluate('getComputedStyle(document.getElementById("__qa_cursor")).opacity'),
      '1',
    );
    const el = (await p.$('#s'))!;
    const shown = showSelect(p, el, 'Large');
    await p.waitForTimeout(1050);
    const rows = (await p.evaluate(
      `[...document.querySelectorAll('[data-qa-presentation] div')].map(d=>d.textContent)`,
    )) as string[];
    assert.ok(rows.includes('Large'), 'the opened list is drawn: ' + JSON.stringify(rows));
    await shown;
    assert.equal(
      await p.evaluate(
        `document.querySelectorAll('[data-qa-presentation]:not(#__qa_cursor)').length`,
      ),
      0,
      'list removed after',
    );
    await showHide(p);
    assert.equal(await mutationCount(p), m0, 'presentation does not count as a page effect');
    const r = await present(p, (await p.$('#b'))!);
    assert.equal(r.clear, true);
  } finally {
    await browser.close();
  }
});

test('never presses a drawer\'s own Continue to "uncover" a control that lives inside that drawer', async () => {
  const browser = await chromium.launch({ headless: true });
  const p = await browser.newPage();
  try {
    await p.setContent(`<p id="cart">0 items</p><div role="dialog" style="position:fixed;right:0;top:0;bottom:0;width:380px;background:#fff;border-left:1px solid #000;z-index:20;padding:16px">
   <h2>Set your shopping method</h2><label style="position:relative;display:block"><input type="radio" name="m" id="dm" style="position:absolute;opacity:0;width:1px;height:1px"><span style="display:inline-block;width:18px;height:18px;border:1px solid #333"></span> Deliver to me</label>
   <button onclick="document.getElementById('cart').textContent='1 item'">Continue</button><button aria-label="Close Drawer">×</button></div>`);
    const r = await present(p, (await p.$('#dm'))!);
    assert.equal(r.clear, true);
    assert.deepEqual(r.closed, []);
    assert.equal(await p.textContent('#cart'), '0 items', "the drawer's Continue was not pressed");
  } finally {
    await browser.close();
  }
});

test('planning: a near-verbatim checklist quote is snapped to the request span it was copied from', () => {
  const scenario =
    'Find its dimensions and product details, then find the returns policy through the website’s navigation. Do not sign in.';
  const plan = {
    obligations: [
      { id: 'nav', sourceQuote: 'then find its returns policy through the website’s navigation.' },
      { id: 'ok', sourceQuote: 'Do not sign in' },
      { id: 'far', sourceQuote: 'open the cart and pay with a card' },
    ],
  };
  const { snapped } = snapQuotes(plan, scenario);
  assert.equal(
    plan.obligations[0].sourceQuote,
    'then find the returns policy through the website’s navigation',
  );
  assert.ok(scenario.includes(plan.obligations[0].sourceQuote));
  assert.equal(plan.obligations[1].sourceQuote, 'Do not sign in');
  assert.equal(
    plan.obligations[2].sourceQuote,
    'open the cart and pay with a card',
    'loose paraphrases are left for the validator',
  );
  assert.equal(snapped.length, 1);
});

test('iframe content: observed in page coordinates, not falsely occluded, and presented in its own frame', async () => {
  const srv = createServer((req, res) => {
    res.setHeader('content-type', 'text/html');
    if (req.url?.startsWith('/inner'))
      return res.end(
        '<!doctype html><body style="margin:0"><button id="close" style="margin:5px">×</button><p>Inner popup</p>',
      );
    res.end(
      `<!doctype html><body style="margin:0"><header style="position:sticky;top:0;height:60px;background:#ddd;z-index:5">Docs header</header><div style="height:300px"></div><iframe src="/inner" style="width:600px;height:300px;border:0;display:block"></iframe><div style="height:1200px"></div>`,
    );
  });
  const url = await listen(srv);
  const browser = await chromium.launch({ headless: true });
  const p = await browser.newPage({ viewport: { width: 1000, height: 700 } });
  try {
    await p.goto(url + '/');
    await p.waitForTimeout(300);
    const { observePage } = await import('../src/web/browser/observe.js');
    await p.waitForFunction(
      'document.querySelector("iframe").contentDocument?.querySelector("#close")',
    );
    const { index } = await observePage(p);
    const btn = index.find((e) => e.tag === 'button' && !!e.frame);
    assert.ok(
      btn,
      'iframe button observed: ' + JSON.stringify(index.map((e) => [e.tag, e.text, e.frame])),
    );
    assert.ok(
      btn!.box.y >= 300,
      'page coordinates include the iframe offset: ' + JSON.stringify(btn!.box),
    );
    assert.ok(!btn!.occluded, 'not falsely occluded');
    const { resolveRef } = await import('../src/web/browser/observe.js');
    const el = await resolveRef(p, btn!.ref);
    const r = await present(p, el);
    assert.equal(r.clear, true, JSON.stringify(r));
    assert.deepEqual(r.closed, []);
    assert.ok(
      r.point!.y > 60 && r.point!.y < 700,
      'point in page coordinates, below the header: ' + JSON.stringify(r.point),
    );
    const real = await el.boundingBox();
    assert.ok(Math.abs(real!.y + real!.height / 2 - r.point!.y) < 3, 'point matches the real box');
  } finally {
    await browser.close();
    srv.close();
  }
});

test('present: a full-screen sign-in modal with no close control is dismissed by Escape or a click on its empty backdrop, never through sign-in', async () => {
  // mode: esc = closes on Escape; outside = closes on a backdrop click; stuck = closes on neither.
  const modal = (
    mode: string,
  ) => `<!doctype html><body style="margin:0;font:16px sans-serif"><input id="q" aria-label="Keywords" style="margin:120px 40px;width:400px">
 <div id="wrap" style="position:fixed;inset:0;z-index:10"><div id="veil" style="position:absolute;inset:0;top:200px;background:rgba(0,0,0,.4)"></div>
 <div role="dialog" style="position:absolute;left:400px;top:220px;width:400px;height:300px;background:#fff"><h3>Sign in to find jobs</h3><button id="si">Continue with Google</button><button>Sign in</button></div></div>
 <script>let signedIn=false;document.getElementById('si').onclick=()=>{signedIn=true;};
 ${mode === 'esc' ? "addEventListener('keydown',e=>{if(e.key==='Escape')document.getElementById('wrap').remove();});" : ''}
 ${mode === 'outside' ? "document.getElementById('wrap').addEventListener('click',e=>{if(!e.target.closest('[role=dialog]'))document.getElementById('wrap').remove();});" : ''}</script>`;
  const browser = await chromium.launch();
  try {
    for (const mode of ['esc', 'outside', 'stuck']) {
      const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
      await page.setContent(modal(mode));
      const el = (await page.$('#q'))!;
      const p = await present(page, el);
      assert.equal(await page.evaluate('signedIn'), false, mode + ': sign-in never pressed');
      if (mode === 'esc') {
        assert.equal(p.clear, true);
        assert.match(p.closed.join(' '), /Escape/);
      }
      if (mode === 'outside') {
        assert.equal(p.clear, true, JSON.stringify(p));
        assert.match(p.closed.join(' '), /click outside the panel/);
      }
      if (mode === 'stuck') {
        assert.equal(p.clear, false);
        assert.match(p.closed.join(' '), /Escape.*click outside/);
      }
      await page.close();
    }
  } finally {
    await browser.close();
  }
});
