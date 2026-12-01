import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runV12, openStartIds } from '../src/run.js';
import { modelEffort } from '../src/model/run-model.js';
import type { Ask } from '../src/model/ask.js';

const plan = (first: any, rest: any[] = []) => ({
  obligations: [
    { id: 'open', kind: 'action', phase: 'checkpoint', dependsOn: [], ...first },
    ...rest,
  ],
});
test('open-start: only a first, unconditioned "open the page" item is cited by the start navigation', () => {
  const url = 'https://shop.example.com/';
  for (const q of [
    'Open the page',
    'Open the board',
    'go to the start page',
    'Visit https://shop.example.com/cart',
    'Open the page on the phone',
  ])
    assert.deepEqual(
      openStartIds(plan({ requirement: q, sourceQuote: q }) as any, url),
      ['open'],
      q,
    );
  for (const q of [
    'Open the admin site in a new tab',
    'Open https://admin.example.com',
    'Sign in and open the dashboard',
    'Click the cart',
    'Open the account menu, choose settings and change the display name to Alex',
  ])
    assert.deepEqual(openStartIds(plan({ requirement: q, sourceQuote: q }) as any, url), [], q);
  // The gate normalises "As a shopper starting on the home page" to "Start on the home page."; either text opens.
  for (const [req, sq] of [
    ['Start on the English Wikipedia main page.', 'starting on the English Wikipedia main page'],
    ['Start on the JB Hi-Fi home page.', 'As a shopper starting on the JB Hi-Fi home page'],
    ['Start on the Media page.', 'On the Media page'],
    ['Start from the homepage.', 'Starting from the homepage'],
  ])
    assert.deepEqual(
      openStartIds(plan({ requirement: req, sourceQuote: sq }) as any, url),
      ['open'],
      sq,
    );
  for (const [req, sq] of [
    [
      'Start on the Customer exports page and click Export report.',
      'On the Customer exports page, click Export report (beta).',
    ],
    [
      'Starting on the homepage as a guest, search Sydney for two nights.',
      'As a guest starting on the homepage, search for a stay in Sydney',
    ],
  ])
    assert.deepEqual(openStartIds(plan({ requirement: req, sourceQuote: sq }) as any, url), [], sq);
  assert.deepEqual(
    openStartIds(
      plan({
        requirement: 'Open the page',
        sourceQuote: 'Open the page',
        preconditions: ['x'],
      }) as any,
      url,
    ),
    [],
  );
  assert.deepEqual(
    openStartIds(
      {
        obligations: [
          {
            id: 'a',
            kind: 'observation',
            requirement: 'Open the page',
            sourceQuote: 'Open the page',
            phase: 'final',
            dependsOn: [],
          },
        ],
      } as any,
      url,
    ),
    [],
  );
});
test('open-start: finishing after the one requested action needs no extra proof-of-opening turn', async () => {
  const srv = createServer((_q, res) => {
    res.setHeader('content-type', 'text/html');
    res.end(
      '<!doctype html><title>T</title><body><button onclick="this.textContent=\'Done\'">Go</button>',
    );
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const url = `http://127.0.0.1:${(srv.address() as any).port}/`;
  const pl = {
    obligations: [
      {
        id: 'open',
        kind: 'action',
        requirement: 'Open the page',
        sourceQuote: 'Open the page',
        phase: 'checkpoint',
        dependsOn: [],
      },
      {
        id: 'go',
        kind: 'action',
        requirement: 'Press Go',
        sourceQuote: 'press Go',
        phase: 'checkpoint',
        dependsOn: [],
        preconditions: ['open'],
      },
    ],
  };
  const state = {
    page: 'p',
    subject: 's',
    phase: 'p',
    previousActionEffect: 'confirmed',
    effectEvidence: 'e',
  };
  let decisions = 0;
  const ask: Ask = async (_p, i, purpose) => {
    if (purpose === 'plan-coverage') return { gaps: [] };
    if (/^plan/.test(purpose)) return pl;
    if (purpose === 'ui-inspection')
      return { status: 'no-visible-defect', reason: 't', findings: [] };
    if (purpose === 'final-consistency') return { issues: [], uncoveredRequirements: [] };
    if (purpose === 'verify-evidence') return { screenshotIds: [i.catalog.at(-1).id], reason: 't' };
    if (purpose === 'verify')
      return {
        checks: i.assigned.map((o: any) => ({
          id: o.id,
          status: 'verified',
          reason: 't',
          sources: [i.currentScreenshot ?? i.sourceScreenshots?.[0]?.id].filter(Boolean),
        })),
      };
    decisions++;
    if (decisions === 1)
      return {
        state,
        goal: { requirementIds: ['go'], goal: 'g', progress: 'advanced', evidence: 'e' },
        next: {
          type: 'act',
          browser: {
            type: 'click',
            ref: i.observation.elements.find((e: any) => e.text === 'Go').ref,
          },
          requirements: ['go'],
          fact: { description: 'Press Go', target: 'Go', value: null, expectedEffect: 'Done' },
        },
      };
    return {
      state,
      goal: { requirementIds: ['go'], goal: 'g', progress: 'complete', evidence: 'e' },
      next: { type: 'finish' },
    };
  };
  const dir = await mkdtemp(join(tmpdir(), 'v12-open-'));
  try {
    const r = await runV12(
      {
        url,
        scenario: 'Open the page and press Go.',
        browser: { headless: true, deviceScaleFactor: 1 },
        recordVideo: false,
        timeoutMs: 60000,
        uiInspection: 'off',
      },
      { out: join(dir, 'run'), ask, usage: () => ({ calls: 0 }) },
    );
    assert.equal(r.result.status, 'passed', r.result.error ?? '');
    assert.equal(decisions, 2, 'act, finish: no precheck bounce');
    const a0 = JSON.parse(await readFile(join(dir, 'run', 'trace.json'), 'utf8')).find(
      (t: any) => t.id === 'a0',
    );
    assert.deepEqual(a0.requirements, ['open']);
  } finally {
    srv.close();
  }
});
test('effort: controller turns stay low unless QA_DECIDE_EFFORT=medium', () => {
  assert.equal(modelEffort('decide', {}), 'low');
  assert.equal(modelEffort('decide', { QA_DECIDE_EFFORT: 'medium' }), 'medium');
  assert.equal(modelEffort('recover', { QA_DECIDE_EFFORT: 'medium' }), 'medium');
  assert.equal(modelEffort('ui-inspection', { QA_DECIDE_EFFORT: 'medium' }), 'low');
  assert.equal(modelEffort('recover', { QA_RECOVER_EFFORT: 'medium' }), 'medium');
  assert.equal(modelEffort('decide', { QA_RECOVER_EFFORT: 'medium' }), 'low');
  assert.equal(modelEffort('verify', {}), 'medium');
  assert.equal(modelEffort('decide', { V11_DECIDE_EFFORT: 'medium' }), 'medium');
  assert.equal(modelEffort('recover', { V11_RECOVER_EFFORT: 'medium' }), 'medium');
});
