import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runV12 } from '../src/run.js';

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
const listen = async (srv: any) => {
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  return `http://127.0.0.1:${srv.address().port}/`;
};
const base = {
  browser: { headless: true, deviceScaleFactor: 1 },
  recordVideo: false,
  timeoutMs: 120000,
  uiInspection: 'off' as const,
};
function harness(
  plan: any,
  decide: (i: any, n: number) => any,
  verify?: (i: any, k: number) => any,
  log: any[] = [],
) {
  let n = 0,
    k = 0;
  return async (_p: string, i: any, purpose: string) => {
    log.push(purpose);
    if (purpose === 'plan') return plan;
    if (purpose === 'plan-coverage') return { gaps: [] };
    if (purpose === 'final-consistency') return { issues: [], uncoveredRequirements: [] };
    if (purpose === 'verify-evidence') return { screenshotIds: [i.catalog.at(-1).id], reason: 's' };
    if (purpose === 'verify')
      return verify
        ? verify(i, k++)
        : {
            checks: i.assigned.map((o: any) => ({
              id: o.id,
              status: 'verified',
              reason: 's',
              sources: [i.currentScreenshot ?? i.sourceScreenshots?.[0]?.id].filter(Boolean),
            })),
          };
    return decide(i, n++);
  };
}
const one = {
  obligations: [
    {
      id: 'r',
      kind: 'action',
      requirement: 'Open the results',
      sourceQuote: 'open the results',
      phase: 'checkpoint',
      dependsOn: [],
    },
  ],
};
const press = (id = 'r') => ({
  state,
  goal: goal(id),
  next: {
    type: 'act',
    browser: { type: 'press', ref: null, key: 'Tab' },
    requirements: [id],
    fact: { description: 'Tab', target: 'page', value: null, expectedEffect: 'focus' },
  },
});

test('site instability: three server-error pages end the run early as blocked by the site; the controller is told after the first', async () => {
  let hits = 0;
  const srv = createServer((q, res) => {
    res.setHeader('content-type', 'text/html');
    if (q.url === '/results') {
      hits++;
      res.statusCode = 502;
      return res.end('<!doctype html><title>502 Bad Gateway</title><h1>502 Bad Gateway</h1>');
    }
    res.end('<!doctype html><title>Home</title><a href="/results">Results</a>');
  });
  const url = await listen(srv);
  const out = join(await mkdtemp(join(tmpdir(), 'v12-5xx-')), 'run');
  let seen: any;
  const log: any[] = [];
  const ask = harness(
    one,
    (i, n) => {
      if (i.siteErrors) seen = i.siteErrors;
      const link = i.observation.elements.find((e: any) => e.text === 'Results');
      return link
        ? {
            state,
            goal: goal('r'),
            next: {
              type: 'act',
              browser: { type: 'click', ref: link.ref },
              requirements: ['r'],
              fact: {
                description: 'Open results',
                target: 'Results',
                value: null,
                expectedEffect: 'results',
              },
            },
          }
        : {
            state,
            goal: goal('r'),
            next: {
              type: 'act',
              browser: { type: 'back' },
              requirements: ['r'],
              fact: { description: 'Back', target: 'browser', value: null, expectedEffect: 'home' },
            },
          };
    },
    undefined,
    log,
  );
  try {
    const { result } = await runV12(
      { url, scenario: 'Open the site and open the results.', ...base },
      { out, ask: ask as any, usage: () => ({ calls: 0 }) },
    );
    assert.equal(result.category, 'blocked_by_site', String(result.error));
    assert.match(String(result.error), /^\[site-error\].*3 times/);
    assert.equal(seen?.occurrences >= 1, true);
    assert.match(seen.instruction, /retry the same step once/);
    assert.ok(log.filter((p) => p === 'decide').length <= 8, 'stopped early: ' + log.length);
  } finally {
    srv.close();
  }
});

test('a tester-limitation stop right after a server-error page is reported as blocked by the site', async () => {
  const srv = createServer((q, res) => {
    res.setHeader('content-type', 'text/html');
    res.end(
      q.url === '/results'
        ? '<!doctype html><title>Search</title><p>Error code: 502</p><button>Try again</button>'
        : '<!doctype html><title>Home</title><a href="/results">Results</a>',
    );
  });
  const url = await listen(srv);
  const out = join(await mkdtemp(join(tmpdir(), 'v12-5xxstop-')), 'run');
  const ask = harness(
    one,
    (i, n) =>
      n === 0
        ? {
            state,
            goal: goal('r'),
            next: {
              type: 'act',
              browser: {
                type: 'click',
                ref: i.observation.elements.find((e: any) => e.text === 'Results').ref,
              },
              requirements: ['r'],
              fact: {
                description: 'Open results',
                target: 'Results',
                value: null,
                expectedEffect: 'results',
              },
            },
          }
        : {
            state,
            goal: goal('r'),
            next: {
              type: 'stop',
              reason: 'Filters cannot be applied.',
              blocker: 'tester-limitation',
            },
          },
    (i) => ({
      checks: i.assigned.map((o: any) => ({
        id: o.id,
        status: 'missing',
        reason: 'no results',
        sources: [],
      })),
    }),
  );
  try {
    const { result } = await runV12(
      { url, scenario: 'Open the site and open the results.', ...base },
      { out, ask: ask as any, usage: () => ({ calls: 0 }) },
    );
    assert.equal(result.category, 'blocked_by_site', String(result.error));
    assert.match(String(result.error), /^\[site-error\]/);
  } finally {
    srv.close();
  }
});

test('stall guard: 40 controller decisions without new evidence or a newly verified requirement stop the run', async () => {
  const srv = createServer((_q, res) => {
    res.setHeader('content-type', 'text/html');
    res.end('<!doctype html><title>Home</title><button>A</button><button>B</button>');
  });
  const url = await listen(srv);
  const out = join(await mkdtemp(join(tmpdir(), 'v12-stall-')), 'run');
  const log: any[] = [];
  const ask = harness(one, () => press(), undefined, log);
  try {
    const { result } = await runV12(
      {
        url,
        scenario: 'Open the site and open the results.',
        ...base,
        maxModelCalls: 200,
        maxActions: 200,
      },
      { out, ask: ask as any, usage: () => ({ calls: 0 }) },
    );
    assert.equal(result.category, 'stalled', String(result.error));
    assert.match(String(result.error), /No progress in 40/);
    assert.equal(log.filter((p) => p === 'decide' || p === 'recover').length, 40);
  } finally {
    srv.close();
  }
});

test('finish pre-check and progress-based review budget', async () => {
  const srv = createServer((_q, res) => {
    res.setHeader('content-type', 'text/html');
    res.end('<!doctype html><title>Home</title><p>Total 5</p>');
  });
  const url = await listen(srv);
  const plan = {
    obligations: ['a', 'b', 'c', 'd', 'e'].map((id) => ({
      id,
      kind: 'observation',
      requirement: 'Record value ' + id,
      sourceQuote: 'record value ' + id,
      phase: 'checkpoint',
      dependsOn: [],
    })),
  };
  const scen =
    'Open the page, record value a, record value b, record value c, record value d and record value e.';
  const cap = (i: any) => ({
    state,
    goal: goal('a'),
    next: {
      type: 'capture',
      caption: 'c',
      captures: [
        {
          refs: [i.observation.elements.find((e: any) => e.text === 'Total 5').ref],
          name: 'total',
          requirements: ['a', 'b', 'c', 'd', 'e'],
          subject: 'page',
          property: 'total',
        },
      ],
    },
  });
  // 1. A finish before anything cites the requirements gets the pre-check, not a verifier call.
  {
    const log: any[] = [];
    let fb: any;
    const ask = harness(
      plan,
      (i, n) => {
        if (n === 1) fb = i.feedback;
        return n === 1 ? cap(i) : { state, goal: goal('a'), next: { type: 'finish' } };
      },
      undefined,
      log,
    );
    const { result } = await runV12(
      { url, scenario: scen, ...base },
      {
        out: join(await mkdtemp(join(tmpdir(), 'v12-pre-')), 'run'),
        ask: ask as any,
        usage: () => ({ calls: 0 }),
      },
    );
    assert.equal(result.status, 'passed', result.error ?? '');
    assert.equal(fb.operation, 'finish-precheck');
    assert.equal(fb.noEvidenceYet.length, 5);
    assert.equal(log.indexOf('verify') > log.indexOf('decide'), true);
  }
  // 2. Each review verifies one more requirement: reviews continue past three until all five pass.
  {
    const ask = harness(
      plan,
      (i, n) => (n === 0 ? cap(i) : { state, goal: goal('a'), next: { type: 'finish' } }),
      (i, k) => ({
        checks: i.assigned.map((o: any) => ({
          id: o.id,
          status: ['a', 'b', 'c', 'd', 'e'].indexOf(o.id) <= k ? 'verified' : 'missing',
          reason: 'r',
          sources: [i.currentScreenshot ?? i.sourceScreenshots?.[0]?.id].filter(Boolean),
        })),
      }),
    );
    const { result } = await runV12(
      { url, scenario: scen, ...base },
      {
        out: join(await mkdtemp(join(tmpdir(), 'v12-budget-')), 'run'),
        ask: ask as any,
        usage: () => ({ calls: 0 }),
      },
    );
    assert.equal(result.status, 'passed', result.error ?? '');
  }
  // 3. No progress between reviews: stops after three.
  {
    const ask = harness(
      plan,
      (i, n) => (n === 0 ? cap(i) : { state, goal: goal('a'), next: { type: 'finish' } }),
      (i) => ({
        checks: i.assigned.map((o: any) => ({
          id: o.id,
          status: o.id === 'a' ? 'verified' : 'missing',
          reason: 'r',
          sources: [i.currentScreenshot ?? i.sourceScreenshots?.[0]?.id].filter(Boolean),
        })),
      }),
    );
    const { result } = await runV12(
      { url, scenario: scen, ...base },
      {
        out: join(await mkdtemp(join(tmpdir(), 'v12-budget2-')), 'run'),
        ask: ask as any,
        usage: () => ({ calls: 0 }),
      },
    );
    assert.equal(result.category, 'evidence_failure');
    assert.match(String(result.error), /after 3 final reviews/);
  }
  srv.close();
});

test('stop handling: a site-error stop the engine also saw is deferred for one retry without a review; an early stop reviews only cited requirements', async () => {
  const srv = createServer((q, res) => {
    res.setHeader('content-type', 'text/html');
    if (q.url === '/results') {
      res.statusCode = 502;
      return res.end('<!doctype html><title>502 Bad Gateway</title><h1>502 Bad Gateway</h1>');
    }
    res.end('<!doctype html><title>Home</title><a href="/results">Results</a>');
  });
  const url = await listen(srv);
  const two = {
    obligations: [
      {
        id: 'r',
        kind: 'action',
        requirement: 'Open the results',
        sourceQuote: 'open the results',
        phase: 'checkpoint',
        dependsOn: [],
      },
      {
        id: 'p',
        kind: 'observation',
        requirement: 'Record the first price',
        sourceQuote: 'record the first price',
        phase: 'checkpoint',
        dependsOn: ['r'],
      },
    ],
  };
  const scen = 'Open the site, open the results and record the first price.';
  const open = (i: any) => ({
    state,
    goal: goal('r'),
    next: {
      type: 'act',
      browser: {
        type: 'click',
        ref: i.observation.elements.find((e: any) => e.text === 'Results').ref,
      },
      requirements: ['r'],
      fact: {
        description: 'Open results',
        target: 'Results',
        value: null,
        expectedEffect: 'results',
      },
    },
  });
  const stop = (blocker: string) => ({
    state,
    goal: goal('r'),
    next: { type: 'stop', reason: 'The results page fails.', blocker },
  });
  // 1. site-error stop right after a measured 502: deferred once (no verifier call), the second stop ends as blocked by the site.
  {
    const log: any[] = [];
    let fb: any;
    const ask = harness(
      two,
      (i, n) => {
        if (n === 2) fb = i.feedback;
        return n === 0 ? open(i) : stop('site-error');
      },
      undefined,
      log,
    );
    const { result } = await runV12(
      { url, scenario: scen, ...base },
      {
        out: join(await mkdtemp(join(tmpdir(), 'v12-defer-')), 'run'),
        ask: ask as any,
        usage: () => ({ calls: 0 }),
      },
    );
    assert.equal(result.category, 'blocked_by_site', String(result.error));
    assert.equal(fb?.operation, 'stop-deferred');
    assert.equal(
      log.filter((p) => p === 'verify' || p === 'verify-evidence').length,
      0,
      log.join(','),
    );
  }
  // 2. An early stop without a site error: the verifier sees only the cited requirement; the uncited one is listed back without a call.
  {
    const assigned: string[] = [];
    let fb: any;
    const ask = harness(
      two,
      (i, n) => {
        if (n === 2) fb = i.feedback;
        return n === 0
          ? {
              state,
              goal: goal('r'),
              next: {
                type: 'act',
                browser: { type: 'press', ref: null, key: 'Tab' },
                requirements: ['r'],
                fact: { description: 'Tab', target: 'page', value: null, expectedEffect: 'focus' },
              },
            }
          : stop(null as any);
      },
      (i) => {
        assigned.push(...i.assigned.map((o: any) => o.id));
        return {
          checks: i.assigned.map((o: any) => ({
            id: o.id,
            status: 'missing',
            reason: 'none',
            sources: [],
          })),
        };
      },
    );
    const { result } = await runV12(
      { url, scenario: scen, ...base },
      {
        out: join(await mkdtemp(join(tmpdir(), 'v12-stopcited-')), 'run'),
        ask: ask as any,
        usage: () => ({ calls: 0 }),
      },
    );
    assert.notEqual(result.status, 'passed');
    assert.deepEqual([...new Set(assigned)], ['r']);
    assert.equal(fb?.operation, 'stop-converted-to-review');
    assert.deepEqual(
      fb.noEvidenceYet.map((o: any) => o.id),
      ['p'],
    );
  }
  srv.close();
});
