import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { runV12 } from '../src/run.js';
import { resolveSignature, signatureOf, changedParams, requestParams } from '../src/warm/core.js';
import { compileWarmLockV12 as compileWarmLock } from '../src/warm/lock.js'; // what the V12 CLI compiles with
import { withOrdinals, observePage, type ObservedElement } from '../src/web/browser/observe.js';
import { chromium } from 'playwright';
import type { Ask } from '../src/model/ask.js';

// ---------- shared scripted harness ----------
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

// ---------- Fix 1: typed fields are committed ----------
test('commits typed fields: a calculator that recalculates on change/blur shows the new value before it is read', async () => {
  const srv = createServer((_q, res) => {
    res.setHeader('content-type', 'text/html');
    res.end(`<!doctype html><title>Calc</title>
<label>Monthly fee <input id="fee" aria-label="Monthly fee" value="15"></label><p>Repayment: <span id="out">$3,612</span></p>
<script>const f=document.getElementById('fee');f.addEventListener('change',()=>{document.getElementById('out').textContent='$'+(3597+Number(f.value||0)).toLocaleString('en-US');});</script>`);
  });
  const url = await listen(srv),
    out = join(await mkdtemp(join(tmpdir(), 'v12-commit-')), 'run');
  const plan = {
    obligations: [
      {
        id: 'fee',
        kind: 'action',
        requirement: 'Set the fee to 0',
        sourceQuote: 'set the fee to 0',
        phase: 'checkpoint',
        dependsOn: [],
      },
      {
        id: 'result',
        kind: 'observation',
        requirement: 'Record the repayment',
        sourceQuote: 'record the repayment',
        phase: 'checkpoint',
        dependsOn: [],
      },
    ],
  };
  let captured = '';
  const ask = harness(plan, (i, n) =>
    n === 0
      ? {
          state,
          goal: goal('fee'),
          next: {
            type: 'act',
            browser: { type: 'fill', ref: ref(i, (e) => e.tag === 'input'), text: '0' },
            requirements: ['fee'],
            fact: {
              description: 'Set fee',
              target: 'fee',
              value: '0',
              expectedEffect: 'recalculated',
            },
          },
        }
      : n === 1
        ? {
            state,
            goal: goal('result'),
            next: {
              type: 'capture',
              caption: 'repayment',
              captures: [
                {
                  refs: [ref(i, (e) => e.text.startsWith('$'))],
                  name: 'repayment',
                  requirements: ['result'],
                  subject: 'calc',
                  property: 'repayment',
                },
              ],
            },
          }
        : ((captured = i.saved.captures[0]),
          { state, goal: goal('result'), next: { type: 'finish' } }),
  );
  try {
    const { result } = await runV12(
      {
        url: url + '/',
        scenario: 'Open the calculator, set the fee to 0 and record the repayment.',
        ...base,
      },
      { out, ask, usage: () => ({ calls: 0 }) },
    );
    assert.equal(result.status, 'passed', result.error ?? '');
    assert.match(captured, /\$3,597/, 'value read after the commit: ' + captured);
    const trace = JSON.parse(await readFile(join(out, 'trace.json'), 'utf8'));
    assert.equal(trace.find((t: any) => t.op === 'act').receipt.input.committed, true);
    assert.ok(
      (await readdir(join(out, 'focus'))).some((f) => f.endsWith('.png')),
      'a focus crop is saved by default',
    );
  } finally {
    srv.close();
  }
});

// ---------- Fix 4: matching ----------
const el = (o: Partial<ObservedElement>): ObservedElement =>
  ({
    ref: 'e0',
    tag: 'button',
    role: null,
    name: '',
    text: '',
    box: { x: 0, y: 0, width: 20, height: 20 },
    inViewport: true,
    interactive: true,
    ...o,
  }) as ObservedElement;
test('warm matching: class-free group anchor for unlabeled controls, labels with live counts, labelled items never matched by position alone', () => {
  const cold = withOrdinals([
    el({
      ref: 'e1',
      group: 'Children',
      landmark: 'form[Search]',
      sig: { classes: ['aa11'] },
      box: { x: 10, y: 10, width: 20, height: 20 },
    }),
    el({
      ref: 'e2',
      group: 'Children',
      landmark: 'form[Search]',
      sig: { classes: ['aa11'] },
      box: { x: 60, y: 10, width: 20, height: 20 },
    }),
    el({
      ref: 'e3',
      tag: 'label',
      text: 'Very good: 8+ 938 Based on guest reviews',
      sig: { classes: ['f1'] },
      box: { x: 0, y: 200, width: 200, height: 20 },
    }),
    el({
      ref: 'e4',
      tag: 'a',
      text: 'Shangri-La Sydney',
      group: 'Results',
      box: { x: 0, y: 400, width: 200, height: 20 },
    }),
  ]);
  const plus = signatureOf(cold[1]),
    filter = signatureOf(cold[2]),
    hotel = signatureOf(cold[3]);
  const live = withOrdinals([
    el({
      ref: 'e9',
      group: 'Children',
      landmark: 'form[Search]',
      sig: { classes: ['zz99'] },
      box: { x: 10, y: 10, width: 20, height: 20 },
    }),
    el({
      ref: 'e10',
      group: 'Children',
      landmark: 'form[Search]',
      sig: { classes: ['zz99'] },
      box: { x: 60, y: 10, width: 20, height: 20 },
    }),
    el({
      ref: 'e11',
      tag: 'label',
      text: 'Very good: 8+ 319 Based on guest reviews',
      sig: { classes: ['q2'] },
      box: { x: 0, y: 200, width: 200, height: 20 },
    }),
    el({
      ref: 'e12',
      tag: 'a',
      text: 'Four Seasons Sydney',
      group: 'Results',
      box: { x: 0, y: 400, width: 200, height: 20 },
    }),
  ]);
  const r1 = resolveSignature(live, plus, 'identity');
  assert.equal(r1.status, 'unique');
  assert.equal(
    (r1 as any).element.ref,
    'e10',
    'second button of the Children group despite new classes',
  );
  const r2 = resolveSignature(live, filter, 'identity');
  assert.equal(r2.status, 'unique');
  assert.match((r2 as any).basis, /text-digits/);
  const r3 = resolveSignature(live, hotel, 'identity');
  assert.equal(
    r3.status,
    'missing',
    'a different named item at the same position is not the saved one',
  );
  assert.ok(
    (r3 as any).near?.some((e: any) => e.ref === 'e12'),
    'but it is offered as a near candidate for the vision check',
  );
  assert.match((r3 as any).basis, /best: a "Four Seasons Sydney" scored/);
});

test('warm matching: a specific label in another section still matches; a generic "+" in another group does not', () => {
  // Saved: "Free cancellation 1238" filter whose inferred group was later renamed; the page lists it twice (popular + own section).
  const saved = signatureOf(
    withOrdinals([
      el({
        ref: 'e1',
        tag: 'label',
        role: 'checkbox',
        text: 'Free cancellation 1238',
        group: 'Popular filters',
        sig: { classes: ['k1'] },
      }),
    ])[0],
  );
  const live = withOrdinals([
    el({
      ref: 'e7',
      tag: 'label',
      role: 'checkbox',
      text: '5 stars 74',
      group: 'Property rating',
      sig: { classes: ['k2'] },
    }),
    el({
      ref: 'e8',
      tag: 'label',
      role: 'checkbox',
      text: 'Free cancellation 1102',
      group: 'Reservation policy',
      sig: { classes: ['k2'] },
      box: { x: 0, y: 300, width: 200, height: 20 },
    }),
  ]);
  const r = resolveSignature(live, saved, 'identity');
  assert.equal(r.status, 'unique', JSON.stringify(r));
  assert.equal((r as any).element.ref, 'e8');
  assert.doesNotMatch((r as any).basis, /other-group/);
  // A generic label is identified by its group: the Rooms "+" is not the Children "+".
  const plus = signatureOf(withOrdinals([el({ ref: 'e1', text: '+', group: 'Children' })])[0]);
  const r2 = resolveSignature(
    withOrdinals([el({ ref: 'e5', text: '+', group: 'Rooms' })]),
    plus,
    'identity',
  );
  assert.equal(r2.status, 'missing');
  // A same-label twin still inside the saved group wins over the copy elsewhere.
  const search = signatureOf(
    withOrdinals([el({ ref: 'e1', text: 'Search', group: 'Search properties' })])[0],
  );
  const r3 = resolveSignature(
    withOrdinals([
      el({ ref: 'e5', text: 'Search', group: 'Search in your own words' }),
      el({
        ref: 'e6',
        text: 'Search',
        group: 'Search properties',
        box: { x: 0, y: 90, width: 20, height: 20 },
      }),
    ]),
    search,
    'identity',
  );
  assert.equal((r3 as any).element?.ref, 'e6');
  const r4 = resolveSignature(
    withOrdinals([el({ ref: 'e5', text: 'Search', group: 'Search in your own words' })]),
    search,
    'identity',
  );
  assert.equal(
    r4.status,
    'unique',
    'the only Search button is used; the checkpoint verifies the result',
  );
});

test('observe: a filter option is not grouped under its neighbouring option label', async () => {
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  try {
    await page.setContent(`<h3>Popular filters</h3><div><div><label><input type="checkbox"> Superb: 9+ 458</label></div><div><label><input type="checkbox"> Free cancellation 1238</label></div></div>
<fieldset><legend>Reservation policy</legend><div><label><input type="checkbox"> Free cancellation 1238</label></div></fieldset>`);
    const { index } = await observePage(page);
    const inputs = index.filter((e) => e.tag === 'input');
    assert.equal(inputs.length, 3);
    assert.ok(
      inputs.every((e) => !/Superb|Free cancellation/.test(e.group ?? '')),
      'never grouped under a sibling option: ' + JSON.stringify(inputs.map((e) => e.group)),
    );
    assert.equal(inputs[2].group, 'Reservation policy');
  } finally {
    await browser.close();
  }
});

test('replay checkpoint params ignore tracking noise and keep request values', () => {
  assert.deepEqual(
    changedParams(
      'https://x.test/s?ss=Sydney&label=gen1&srpvid=abc',
      'https://x.test/s?ss=Sydney&checkin=2026-11-17&checkout=2026-11-20&label=gen2&srpvid=def&sb_dates_epoch=1791333450481&nflt=fc%3D2',
    ),
    { checkin: '2026-11-17', checkout: '2026-11-20', nflt: 'fc=2' },
  );
  assert.equal(changedParams('https://x.test/a?q=1', 'https://x.test/a?q=1'), undefined);
});

// ---------- Fix 3: replay checkpoints catch a lost click ----------
const stay = (cfg: { loseFirstClick: boolean }) =>
  createServer((req, res) => {
    const u = new URL(req.url!, 'http://x');
    res.setHeader('content-type', 'text/html');
    if (u.pathname === '/results')
      return res.end(
        `<!doctype html><title>Results</title><h1 id="h">Stay ${u.searchParams.get('checkin')} to ${u.searchParams.get('checkout')}</h1>`,
      );
    const lose = cfg.loseFirstClick;
    cfg.loseFirstClick = false; // a flaky click happens once, not on every visit
    res.end(`<!doctype html><title>Search</title><div role="group" aria-label="Dates"><button id="d17">17 Nov</button><button id="d20">20 Nov</button></div><p id="sel">none</p><button id="go">Search</button>
<script>let ci='',co='',lose=${lose};const pick=d=>{if(lose){lose=false;document.getElementById('sel').textContent='busy';return;}if(!ci)ci=d;else co=d;document.getElementById('sel').textContent=ci+' '+co;};
document.getElementById('d17').onclick=()=>pick('2026-11-17');document.getElementById('d20').onclick=()=>pick('2026-11-20');
document.getElementById('go').onclick=()=>{location.href='/results?checkin='+ci+'&checkout='+co;};</script>`);
  });
test('replay checkpoint: a lost click that changes the searched dates is caught and completed by the fallback', async () => {
  const cfg = { loseFirstClick: false };
  const srv = stay(cfg);
  const url = await listen(srv);
  const dir = await mkdtemp(join(tmpdir(), 'v12-ckpt-'));
  const plan = {
    obligations: [
      {
        id: 'search',
        kind: 'action',
        requirement: 'Search 17 to 20 Nov',
        sourceQuote: 'Search 17 to 20 Nov',
        phase: 'checkpoint',
        dependsOn: [],
      },
      {
        id: 'dates',
        kind: 'observation',
        requirement: 'Record the searched stay',
        sourceQuote: 'record the searched stay',
        phase: 'checkpoint',
        dependsOn: [],
      },
    ],
  };
  const act = (i: any, label: string, desc: string) => ({
    type: 'act',
    browser: { type: 'click', ref: ref(i, (e) => e.text === label) },
    requirements: ['search'],
    fact: { description: desc, target: label, value: null, expectedEffect: desc },
  });
  const cold = harness(
    plan,
    (i, n) =>
      n === 0
        ? {
            state,
            goal: goal('search'),
            next: {
              type: 'batch',
              operations: [act(i, '17 Nov', 'check-in'), act(i, '20 Nov', 'check-out')],
            },
          }
        : n === 1
          ? { state, goal: goal('search'), next: act(i, 'Search', 'search') }
          : n === 2
            ? {
                state,
                goal: goal('dates'),
                next: {
                  type: 'capture',
                  caption: 'stay',
                  captures: [
                    {
                      refs: [ref(i, (e) => e.text.startsWith('Stay'))],
                      name: 'stay',
                      requirements: ['dates'],
                      subject: 'results',
                      property: 'dates',
                    },
                  ],
                },
              }
            : { state, goal: goal('dates'), next: { type: 'finish' } },
    (i: any) => verify(i),
  );
  const verify = (i: any) => ({
    checks: i.assigned.map((o: any) => {
      const c = [...(i.captures as any[])].reverse().find((c) => c.name === 'stay');
      const ok = !!c && /2026-11-17 to 2026-11-20/.test(String(c.value ?? ''));
      return {
        id: o.id,
        status: o.id === 'dates' ? (ok ? 'verified' : 'missing') : 'verified',
        reason: 'scripted ' + String(c?.value),
        sources: c ? [c.id] : [],
      };
    }),
  });
  try {
    const c = await runV12(
      { url: url + '/', scenario: 'Search 17 to 20 Nov and record the searched stay.', ...base },
      { out: join(dir, 'cold'), ask: cold, usage: () => ({ calls: 0 }) },
    );
    assert.equal(c.result.status, 'passed', c.result.error ?? '');
    const lock = await compileWarmLock(
      join(dir, 'cold'),
      harness(plan, () => null),
    );
    const search = lock.steps.find((s: any) => s.intent?.description === 'search') as any;
    assert.deepEqual(search.expect.params, { checkin: '2026-11-17', checkout: '2026-11-20' });
    assert.ok(
      lock.steps.every((s: any) => s.kind !== 'act' || s.visual),
      'every act step has its saved look',
    );
    cfg.loseFirstClick = true;
    let fallbackSaw: any = null;
    let fallbacks = 0;
    const warmAsk = harness(
      plan,
      (i) => {
        fallbacks++;
        if (fallbacks === 1) fallbackSaw = i.warmStep?.unresolved;
        const d = { uiChange: null, state, goal: goal('search') };
        // 1st answer claims done without fixing anything: the engine must re-open the step.
        if (fallbacks === 1)
          return {
            ...d,
            stepStatus: 'done',
            next: {
              type: 'act',
              browser: { type: 'wait', seconds: 1 },
              requirements: ['search'],
              fact: { description: 'wait', target: 'page', value: null, expectedEffect: 'none' },
            },
          };
        // Then recover like a person: back to the search page, re-pick both dates, search again.
        if (i.observation.title === 'Results')
          return {
            ...d,
            stepStatus: 'in-progress',
            next: {
              type: 'act',
              browser: { type: 'revisit', url: url + '/' },
              requirements: ['search'],
              fact: {
                description: 'Reopen the search page',
                target: 'browser',
                value: null,
                expectedEffect: 'search page',
              },
            },
          };
        return {
          ...d,
          stepStatus: 'done',
          next: {
            type: 'batch',
            operations: [
              act(i, '17 Nov', 'check-in'),
              act(i, '20 Nov', 'check-out'),
              act(i, 'Search', 'search'),
            ],
          },
        };
      },
      verify,
    );
    const w = await runV12(
      { url: url + '/', scenario: 'Search 17 to 20 Nov and record the searched stay.', ...base },
      {
        out: join(dir, 'warm'),
        ask: warmAsk,
        usage: () => ({ calls: 0 }),
        warm: lock,
        policy: 'adaptive',
      },
    );
    assert.equal(fallbackSaw?.reason, 'checkpoint-mismatch');
    assert.equal(fallbackSaw.detail.expected['url.checkin'], '2026-11-17');
    assert.equal(fallbackSaw.detail.actual['url.checkin'], '2026-11-20');
    assert.equal(w.result.status, 'passed', w.result.error ?? '');
    assert.equal(
      fallbacks,
      3,
      'a false "done" re-opens the step, then the real recovery completes it',
    );
    assert.equal((w.result as any).warm.checkpointMisses, 2);
    assert.ok(
      w.result.captures.some((c: any) => /2026-11-17 to 2026-11-20/.test(c.value)),
      'the recorded stay has the requested dates',
    );
  } finally {
    srv.close();
  }
});

// ---------- Fix 4b: vision self-heal ----------
const shopBtn = (cfg: { renamed: boolean }) =>
  createServer((req, res) => {
    const u = new URL(req.url!, 'http://x');
    res.setHeader('content-type', 'text/html');
    if (u.pathname === '/done')
      return res.end('<!doctype html><title>Done</title><p id="m">Added one child</p>');
    const g = cfg.renamed ? 'Kids' : 'Children';
    const plus = cfg.renamed ? 'Add' : '+';
    res.end(
      `<!doctype html><title>Guests</title><form aria-label="Search" onsubmit="return false"><div role="group" aria-label="${g}"><span>${g}</span><button type="button">−</button><button type="button" onclick="location.href='/done'">${plus}</button></div><div role="group" aria-label="Rooms"><button type="button">−</button><button type="button">+</button></div></form>`,
    );
  });
test('vision self-heal: a low-scoring control is confirmed against its saved look; then the full screen; then the controller', async () => {
  for (const [answer, locate] of [
    [1, 0],
    [0, 1],
    [0, 0],
  ]) {
    const cfg = { renamed: false };
    const srv = shopBtn(cfg);
    const url = await listen(srv);
    const dir = await mkdtemp(join(tmpdir(), 'v12-heal-'));
    const plan = {
      obligations: [
        {
          id: 'add',
          kind: 'action',
          requirement: 'Add one child',
          sourceQuote: 'Add one child',
          phase: 'checkpoint',
          dependsOn: [],
        },
        {
          id: 'msg',
          kind: 'observation',
          requirement: 'Record the confirmation',
          sourceQuote: 'record the confirmation',
          phase: 'checkpoint',
          dependsOn: [],
        },
      ],
    };
    const coldDecide = (i: any, n: number) =>
      n === 0
        ? {
            state,
            goal: goal('add'),
            next: {
              type: 'act',
              browser: {
                type: 'click',
                ref: i.observation.elements.filter(
                  (e: any) => e.tag === 'button' && e.group === 'Children',
                )[1].ref,
              },
              requirements: ['add'],
              fact: {
                description: 'Add child',
                target: 'Children +',
                value: null,
                expectedEffect: 'one child',
              },
            },
          }
        : n === 1
          ? {
              state,
              goal: goal('msg'),
              next: {
                type: 'capture',
                caption: 'm',
                captures: [
                  {
                    refs: [ref(i, (e) => e.text === 'Added one child')],
                    name: 'msg',
                    requirements: ['msg'],
                    subject: 'done',
                    property: 'message',
                  },
                ],
              },
            }
          : { state, goal: goal('msg'), next: { type: 'finish' } };
    try {
      const c = await runV12(
        { url: url + '/', scenario: 'Add one child and record the confirmation.', ...base },
        { out: join(dir, 'cold'), ask: harness(plan, coldDecide), usage: () => ({ calls: 0 }) },
      );
      assert.equal(c.result.status, 'passed', c.result.error ?? '');
      const lock = await compileWarmLock(
        join(dir, 'cold'),
        harness(plan, () => null),
      );
      cfg.renamed = true;
      let healAsked = 0,
        decides = 0,
        locateAsked = 0;
      const ask = harness(
        plan,
        (i) => {
          decides++;
          const b = i.observation.elements.filter(
            (e: any) => e.tag === 'button' && e.group === 'Kids',
          )[1];
          return {
            stepStatus: 'done',
            uiChange: 'group renamed',
            state,
            goal: goal('add'),
            next: {
              type: 'act',
              browser: { type: 'click', ref: b.ref },
              requirements: ['add'],
              fact: {
                description: 'Add child',
                target: 'Kids +',
                value: null,
                expectedEffect: 'one child',
              },
            },
          };
        },
        undefined,
        (p, i) => {
          if (p === 'warm-locate') {
            locateAsked++;
            const m = i.marks.find((m: any) => m.group === 'Kids' && m.label === 'Add');
            assert.ok(m, 'the control is marked on the screen');
            return { mark: locate ? m.n : 0, confidence: 'high', reason: 'scripted' };
          }
          if (p !== 'warm-heal') return undefined;
          healAsked++;
          assert.ok(i.candidates.length >= 1);
          const kids = i.candidates.find((c: any) => c.group === 'Kids' && c.label === 'Add');
          if (answer) assert.ok(kids, 'the renamed control is among the candidates');
          return {
            match: answer ? kids.n : 0,
            confidence: 'high',
            reason: answer ? 'same add-child button, group renamed' : 'none match',
          };
        },
      );
      const w = await runV12(
        { url: url + '/', scenario: 'Add one child and record the confirmation.', ...base },
        {
          out: join(dir, 'warm'),
          ask,
          usage: () => ({ calls: 0 }),
          warm: lock,
          policy: 'adaptive',
        },
      );
      assert.equal(w.result.status, 'passed', w.result.error ?? '');
      assert.equal(healAsked, 1);
      const heals = JSON.parse(await readFile(join(dir, 'warm', 'heals.json'), 'utf8'));
      assert.ok(heals[0].saved && heals[0].candidates.length >= 1);
      if (answer === 1) {
        assert.equal(decides, 0, 'healed step replayed without the controller');
        assert.ok(heals[0].accepted);
        assert.equal(locateAsked, 0);
      } else if (locate) {
        assert.equal(decides, 0, 'full-screen locate replayed the step');
        assert.equal(locateAsked, 1);
        assert.ok(heals[1].accepted && heals[1].kind === 'locate');
        assert.ok(heals[1].screen);
        assert.equal((w.result as any).warm.visionLocates.accepted, 1);
      } else {
        assert.equal(decides, 1, 'declined heal and locate fall back to the controller');
        assert.ok(!heals[0].accepted);
        assert.equal(locateAsked, 1);
      }
    } finally {
      srv.close();
    }
  }
});

test('warm: a fallback that completes its step and says finish resumes the saved route instead of ending the run', async () => {
  const cfg = { renamed: false };
  const srv = shopBtn(cfg);
  const url = await listen(srv);
  const dir = await mkdtemp(join(tmpdir(), 'v12-resume-'));
  const plan = {
    obligations: [
      {
        id: 'add',
        kind: 'action',
        requirement: 'Add one child',
        sourceQuote: 'Add one child',
        phase: 'checkpoint',
        dependsOn: [],
      },
      {
        id: 'msg',
        kind: 'observation',
        requirement: 'Record the confirmation',
        sourceQuote: 'record the confirmation',
        phase: 'checkpoint',
        dependsOn: [],
      },
    ],
  };
  const coldDecide = (i: any, n: number) =>
    n === 0
      ? {
          state,
          goal: goal('add'),
          next: {
            type: 'act',
            browser: {
              type: 'click',
              ref: i.observation.elements.filter(
                (e: any) => e.tag === 'button' && e.group === 'Children',
              )[1].ref,
            },
            requirements: ['add'],
            fact: {
              description: 'Add child',
              target: 'Children +',
              value: null,
              expectedEffect: 'one child',
            },
          },
        }
      : n === 1
        ? {
            state,
            goal: goal('msg'),
            next: {
              type: 'capture',
              caption: 'm',
              captures: [
                {
                  refs: [ref(i, (e) => e.text === 'Added one child')],
                  name: 'msg',
                  requirements: ['msg'],
                  subject: 'done',
                  property: 'message',
                },
              ],
            },
          }
        : { state, goal: goal('msg'), next: { type: 'finish' } };
  try {
    const c = await runV12(
      { url: url + '/', scenario: 'Add one child and record the confirmation.', ...base },
      { out: join(dir, 'cold'), ask: harness(plan, coldDecide), usage: () => ({ calls: 0 }) },
    );
    assert.equal(c.result.status, 'passed', c.result.error ?? '');
    const lock = await compileWarmLock(
      join(dir, 'cold'),
      harness(plan, () => null),
    );
    cfg.renamed = true;
    let decides = 0,
      verifies = 0;
    const ask = harness(
      plan,
      (i, n) => {
        decides++;
        if (n === 0)
          return {
            stepStatus: 'in-progress',
            uiChange: 'group renamed',
            state,
            goal: goal('add'),
            next: {
              type: 'act',
              browser: {
                type: 'click',
                ref: i.observation.elements.filter(
                  (e: any) => e.tag === 'button' && e.group === 'Kids',
                )[1].ref,
              },
              requirements: ['add'],
              fact: {
                description: 'Add child',
                target: 'Kids Add',
                value: null,
                expectedEffect: 'one child',
              },
            },
          };
        return {
          stepStatus: 'done',
          uiChange: null,
          state,
          goal: goal('add'),
          next: { type: 'finish' },
        };
      },
      (i) => {
        verifies++;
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
      },
      (p) =>
        p === 'warm-heal'
          ? { match: 0, confidence: 'high', reason: 'none' }
          : p === 'warm-locate'
            ? { mark: 0, confidence: 'high', reason: 'none' }
            : undefined,
    );
    const w = await runV12(
      { url: url + '/', scenario: 'Add one child and record the confirmation.', ...base },
      { out: join(dir, 'warm'), ask, usage: () => ({ calls: 0 }), warm: lock, policy: 'adaptive' },
    );
    assert.equal(w.result.status, 'passed', w.result.error ?? '');
    assert.ok(decides <= 2, 'decides ' + decides);
    // Resumed either by the controller's finish (finish-resumed) or, since 2026-11-05, as soon as the next saved control is on the page (resumed).
    assert.ok(
      (w.result as any).warm.fallbacks.some(
        (f: any) =>
          f.reason === 'finish-resumed' || f.reason === 'resumed' || f.reason === 'resync',
      ),
      JSON.stringify((w.result as any).warm.fallbacks),
    );
    assert.ok(
      w.result.captures.some((c: any) => c.value === 'Added one child'),
      'the saved capture step was replayed after the resume',
    );
  } finally {
    srv.close();
  }
});

test('warm: a filter toggle that is already on is not clicked again (the click would switch it off)', async () => {
  const cfg = { remember: false };
  const srv = createServer((req, res) => {
    const u = new URL(req.url!, 'http://x');
    if (u.pathname === '/' && !u.search && cfg.remember) {
      res.statusCode = 302;
      res.setHeader('location', '/?nflt=fc%3D2');
      return res.end();
    }
    const on = u.searchParams.get('nflt') === 'fc=2';
    res.setHeader('content-type', 'text/html');
    res.end(
      `<!doctype html><title>Results</title><label><input type="checkbox" id="fc" ${on ? 'checked' : ''} onchange="location.href=this.checked?'/?nflt=fc%3D2':'/?nflt='"> Free cancellation</label><p id="st">Filter: ${on ? 'free cancellation' : 'none'}</p>`,
    );
  });
  const url = await listen(srv);
  const dir = await mkdtemp(join(tmpdir(), 'v12-toggle-'));
  const plan = {
    obligations: [
      {
        id: 'f',
        kind: 'action',
        requirement: 'Apply the free cancellation filter',
        sourceQuote: 'Apply the free cancellation filter',
        phase: 'checkpoint',
        dependsOn: [],
      },
      {
        id: 's',
        kind: 'observation',
        requirement: 'Record the active filter',
        sourceQuote: 'record the active filter',
        phase: 'checkpoint',
        dependsOn: [],
      },
    ],
  };
  const coldDecide = (i: any, n: number) =>
    n === 0
      ? {
          state,
          goal: goal('f'),
          next: {
            type: 'act',
            browser: { type: 'click', ref: ref(i, (e) => e.tag === 'input') },
            requirements: ['f'],
            fact: {
              description: 'Apply filter',
              target: 'Free cancellation',
              value: 'checked',
              expectedEffect: 'filtered',
            },
          },
        }
      : n === 1
        ? {
            state,
            goal: goal('s'),
            next: {
              type: 'capture',
              caption: 'st',
              captures: [
                {
                  refs: [ref(i, (e) => /^Filter:/.test(e.text))],
                  name: 'st',
                  requirements: ['s'],
                  subject: 'results',
                  property: 'filter',
                },
              ],
            },
          }
        : { state, goal: goal('s'), next: { type: 'finish' } };
  try {
    const c = await runV12(
      {
        url: url + '/',
        scenario: 'Apply the free cancellation filter and record the active filter.',
        ...base,
      },
      { out: join(dir, 'cold'), ask: harness(plan, coldDecide), usage: () => ({ calls: 0 }) },
    );
    assert.equal(c.result.status, 'passed', c.result.error ?? '');
    const lock = await compileWarmLock(
      join(dir, 'cold'),
      harness(plan, () => null),
    );
    assert.equal(
      (lock.steps.find((x: any) => x.kind === 'act') as any).expect.params?.nflt,
      'fc=2',
      'the compiler recorded the filter parameter',
    );
    cfg.remember = true;
    let decides = 0;
    const w = await runV12(
      {
        url: url + '/',
        scenario: 'Apply the free cancellation filter and record the active filter.',
        ...base,
      },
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
    assert.ok((w.result as any).warm.replayed.some((r: any) => r.skipped === 'already-applied'));
    assert.ok(w.result.captures.some((c: any) => c.value === 'Filter: free cancellation'));
  } finally {
    srv.close();
  }
});

// ---------- Fix 5: planning retry ----------
test('planning: a checklist quote that stays non-verbatim after the shared repairs gets one more planning round', async () => {
  const srv = createServer((_q, res) => {
    res.setHeader('content-type', 'text/html');
    res.end('<!doctype html><title>Page</title><h1>Hello</h1>');
  });
  const url = await listen(srv);
  const good = {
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
  const bad = {
    obligations: [
      {
        id: 'h',
        kind: 'observation',
        requirement: 'Record the heading',
        sourceQuote: 'note the page title',
        phase: 'checkpoint',
        dependsOn: [],
      },
    ],
  };
  let plans = 0;
  const ask = harness(
    good,
    (i, n) =>
      n === 0
        ? {
            state,
            goal: goal('h'),
            next: {
              type: 'capture',
              caption: 'h',
              captures: [
                {
                  refs: [ref(i, (e) => e.text === 'Hello')],
                  name: 'h',
                  requirements: ['h'],
                  subject: 'page',
                  property: 'heading',
                },
              ],
            },
          }
        : { state, goal: goal('h'), next: { type: 'finish' } },
    undefined,
    (p) => {
      if (p === 'plan' || p === 'plan-validation-repair') {
        plans++;
        return plans <= 3 ? bad : good;
      }
      return undefined;
    },
  );
  try {
    const out = join(await mkdtemp(join(tmpdir(), 'v12-planretry-')), 'run');
    const { result } = await runV12(
      { url: url + '/', scenario: 'Open the page and record the heading.', ...base },
      { out, ask, usage: () => ({ calls: 0 }) },
    );
    assert.equal(result.status, 'passed', result.error ?? '');
    assert.equal(plans, 4);
    const rec = JSON.parse(await readFile(join(out, 'recoveries.json'), 'utf8'));
    assert.ok(rec.some((r: any) => r.reason === 'plan-quote-retry'));
  } finally {
    srv.close();
  }
});

test('checkpoints keep request values only, not layout or tracking flags', () => {
  const p = {
    ss: 'Sydney, New South Wales (Sydney Region), Australia',
    efdco: '1',
    lang: 'en-gb',
    sb: '1',
    dest_id: '-1603135',
    dest_type: 'city',
    ac_position: '0',
    ac_click_type: 'b',
    search_selected: 'true',
    ac_suggestion_list_length: '10',
    checkin: '2026-11-17',
    checkout: '2026-11-20',
    group_adults: '2',
    no_rooms: '1',
    group_children: '1',
    age: '7',
    nflt: 'fc=2;review_score=80',
  };
  assert.deepEqual(
    requestParams(
      p,
      'As a guest, search for a stay in Sydney, Australia for two adults and one child',
    ),
    {
      ss: p.ss,
      checkin: p.checkin,
      checkout: p.checkout,
      group_adults: '2',
      no_rooms: '1',
      group_children: '1',
      age: '7',
      nflt: p.nflt,
    },
  );
});
