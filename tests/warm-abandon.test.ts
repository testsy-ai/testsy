import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { runV12 } from '../src/run.js';
import { compileWarmLockV12 as compileWarmLock } from '../src/warm/lock.js';
import type { Ask } from '../src/model/ask.js';

// A small shop: home → category → product → measurements. After the cold run the site is "redesigned": the home page
// redirects to a welcome route with none of the saved controls. The warm replay must notice at the first step that the
// page is a different route (no model call) and stop with lock_stale, instead of asking the controller step after step.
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
const plan = {
  obligations: [
    {
      id: 'open',
      kind: 'action',
      requirement: 'Open a desk product',
      sourceQuote: 'open a desk',
      phase: 'checkpoint',
      dependsOn: [],
    },
    {
      id: 'dims',
      kind: 'observation',
      requirement: 'Record its measurements',
      sourceQuote: 'record its measurements',
      phase: 'checkpoint',
      dependsOn: ['open'],
    },
  ],
};
function harness(decide: (i: any, n: number) => any, counts: { decide: number }): Ask {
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
    if (purpose === 'warm-compile')
      return {
        steps: i.steps.map((s: any) => ({
          id: s.id,
          selection: 'identity',
          optional: false,
          reason: 'scripted',
        })),
      };
    counts.decide++;
    return decide(i, n++);
  };
}
const shop = (cfg: { redesigned: boolean }) =>
  createServer((req, res) => {
    const u = new URL(req.url!, 'http://x');
    res.setHeader('content-type', 'text/html');
    if (u.pathname === '/' && cfg.redesigned) {
      res.statusCode = 302;
      res.setHeader('location', '/welcome');
      return res.end();
    }
    if (u.pathname === '/welcome')
      return res.end(
        `<!doctype html><title>Welcome</title><h1>Choose your store</h1><button id="au">Australia</button><button id="nz">New Zealand</button>`,
      );
    if (u.pathname === '/')
      return res.end(
        `<!doctype html><title>Shop</title><nav><a href="/cat/desks">Desks</a><a href="/cat/chairs">Chairs</a></nav>`,
      );
    if (u.pathname === '/cat/desks')
      return res.end(
        `<!doctype html><title>Desks</title><a href="/p/desk-a-1001">Desk A</a><a href="/p/desk-b-1002">Desk B</a>`,
      );
    if (u.pathname.startsWith('/p/'))
      return res.end(
        `<!doctype html><title>Desk</title><h1>Desk A</h1><button id="m" onclick="document.getElementById('d').textContent='140x60 cm'">Measurements</button><p id="d" aria-label="dimensions">—</p>`,
      );
    res.statusCode = 404;
    res.end('no');
  });
const listen = async (srv: any) => {
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  return `http://127.0.0.1:${srv.address().port}`;
};
const base = {
  browser: { headless: true, deviceScaleFactor: 1 },
  recordVideo: false,
  timeoutMs: 120000,
};
const click = (i: any, label: string, req: string) => ({
  type: 'act',
  browser: { type: 'click', ref: ref(i, (e) => e.text === label) },
  requirements: [req],
  fact: { description: label, target: label, value: null, expectedEffect: label },
});

test('warm replay: a different page now → the tester takes over in place ("cold from there"), recorded as a change; no cold restart', async () => {
  const cfg = { redesigned: false };
  const srv = shop(cfg);
  const url = await listen(srv);
  const dir = await mkdtemp(join(tmpdir(), 'v12-abandon-'));
  const cold = harness(
    (i, n) =>
      n === 0
        ? { state, goal: goal('open'), next: click(i, 'Desks', 'open') }
        : n === 1
          ? { state, goal: goal('open'), next: click(i, 'Desk A', 'open') }
          : n === 2
            ? { state, goal: goal('dims'), next: click(i, 'Measurements', 'dims') }
            : n === 3
              ? {
                  state,
                  goal: goal('dims'),
                  next: {
                    type: 'capture',
                    caption: 'dims',
                    captures: [
                      {
                        refs: [ref(i, (e) => e.text === '140x60 cm')],
                        name: 'dims',
                        requirements: ['dims'],
                        subject: 'desk',
                        property: 'measurements',
                      },
                    ],
                  },
                }
              : { state, goal: goal('dims'), next: { type: 'finish' } },
    { decide: 0 },
  );
  try {
    const c = await runV12(
      { url: url + '/', scenario: 'Open a desk and record its measurements.', ...base },
      { out: join(dir, 'cold'), ask: cold, usage: () => ({ calls: 0 }) },
    );
    assert.equal(c.result.status, 'passed', c.result.error ?? '');
    const lock = await compileWarmLock(
      join(dir, 'cold'),
      harness(() => null, { decide: 0 }),
    );
    assert.ok((lock as any).coldMs > 0, 'the lock records the cold run time');
    assert.ok(lock.steps.length >= 3);
    cfg.redesigned = true;
    const warmCounts = { decide: 0 };
    let sawWarmStep: any = null;
    // The tester, handed the first saved step on the welcome page, reports it blocked (no way to the shop from here).
    const warmAsk = harness((i) => {
      sawWarmStep ??= i.warmStep;
      return {
        state,
        goal: goal('open'),
        stepStatus: 'blocked',
        uiChange: 'The home page is a store chooser now',
        next: {
          type: 'act',
          browser: { type: 'wait', seconds: 1 },
          requirements: ['open'],
          fact: { description: 'wait', target: 'page', value: null, expectedEffect: 'none' },
        },
      };
    }, warmCounts);
    const w = await runV12(
      { url: url + '/', scenario: 'Open a desk and record its measurements.', ...base },
      {
        out: join(dir, 'warm'),
        ask: warmAsk,
        usage: () => ({ calls: 0 }),
        warm: lock,
        policy: 'adaptive',
      },
    );
    const warm = (w.result as any).warm;
    assert.notEqual(
      w.result.category,
      'lock_stale',
      'a page change is handled in place, not by a cold restart',
    );
    assert.equal(warm.abandoned, null);
    assert.ok(
      warmCounts.decide <= 2,
      'one heal attempt at most, then one tester decision for the first saved step: ' +
        warmCounts.decide,
    );
    assert.equal(sawWarmStep?.id, lock.steps[0].id);
    const takeover = warm.changes.find((x: any) => x.kind === 'controller');
    assert.ok(takeover, 'the takeover is recorded');
    assert.equal(takeover.step, lock.steps[0].id);
    assert.match(takeover.detail.pageChange.join(' '), /different route/);
    assert.equal(warm.health.stale, true);
  } finally {
    srv.close();
  }
});
test('warm replay keeps replaying when the site is unchanged (control)', async () => {
  const cfg = { redesigned: false };
  const srv = shop(cfg);
  const url = await listen(srv);
  const dir = await mkdtemp(join(tmpdir(), 'v12-abandon-ctl-'));
  const cold = harness(
    (i, n) =>
      n === 0
        ? { state, goal: goal('open'), next: click(i, 'Desks', 'open') }
        : n === 1
          ? { state, goal: goal('open'), next: click(i, 'Desk A', 'open') }
          : n === 2
            ? { state, goal: goal('dims'), next: click(i, 'Measurements', 'dims') }
            : n === 3
              ? {
                  state,
                  goal: goal('dims'),
                  next: {
                    type: 'capture',
                    caption: 'dims',
                    captures: [
                      {
                        refs: [ref(i, (e) => e.text === '140x60 cm')],
                        name: 'dims',
                        requirements: ['dims'],
                        subject: 'desk',
                        property: 'measurements',
                      },
                    ],
                  },
                }
              : { state, goal: goal('dims'), next: { type: 'finish' } },
    { decide: 0 },
  );
  try {
    const c = await runV12(
      { url: url + '/', scenario: 'Open a desk and record its measurements.', ...base },
      { out: join(dir, 'cold'), ask: cold, usage: () => ({ calls: 0 }) },
    );
    assert.equal(c.result.status, 'passed', c.result.error ?? '');
    const lock = await compileWarmLock(
      join(dir, 'cold'),
      harness(() => null, { decide: 0 }),
    );
    const counts = { decide: 0 };
    const w = await runV12(
      { url: url + '/', scenario: 'Open a desk and record its measurements.', ...base },
      {
        out: join(dir, 'warm'),
        ask: harness(() => ({ state, goal: goal('dims'), next: { type: 'finish' } }), counts),
        usage: () => ({ calls: 0 }),
        warm: lock,
        policy: 'adaptive',
      },
    );
    const warm = (w.result as any).warm;
    assert.equal(w.result.status, 'passed', w.result.error ?? '');
    assert.equal(warm.abandoned, null);
    assert.equal(warm.health.stale, false);
    assert.equal(warm.fallbacks.length, 0);
  } finally {
    srv.close();
  }
});

// Optional step gone + a renamed control: the optional step is skipped silently, the renamed control is handed to the
// tester, who clicks the new label; the next saved step is then on the page and replay resumes — all recorded.
const shop2 = (cfg: { changed: boolean }) =>
  createServer((req, res) => {
    const u = new URL(req.url!, 'http://x');
    res.setHeader('content-type', 'text/html');
    if (u.pathname === '/')
      return res.end(
        `<!doctype html><title>Shop</title>${cfg.changed ? '' : '<div role="dialog" aria-label="Cookies"><button id="ck" onclick="this.parentElement.remove()">Accept cookies</button></div>'}<nav>${cfg.changed ? '<a href="/cat/workspaces">Workspaces</a>' : '<a href="/cat/desks">Desks</a>'}<a href="/cat/chairs">Chairs</a></nav>`,
      );
    if (u.pathname === '/cat/desks' || u.pathname === '/cat/workspaces')
      return res.end(
        `<!doctype html><title>Desks</title><a href="/p/desk-a-1001">Desk A</a><a href="/p/desk-b-1002">Desk B</a>`,
      );
    if (u.pathname.startsWith('/p/'))
      return res.end(
        `<!doctype html><title>Desk</title><h1>Desk A</h1><button id="m" onclick="document.getElementById('d').textContent='140x60 cm'">Measurements</button><p id="d" aria-label="dimensions">—</p>`,
      );
    res.statusCode = 404;
    res.end('no');
  });
test('warm replay: an optional step that is gone is skipped; a renamed control is handed to the tester and replay resumes at the next saved step', async () => {
  const cfg = { changed: false };
  const srv = shop2(cfg);
  const url = await listen(srv);
  const dir = await mkdtemp(join(tmpdir(), 'v12-resume-'));
  const optionalCompile: Ask = async (_p, i, purpose) => {
    if (purpose === 'warm-compile')
      return {
        steps: i.steps.map((s: any) => ({
          id: s.id,
          selection: 'identity',
          optional: s.target?.text === 'Accept cookies',
          reason: 'scripted',
        })),
      };
    return null;
  };
  const cold = harness(
    (i, n) =>
      n === 0
        ? { state, goal: goal('open'), next: click(i, 'Accept cookies', 'open') }
        : n === 1
          ? { state, goal: goal('open'), next: click(i, 'Desks', 'open') }
          : n === 2
            ? { state, goal: goal('open'), next: click(i, 'Desk A', 'open') }
            : n === 3
              ? { state, goal: goal('dims'), next: click(i, 'Measurements', 'dims') }
              : n === 4
                ? {
                    state,
                    goal: goal('dims'),
                    next: {
                      type: 'capture',
                      caption: 'dims',
                      captures: [
                        {
                          refs: [ref(i, (e) => e.text === '140x60 cm')],
                          name: 'dims',
                          requirements: ['dims'],
                          subject: 'desk',
                          property: 'measurements',
                        },
                      ],
                    },
                  }
                : { state, goal: goal('dims'), next: { type: 'finish' } },
    { decide: 0 },
  );
  try {
    const c = await runV12(
      { url: url + '/', scenario: 'Open a desk and record its measurements.', ...base },
      { out: join(dir, 'cold'), ask: cold, usage: () => ({ calls: 0 }) },
    );
    assert.equal(c.result.status, 'passed', c.result.error ?? '');
    const lock = await compileWarmLock(join(dir, 'cold'), optionalCompile);
    const cookie = lock.steps.find((s: any) => s.target?.text === 'Accept cookies') as any,
      desks = lock.steps.find((s: any) => s.target?.text === 'Desks') as any,
      deskA = lock.steps.find((s: any) => s.target?.text === 'Desk A') as any;
    assert.equal(cookie.optional, true);
    assert.equal(desks.optional, false);
    cfg.changed = true;
    const counts = { decide: 0 };
    // The tester gets the "Desks" step; the link is called "Workspaces" now: it clicks that and reports in progress.
    const warmAsk = harness(
      (i) =>
        i.warmStep
          ? {
              state,
              goal: goal('open'),
              stepStatus: 'in-progress',
              next: click(i, 'Workspaces', 'open'),
            }
          : { state, goal: goal('dims'), next: { type: 'finish' } },
      counts,
    );
    const w = await runV12(
      { url: url + '/', scenario: 'Open a desk and record its measurements.', ...base },
      {
        out: join(dir, 'warm'),
        ask: warmAsk,
        usage: () => ({ calls: 0 }),
        warm: lock,
        policy: 'adaptive',
      },
    );
    const warm = (w.result as any).warm;
    assert.equal(w.result.status, 'passed', w.result.error ?? '');
    assert.ok(
      warm.replayed.some((r: any) => r.step === cookie.id && r.skipped === 'optional-missing'),
      'optional cookie step skipped: ' + JSON.stringify(warm.replayed),
    );
    const kinds = warm.changes.map((x: any) => x.kind + ':' + x.step);
    assert.ok(kinds.includes('optional-skipped:' + cookie.id), 'changes: ' + kinds.join(' '));
    assert.ok(kinds.includes('controller:' + desks.id), 'changes: ' + kinds.join(' '));
    assert.ok(
      warm.changes.some((x: any) => x.kind === 'resumed' && x.step === deskA.id),
      'replay resumed at the next saved step: ' + kinds.join(' '),
    );
    assert.ok(
      counts.decide <= 3,
      'one heal attempt, one tester decision for the renamed link, the finish; the rest replayed: ' +
        counts.decide,
    );
    assert.ok(
      w.result.captures.some((c: any) => /140x60/.test(c.value)),
      'measurements captured by replay',
    );
  } finally {
    srv.close();
  }
});
