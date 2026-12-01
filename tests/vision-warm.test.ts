import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runV12 } from '../src/run.js';
import { recommendMode } from '../src/warm/core.js';
import { compileWarmLockV12 as compileWarmLock } from '../src/warm/lock.js'; // what the V12 CLI compiles with
import type { Ask } from '../src/model/ask.js';

/** Canvas map whose position on the page changes between visits (taller header): warm replays the coordinate steps at
 * the same spot of the same canvas, re-checks the click target, and re-reads the canvas value afresh. */
const mapPage = (
  top: number,
) => `<!doctype html><title>Map</title><body style="margin:0;font:16px sans-serif"><h1 style="margin:0;height:${top}px">Map example</h1>
<canvas id="m" width="800" height="500" style="display:block;margin-left:40px"></canvas><p id="popup"></p><div style="height:1200px"></div>
<script>let z=3;const c=document.getElementById('m'),x=c.getContext('2d');
function draw(){x.fillStyle='#cde';x.fillRect(0,0,800,500);x.fillStyle='#000';x.font='20px sans-serif';x.fillText('zoom '+z,10,30);x.fillStyle='#d00';x.beginPath();x.arc(300,250,14,0,7);x.fill();x.fillStyle='#00d';x.beginPath();x.arc(520,250,14,0,7);x.fill();}
c.addEventListener('wheel',e=>{e.preventDefault();z+=e.deltaY<0?1:-1;draw();},{passive:false});
c.addEventListener('click',e=>{if(Math.hypot(e.offsetX-300,e.offsetY-250)<16)document.getElementById('popup').textContent='Red marker popup';});draw();</script>`;
const state = {
  page: 'Map',
  subject: 'map',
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
const plan = {
  obligations: [
    {
      id: 'open',
      kind: 'action',
      requirement: 'Open the red marker popup',
      sourceQuote: 'open the red marker popup',
      phase: 'checkpoint',
      dependsOn: [],
    },
    {
      id: 'zoom',
      kind: 'action',
      requirement: 'Zoom in one step and record the zoom level drawn on the map',
      sourceQuote: 'zoom in one step and record the zoom level',
      phase: 'checkpoint',
      dependsOn: [],
    },
  ],
};
const scenario =
  'Open the map, open the red marker popup, then zoom in one step and record the zoom level.';
const base = {
  browser: { headless: true, deviceScaleFactor: 1 },
  recordVideo: false,
  timeoutMs: 120000,
};
function harness(
  decide: (i: any, n: number) => any,
  extra: (i: any, purpose: string) => any,
  log: string[],
  pl: any = plan,
): Ask {
  let n = 0;
  return async (_p, i, purpose) => {
    log.push(purpose);
    if (purpose === 'ui-inspection')
      return { status: 'no-visible-defect', reason: 'test', findings: [] };
    if (purpose === 'plan') return pl;
    if (purpose === 'plan-coverage') return { gaps: [] };
    if (purpose === 'final-consistency') return { issues: [], uncoveredRequirements: [] };
    if (purpose === 'verify-evidence') return { screenshotIds: [i.catalog.at(-1).id], reason: 's' };
    if (purpose === 'verify')
      return {
        checks: i.assigned.map((o: any) => ({
          id: o.id,
          status: 'verified',
          reason: 's',
          sources: (i.captures as any[]).map((c: any) => c.id).slice(0, 3),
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
    if (['pre-click', 'pre-click-context', 'warm-read'].includes(purpose)) return extra(i, purpose);
    return decide(i, n++);
  };
}
test('warm replays canvas steps at the same spot of a moved canvas, target-checks the click and re-reads the drawn value', async () => {
  let top = 60;
  const srv = createServer((_q, res) => {
    res.setHeader('content-type', 'text/html');
    res.end(mapPage(top));
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const url = `http://127.0.0.1:${(srv.address() as any).port}/`;
  const dir = await mkdtemp(join(tmpdir(), 'v12-vwarm-'));
  const coldLog: string[] = [],
    warmLog: string[] = [];
  const cold = harness(
    (i, n) => {
      if (n === 0)
        return {
          state,
          goal: goal('open'),
          next: {
            type: 'act',
            browser: { type: 'click_at', x: 340, y: top + 250 },
            requirements: ['open'],
            fact: {
              description: 'Click the red marker',
              target: 'red marker',
              value: null,
              expectedEffect: 'popup',
            },
            checkpoint: true,
          },
        };
      if (n === 1)
        return {
          state,
          goal: goal('zoom'),
          next: {
            type: 'act',
            browser: { type: 'wheel', x: 440, y: top + 200, dy: -120 },
            requirements: ['zoom'],
            fact: {
              description: 'Wheel up over the map',
              target: 'map',
              value: null,
              expectedEffect: 'zoom 4',
            },
          },
        };
      if (n === 2)
        return {
          state,
          goal: goal('zoom'),
          next: {
            type: 'capture_visual',
            caption: 'zoom',
            captures: [
              {
                bbox: { x: 45, y: top + 8, width: 90, height: 28 },
                name: 'Zoom level',
                requirements: ['zoom'],
                subject: 'map',
                property: 'zoom level drawn on the map',
                value: 'zoom 4',
                context: 'top-left of the map',
              },
            ],
          },
        };
      if (n === 3) {
        const p = i.observation.elements.find((e: any) => e.text === 'Red marker popup');
        assert.ok(p, 'popup opened in cold');
        return {
          state,
          goal: goal('open'),
          next: {
            type: 'capture',
            caption: 'popup',
            captures: [
              {
                refs: [p.ref],
                name: 'Popup',
                requirements: ['open'],
                subject: 'popup',
                property: 'text',
              },
            ],
          },
        };
      }
      return { state, goal: goal('zoom'), next: { type: 'finish' } };
    },
    () => ({ status: 'confirmed', observedTarget: 'red marker', reason: 'on it' }),
    coldLog,
  );
  try {
    const c = await runV12(
      { url, scenario, ...base, vision: 'always' },
      { out: join(dir, 'cold'), ask: cold, usage: () => ({ calls: 0 }) },
    );
    assert.equal(c.result.status, 'passed', c.result.error ?? '');
    const lock = await compileWarmLock(join(dir, 'cold'), cold);
    assert.deepEqual(
      lock.steps.map((s) => s.kind),
      ['act', 'act', 'vcapture', 'capture'],
    );
    assert.equal(lock.compile.skipped.length, 0);
    assert.equal(
      recommendMode(lock).mode,
      'warm',
      'vision steps are replayable, so the site is not cold-only',
    );
    top = 160;
    let decides = 0;
    const warm = harness(
      () => {
        decides++;
        return { state, goal: goal('zoom'), next: { type: 'finish' } };
      },
      (i, purpose) => {
        if (purpose === 'pre-click') {
          assert.deepEqual(i.click.viewport, { x: 340, y: 410 }, 'same spot of the moved canvas');
          return { status: 'confirmed', observedTarget: 'red marker', reason: 'on it' };
        }
        if (purpose === 'warm-read') {
          assert.ok(!JSON.stringify(i).includes('zoom 4'), 'no historical value shown');
          return { status: 'read', value: 'zoom 4', uncertainty: '' };
        }
        throw Error('unexpected ' + purpose);
      },
      warmLog,
    );
    const w = await runV12(
      { url, scenario, ...base },
      {
        out: join(dir, 'warm'),
        ask: warm,
        usage: () => ({ calls: 0 }),
        warm: lock,
        policy: 'adaptive',
      },
    );
    assert.equal(w.result.status, 'passed', w.result.error ?? '');
    assert.equal(decides, 0, 'no controller decisions: every step replayed');
    assert.deepEqual(
      warmLog.filter((p) => ['pre-click', 'warm-read'].includes(p)),
      ['pre-click', 'warm-read'],
    );
    const caps = JSON.parse(await readFile(join(dir, 'warm', 'captures.json'), 'utf8'));
    assert.equal(caps.find((c: any) => c.name === 'Zoom level').facts.readBy, 'warm-vision-reread');
    assert.equal(caps.find((c: any) => c.name === 'Popup').value, 'Red marker popup');
    const trace = JSON.parse(await readFile(join(dir, 'warm', 'trace.json'), 'utf8'));
    const wheel = trace.find((t: any) => t.action?.type === 'wheel');
    assert.deepEqual([wheel.action.x, wheel.action.y], [440, 360]);
  } finally {
    srv.close();
  }
});

const plan1 = { obligations: [plan.obligations[0]] };
test('warm: a replayed canvas click whose target check fails is handed to the fallback controller, not clicked', async () => {
  let top = 60;
  let moved = false;
  const srv = createServer((_q, res) => {
    res.setHeader('content-type', 'text/html');
    res.end(
      moved
        ? mapPage(top)
            .replace('arc(300,250', 'arc(600,120')
            .replace('offsetX-300,e.offsetY-250', 'offsetX-600,e.offsetY-120')
        : mapPage(top),
    );
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const url = `http://127.0.0.1:${(srv.address() as any).port}/`;
  const dir = await mkdtemp(join(tmpdir(), 'v12-vwarm2-'));
  const log: string[] = [];
  const cold = harness(
    (i, n) =>
      n === 0
        ? {
            state,
            goal: goal('open'),
            next: {
              type: 'act',
              browser: { type: 'click_at', x: 340, y: top + 250 },
              requirements: ['open'],
              fact: {
                description: 'Click the red marker',
                target: 'red marker',
                value: null,
                expectedEffect: 'popup',
              },
            },
          }
        : n === 1
          ? {
              state,
              goal: goal('open'),
              next: {
                type: 'capture',
                caption: 'popup',
                captures: [
                  {
                    refs: [
                      i.observation.elements.find((e: any) => e.text === 'Red marker popup').ref,
                    ],
                    name: 'Popup',
                    requirements: ['open'],
                    subject: 'popup',
                    property: 'text',
                  },
                ],
              },
            }
          : { state, goal: goal('open'), next: { type: 'finish' } },
    () => ({ status: 'confirmed', observedTarget: 'red marker', reason: 'on it' }),
    log,
    plan1,
  );
  try {
    const c = await runV12(
      { url, scenario: 'Open the map, open the red marker popup.', ...base, vision: 'always' },
      { out: join(dir, 'cold'), ask: cold, usage: () => ({ calls: 0 }) },
    );
    assert.equal(c.result.status, 'passed', c.result.error ?? '');
    const lock = await compileWarmLock(join(dir, 'cold'), cold);
    moved = true;
    let fb: any;
    const warm = harness(
      (i, n) => {
        if (n === 0) {
          fb = i.warmStep;
          return {
            stepStatus: 'done',
            uiChange: 'marker moved',
            state,
            goal: goal('open'),
            next: {
              type: 'act',
              browser: { type: 'click_at', x: 640, y: top + 120 },
              requirements: ['open'],
              fact: {
                description: 'Click the red marker',
                target: 'red marker',
                value: null,
                expectedEffect: 'popup',
              },
            },
          };
        }
        return { state, goal: goal('open'), next: { type: 'finish' } };
      },
      (i) =>
        i.click.viewport.x === 340
          ? { status: 'incorrect', observedTarget: 'empty map', reason: 'No marker here.' }
          : { status: 'confirmed', observedTarget: 'red marker', reason: 'on it' },
      log,
      plan1,
    );
    const w = await runV12(
      { url, scenario: 'Open the map, open the red marker popup.', ...base },
      {
        out: join(dir, 'warm'),
        ask: warm,
        usage: () => ({ calls: 0 }),
        warm: lock,
        policy: 'adaptive',
      },
    );
    assert.equal(w.result.status, 'passed', w.result.error ?? '');
    assert.ok(fb, 'fallback controller consulted');
    assert.equal(fb.anchor, undefined, 'anchor geometry is not sent to the model');
    const trace = JSON.parse(await readFile(join(dir, 'warm', 'trace.json'), 'utf8'));
    assert.equal(
      trace.find((t: any) => t.id === 'a1').actual.dispatched,
      false,
      'the replayed click on empty map was not dispatched',
    );
  } finally {
    srv.close();
  }
});

test('warm: a control labelled with a run-generated name (not in the request) matches the same control with a new generated name', async () => {
  const { resolveSignature, signatureOf, hasGeneratedId } = await import('../src/warm/core.js');
  const el = (ref: string, text: string, extra: any = {}) => ({
    ref,
    tag: 'div',
    role: null,
    name: '',
    text,
    box: { x: 0, y: 0, width: 100, height: 20 },
    inViewport: true,
    interactive: true,
    sig: { classes: ['px-3', 'overflow-hidden'] },
    ordinal: 0,
    ...extra,
  });
  const scenario = 'Add a table, rename it to customer_accounts and add a field.';
  const saved = {
    ...signatureOf(el('e1', 'table_TItJ5ckvpuw-8dRe6-9Ag') as any),
    generated: hasGeneratedId('table_TItJ5ckvpuw-8dRe6-9Ag', scenario),
  };
  assert.equal(saved.generated, true);
  const r = resolveSignature(
    [
      el('e7', 'table_Et0rRXUQyuzd6Mju__9GN'),
      el('e8', 'Add table', { tag: 'button', role: 'button', sig: { classes: ['btn'] } }),
    ] as any,
    saved as any,
    'identity',
  );
  assert.equal(r.status, 'unique');
  assert.equal((r as any).element.ref, 'e7');
  assert.match((r as any).basis, /text-generated/);
  // A name the request asks for is never treated as generated.
  assert.equal(hasGeneratedId('Order X9kLm2Pq7RtZ', 'Open order X9kLm2Pq7RtZ'), false);
  const named = { ...signatureOf(el('e1', 'Model Xa9Kq2Lm7Pq3Zt') as any) };
  assert.notEqual(
    resolveSignature([el('e9', 'Model Yb8Jr3Kn6Qw2Xs')] as any, named as any, 'identity').status,
    'unique',
    'without the generated flag a different name never matches',
  );
});

test('warm: an unlabelled control that is the only one of its structure (hidden file input) is matched', async () => {
  const { resolveSignature, signatureOf } = await import('../src/warm/core.js');
  const file = (ref: string) => ({
    ref,
    tag: 'input',
    role: 'file-input',
    name: '',
    text: '',
    box: { x: 0, y: 0, width: 0, height: 0 },
    inViewport: false,
    interactive: true,
    sig: { type: 'file' },
    ordinal: 0,
  });
  const saved = signatureOf(file('e1') as any);
  const r = resolveSignature(
    [
      file('e5'),
      {
        ref: 'e6',
        tag: 'input',
        role: 'textbox',
        name: 'Width',
        text: '',
        box: { x: 0, y: 0, width: 10, height: 10 },
        interactive: true,
        sig: { type: 'number' },
        ordinal: 0,
      },
    ] as any,
    saved as any,
    'identity',
  );
  assert.equal(r.status, 'unique');
  assert.equal((r as any).element.ref, 'e5');
  const two = resolveSignature([file('e5'), file('e7')] as any, saved as any, 'identity');
  assert.notEqual(two.status, 'unique', 'two identical unlabelled inputs are not guessed');
});
