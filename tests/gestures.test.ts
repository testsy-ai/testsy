import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runV12 } from '../src/run.js';
import { afterStage } from '../src/cli/auto-policy.js';
import type { Ask } from '../src/model/ask.js';

/** A canvas "map": wheel over it zooms (zoom level drawn on the canvas and mirrored in #zoom for the test), and two
 * markers are drawn; a click on the red marker opens a DOM popup. Wheel elsewhere on the page does nothing. */
const mapPage = `<!doctype html><title>Map</title><body style="margin:0;font:16px sans-serif"><h1 style="margin:8px">Map example</h1>
<canvas id="m" width="800" height="500" style="display:block;margin-left:40px"></canvas><p id="zoom">zoom 3</p><div id="popup"></div><div style="height:1500px"></div>
<script>let z=3,clicks=0;const c=document.getElementById('m'),x=c.getContext('2d');
function draw(){x.fillStyle='#cde';x.fillRect(0,0,800,500);x.fillStyle='#000';x.font='20px sans-serif';x.fillText('zoom '+z,10,30);x.fillStyle='#d00';x.beginPath();x.arc(300,250,14,0,7);x.fill();x.fillStyle='#00d';x.beginPath();x.arc(520,250,14,0,7);x.fill();}
c.addEventListener('wheel',e=>{e.preventDefault();z+=e.deltaY<0?1:-1;document.getElementById('zoom').textContent='zoom '+z;draw();},{passive:false});
c.addEventListener('click',e=>{clicks++;window.__clicks=clicks;if(Math.hypot(e.offsetX-300,e.offsetY-250)<16)document.getElementById('popup').textContent='Red marker popup';});draw();</script>`;
const listen = async (srv: any) => {
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  return `http://127.0.0.1:${srv.address().port}/`;
};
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
const base = {
  browser: { headless: true, deviceScaleFactor: 1 },
  recordVideo: false,
  timeoutMs: 120000,
  vision: 'always' as const,
};
function harness(
  plan: any,
  decide: (i: any, n: number) => any,
  preClick?: (i: any, purpose: string) => any,
  log: string[] = [],
): Ask {
  let n = 0;
  return async (_p, i, purpose) => {
    log.push(purpose);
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
          sources: [i.currentScreenshot ?? i.sourceScreenshots?.[0]?.id].filter(Boolean),
        })),
      };
    if (purpose === 'pre-click' || purpose === 'pre-click-context') return preClick!(i, purpose);
    return decide(i, n++);
  };
}
const ref = (i: any, pred: (e: any) => boolean) => {
  const e = i.observation.elements.find(pred);
  assert.ok(e, 'element observed');
  return e.ref;
};

test('wheel (V12 point scroll): turns the mouse wheel over the map, which zooms it', async () => {
  const srv = createServer((_q, res) => {
    res.setHeader('content-type', 'text/html');
    res.end(mapPage);
  });
  const url = await listen(srv);
  const out = join(await mkdtemp(join(tmpdir(), 'v12-wheel-')), 'run');
  let zoomText = '';
  const plan = {
    obligations: [
      {
        id: 'zoom',
        kind: 'action',
        requirement: 'Zoom the map in one step',
        sourceQuote: 'zoom the map in one step',
        phase: 'checkpoint',
        dependsOn: [],
      },
    ],
  };
  const ask = harness(plan, (i, n) => {
    if (n === 0)
      return {
        state,
        goal: goal('zoom'),
        next: {
          type: 'act',
          browser: { type: 'wheel', x: 440, y: 300, dy: -120 },
          requirements: ['zoom'],
          fact: {
            description: 'Wheel up over the map',
            target: 'map canvas',
            value: null,
            expectedEffect: 'zoom 4',
          },
          checkpoint: true,
        },
      };
    if (n === 1) {
      zoomText = i.observation.elements.find((e: any) => /^zoom /.test(e.text))?.text;
      return { state, goal: goal('zoom'), next: { type: 'finish' } };
    }
    return { state, goal: goal('zoom'), next: { type: 'finish' } };
  });
  try {
    const { result } = await runV12(
      { url, scenario: 'Open the map and zoom the map in one step.', ...base },
      { out, ask, usage: () => ({ calls: 0 }) },
    );
    assert.equal(result.status, 'passed', result.error ?? '');
    assert.equal(zoomText, 'zoom 4', 'the wheel reached the map');
    const a = JSON.parse(await readFile(join(out, 'trace.json'), 'utf8')).find(
      (t: any) => t.id === 'a1',
    );
    assert.equal(a.action.type, 'wheel');
    assert.deepEqual([a.metadata.click_x, a.metadata.click_y], [440, 300]);
    assert.equal(a.preClick, undefined, 'a wheel is not target-reviewed');
  } finally {
    srv.close();
  }
});

test('pre-click check (ported from V12): a canvas click aimed at the wrong marker is not dispatched; unclear goes to the full screenshot; a confirmed one is clicked', async () => {
  const srv = createServer((_q, res) => {
    res.setHeader('content-type', 'text/html');
    res.end(mapPage);
  });
  const url = await listen(srv);
  const out = join(await mkdtemp(join(tmpdir(), 'v12-preclick-')), 'run');
  const feedbacks: any[] = [];
  const log: string[] = [];
  let review = 0;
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
    ],
  };
  const click = (x: number) => ({
    state,
    goal: goal('open'),
    next: {
      type: 'act',
      browser: { type: 'click_at', x, y: 300 },
      requirements: ['open'],
      fact: {
        description: 'Click the red marker',
        target: 'red marker',
        value: null,
        expectedEffect: 'popup opens',
      },
      checkpoint: true,
    },
  });
  const ask = harness(
    plan,
    (i, n) => {
      feedbacks.push(i.feedback);
      if (n === 0) return click(560); // blue marker: reviewer says incorrect
      if (n === 1) return click(340); // reviewer unclear on crop, confirmed on the full screenshot
      return { state, goal: goal('open'), next: { type: 'finish' } };
    },
    (i, purpose) => {
      review++;
      if (review === 1) {
        assert.equal(purpose, 'pre-click');
        assert.deepEqual(i.intention.target, 'red marker');
        return {
          status: 'incorrect',
          observedTarget: 'blue marker',
          reason: 'Point is on the blue marker.',
        };
      }
      if (review === 2) {
        assert.equal(purpose, 'pre-click');
        return {
          status: 'unclear',
          observedTarget: 'a marker',
          reason: 'Colour not visible in the crop.',
        };
      }
      assert.equal(purpose, 'pre-click-context');
      assert.equal(i.fullScreenshot, true);
      assert.equal(i.previousReview.status, 'unclear');
      return { status: 'confirmed', observedTarget: 'red marker', reason: 'On the red marker.' };
    },
    log,
  );
  try {
    const { result } = await runV12(
      { url, scenario: 'Open the map and open the red marker popup.', ...base },
      { out, ask, usage: () => ({ calls: 0 }) },
    );
    assert.equal(result.status, 'passed', result.error ?? '');
    const trace = JSON.parse(await readFile(join(out, 'trace.json'), 'utf8'));
    const [a1, a2] = [trace.find((t: any) => t.id === 'a1'), trace.find((t: any) => t.id === 'a2')];
    assert.equal(a1.status, 'failed');
    assert.equal(a1.actual.dispatched, false, 'the wrong marker was never clicked');
    assert.match(a1.error, /Pre-click check \(incorrect\).*blue marker/);
    assert.match(JSON.stringify(feedbacks[1]), /Pre-click check/, 'the controller is told why');
    assert.equal(a2.status, 'passed');
    assert.equal(a2.preClick.status, 'confirmed');
    assert.equal(a2.preClick.initialReview.status, 'unclear');
    assert.deepEqual(
      log.filter((p) => p.startsWith('pre-click')),
      ['pre-click', 'pre-click', 'pre-click-context'],
    );
  } finally {
    srv.close();
  }
});

test('coordinate hit test is frame-aware: a same-origin iframe button resolves to its ref (no review); a cross-origin iframe is treated as opaque and reviewed', async () => {
  const inner = createServer((_q, res) => {
    res.setHeader('content-type', 'text/html');
    res.end(
      '<!doctype html><body style="margin:0;background:#eee"><button style="margin:20px;width:160px;height:40px" onclick="this.textContent=\'Pressed\'">Press me</button>',
    );
  });
  const innerUrl = await listen(inner);
  const outer = createServer((q, res) => {
    res.setHeader('content-type', 'text/html');
    if (q.url?.startsWith('/same'))
      return res.end(
        '<!doctype html><body style="margin:0;background:#eee"><button style="margin:20px;width:160px;height:40px" onclick="this.textContent=\'Pressed\'">Press me</button>',
      );
    res.end(
      `<!doctype html><body style="margin:0"><h1 style="height:60px;margin:0">Docs</h1><iframe id="f1" src="/same" style="width:400px;height:120px;border:0;display:block"></iframe><iframe id="f2" src="${innerUrl.replace('127.0.0.1', 'localhost')}" style="width:400px;height:120px;border:0;display:block"></iframe>`,
    );
  });
  const url = await listen(outer);
  const out = join(await mkdtemp(join(tmpdir(), 'v12-frames-')), 'run');
  const log: string[] = [];
  const plan = {
    obligations: [
      {
        id: 'press',
        kind: 'action',
        requirement: 'Press both buttons',
        sourceQuote: 'press both buttons',
        phase: 'checkpoint',
        dependsOn: [],
      },
    ],
  };
  const act = (y: number) => ({
    state,
    goal: goal('press'),
    next: {
      type: 'act',
      browser: { type: 'click_at', x: 100, y },
      requirements: ['press'],
      fact: {
        description: 'Press the button',
        target: 'Press me button',
        value: null,
        expectedEffect: 'Pressed',
      },
    },
  });
  const ask = harness(
    plan,
    (_i, n) =>
      n === 0
        ? act(100)
        : n === 1
          ? act(220)
          : { state, goal: goal('press'), next: { type: 'finish' } },
    () => ({ status: 'confirmed', observedTarget: 'Press me button', reason: 'inside' }),
    log,
  );
  try {
    const { result } = await runV12(
      { url, scenario: 'Open the docs and press both buttons.', ...base },
      { out, ask, usage: () => ({ calls: 0 }) },
    );
    assert.equal(result.status, 'passed', result.error ?? '');
    const trace = JSON.parse(await readFile(join(out, 'trace.json'), 'utf8'));
    const a1 = trace.find((t: any) => t.id === 'a1'),
      a2 = trace.find((t: any) => t.id === 'a2');
    assert.equal(a1.action.type, 'click', 'same-origin iframe hit resolves back to a DOM ref');
    assert.ok(a1.resolvedRef);
    assert.equal(a1.preClick, undefined);
    assert.equal(a2.action.type, 'click_at');
    assert.equal(a2.hit.opaque, true, 'cross-origin iframe is opaque');
    assert.equal(a2.preClick.status, 'confirmed');
    assert.deepEqual(
      log.filter((p) => p.startsWith('pre-click')),
      ['pre-click'],
    );
  } finally {
    outer.close();
    inner.close();
  }
});

test('drag that starts on a DOM element stays a drag (is not converted into a click)', async () => {
  const page = `<!doctype html><title>Slider</title><body style="margin:0"><div id="track" style="position:relative;margin:100px;width:400px;height:20px;background:#ccc"><div id="knob" style="position:absolute;left:0;top:-5px;width:30px;height:30px;background:#06c;cursor:grab" role="slider" aria-label="Volume" tabindex="0"></div></div><p id="v">0</p>
 <script>const k=document.getElementById('knob');let d=false;k.addEventListener('mousedown',()=>d=true);addEventListener('mouseup',()=>d=false);addEventListener('mousemove',e=>{if(!d)return;const x=Math.max(0,Math.min(370,e.clientX-100-15));k.style.left=x+'px';document.getElementById('v').textContent=Math.round(x/3.7);});</script>`;
  const srv = createServer((_q, res) => {
    res.setHeader('content-type', 'text/html');
    res.end(page);
  });
  const url = await listen(srv);
  const out = join(await mkdtemp(join(tmpdir(), 'v12-drag-')), 'run');
  let value = '';
  const plan = {
    obligations: [
      {
        id: 'set',
        kind: 'action',
        requirement: 'Drag the volume to about half',
        sourceQuote: 'drag the volume to about half',
        phase: 'checkpoint',
        dependsOn: [],
      },
    ],
  };
  const ask = harness(
    plan,
    (i, n) => {
      if (n === 0)
        return {
          state,
          goal: goal('set'),
          next: {
            type: 'act',
            browser: { type: 'drag', from: { x: 115, y: 110 }, to: { x: 300, y: 110 } },
            requirements: ['set'],
            fact: {
              description: 'Drag knob',
              target: 'Volume knob',
              value: '50',
              expectedEffect: 'about 50',
            },
          },
        };
      value = i.observation.elements.find((e: any) => /^\d+$/.test(e.text))?.text ?? value;
      return { state, goal: goal('set'), next: { type: 'finish' } };
    },
    () => {
      throw Error('no review for drag');
    },
  );
  try {
    const { result } = await runV12(
      { url, scenario: 'Open the page and drag the volume to about half.', ...base },
      { out, ask, usage: () => ({ calls: 0 }) },
    );
    assert.equal(result.status, 'passed', result.error ?? '');
    const a1 = JSON.parse(await readFile(join(out, 'trace.json'), 'utf8')).find(
      (t: any) => t.id === 'a1',
    );
    assert.equal(a1.action.type, 'drag');
    assert.ok(Number(value) >= 40 && Number(value) <= 60, 'knob moved: ' + value);
  } finally {
    srv.close();
  }
});

test('tester-limitation stop: its own category, never a site defect, no warm demotion', async () => {
  const srv = createServer((_q, res) => {
    res.setHeader('content-type', 'text/html');
    res.end(mapPage);
  });
  const url = await listen(srv);
  const out = join(await mkdtemp(join(tmpdir(), 'v12-limit-')), 'run');
  const plan = {
    obligations: [
      {
        id: 'rot',
        kind: 'action',
        requirement: 'Rotate the map with two fingers',
        sourceQuote: 'rotate the map with two fingers',
        phase: 'checkpoint',
        dependsOn: [],
      },
    ],
  };
  const inner = harness(plan, () => ({
    state,
    goal: goal('rot'),
    next: {
      type: 'stop',
      reason: 'Two-finger rotation is not an available action.',
      blocker: 'tester-limitation',
    },
  }));
  const ask: Ask = async (p, i, purpose, img) =>
    purpose === 'verify'
      ? {
          checks: i.assigned.map((o: any) => ({
            id: o.id,
            status: 'missing',
            reason: 'not performed',
            sources: [],
          })),
        }
      : inner(p, i, purpose, img);
  try {
    const { result } = await runV12(
      { url, scenario: 'Open the map and rotate the map with two fingers.', ...base },
      { out, ask, usage: () => ({ calls: 0 }) },
    );
    assert.equal(result.status, 'failed');
    assert.equal(result.category, 'tester_limitation');
    assert.match(String(result.error), /tester-limitation/);
    const p = { consecutiveReplayFailures: 1 } as any;
    assert.deepEqual(
      afterStage('warm' as any, { status: 'failed', category: 'tester_limitation' } as any, p),
      { next: 'cold', policy: p, compileLock: false },
    );
  } finally {
    srv.close();
  }
});

test('hover_at shows a canvas tooltip; a select whose option text carries invisible bidi isolates is still chosen by its displayed text', async () => {
  const page = `<!doctype html><title>Chart</title><body style="margin:0"><canvas id="c" width="600" height="300" style="display:block"></canvas><p id="tip">-</p>
 <select id="z" aria-label="Zoom"><option value="auto">Automatic</option><option value="1">⁨100⁩%</option><option value="2">⁨200⁩%</option></select><p id="zv">auto</p>
 <script>const c=document.getElementById('c');c.addEventListener('mousemove',e=>{document.getElementById('tip').textContent=e.offsetX>100&&e.offsetX<200?'January: 42':'-';});
 document.getElementById('z').addEventListener('change',e=>{document.getElementById('zv').textContent=e.target.value;});</script>`;
  const srv = createServer((_q, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end(page);
  });
  const url = await listen(srv);
  const out = join(await mkdtemp(join(tmpdir(), 'v12-hover-')), 'run');
  let tip = '',
    zv = '';
  const plan = {
    obligations: [
      {
        id: 'tip',
        kind: 'action',
        requirement: 'Hover January',
        sourceQuote: 'hover January',
        phase: 'checkpoint',
        dependsOn: [],
      },
      {
        id: 'zoom',
        kind: 'action',
        requirement: 'Set zoom to 200%',
        sourceQuote: 'set zoom to 200%',
        phase: 'checkpoint',
        dependsOn: [],
      },
    ],
  };
  const ask = harness(
    plan,
    (i, n) => {
      if (n === 0)
        return {
          state,
          goal: goal('tip'),
          next: {
            type: 'act',
            browser: { type: 'hover_at', x: 150, y: 150 },
            requirements: ['tip'],
            fact: {
              description: 'Hover the January bar',
              target: 'January bar',
              value: null,
              expectedEffect: 'tooltip',
            },
          },
        };
      if (n === 1) {
        tip = i.observation.elements.find((e: any) => /January/.test(e.text))?.text ?? '';
        return {
          state,
          goal: goal('zoom'),
          next: {
            type: 'act',
            browser: {
              type: 'select',
              ref: ref(i, (e) => e.role === 'combobox' || e.tag === 'select'),
              option: '200%',
            },
            requirements: ['zoom'],
            fact: { description: 'Zoom 200%', target: 'Zoom', value: '200%', expectedEffect: '2' },
          },
        };
      }
      if (n === 2) {
        zv = i.observation.elements.find((e: any) => /^(2|auto)$/.test(e.text))?.text ?? '';
      }
      return { state, goal: goal('zoom'), next: { type: 'finish' } };
    },
    () => {
      throw Error('no review for hover');
    },
  );
  try {
    const { result } = await runV12(
      { url, scenario: 'Open the chart, hover January and set zoom to 200%.', ...base },
      { out, ask, usage: () => ({ calls: 0 }) },
    );
    assert.equal(result.status, 'passed', result.error ?? '');
    assert.equal(tip, 'January: 42');
    assert.equal(zv, '2');
    const h = JSON.parse(await readFile(join(out, 'trace.json'), 'utf8')).find(
      (t: any) => t.action?.type === 'hover_at',
    );
    assert.equal(h.visualSettle.changed, false, 'the canvas itself did not change');
    assert.match(h.receipt.canvas, /looks the same/);
  } finally {
    srv.close();
  }
});

test('a cut-off controller response is asked again (nothing executed), not an engine failure', async () => {
  const srv = createServer((_q, res) => {
    res.setHeader('content-type', 'text/html');
    res.end(
      '<!doctype html><title>T</title><button onclick="this.textContent=\'Done\'">Go</button>',
    );
  });
  const url = await listen(srv);
  const out = join(await mkdtemp(join(tmpdir(), 'v12-incomplete-')), 'run');
  let fb: any;
  const plan = {
    obligations: [
      {
        id: 'go',
        kind: 'action',
        requirement: 'Press Go',
        sourceQuote: 'press Go',
        phase: 'checkpoint',
        dependsOn: [],
      },
    ],
  };
  const inner = harness(plan, (i, n) => {
    if (n === 0) fb = i.feedback;
    return n === 0
      ? {
          state,
          goal: goal('go'),
          next: {
            type: 'act',
            browser: { type: 'click', ref: ref(i, (e) => e.text === 'Go') },
            requirements: ['go'],
            fact: { description: 'Press Go', target: 'Go', value: null, expectedEffect: 'Done' },
          },
        }
      : { state, goal: goal('go'), next: { type: 'finish' } };
  });
  let first = true;
  const ask: Ask = async (p, i, purpose, img) => {
    if (purpose === 'decide' && first) {
      first = false;
      throw Error('Model output incomplete; nothing executed');
    }
    return inner(p, i, purpose, img);
  };
  try {
    const { result } = await runV12(
      {
        url,
        scenario: 'Open the page and press Go.',
        browser: { headless: true, deviceScaleFactor: 1 },
        recordVideo: false,
        timeoutMs: 60000,
      },
      { out, ask, usage: () => ({ calls: 0 }) },
    );
    assert.equal(result.status, 'passed', result.error ?? '');
    assert.match(JSON.stringify(fb), /cut off/);
  } finally {
    srv.close();
  }
});

test('review presentation: drag path and wheel badge are drawn, ignored by effect detection, and removed', async () => {
  const { chromium } = await import('playwright');
  const { SHOW_SCRIPT, showDrag, showWheel, showHide } =
    await import('../src/web/browser/present.js');
  const { mutationCount } = await import('../src/run.js');
  const browser = await chromium.launch({ headless: true });
  const p = await browser.newPage();
  try {
    await p.setContent('<canvas width="400" height="300"></canvas>');
    await p.evaluate(SHOW_SCRIPT);
    const m0 = await mutationCount(p);
    await showDrag(
      p,
      [
        { x: 50, y: 50 },
        { x: 300, y: 200 },
      ],
      300,
    );
    assert.equal(
      await p.evaluate(`document.querySelectorAll('svg[data-qa-presentation] polyline').length`),
      1,
    );
    await p.waitForTimeout(400);
    assert.match(
      (await p.evaluate(`document.getElementById('__qa_cursor').style.transform`)) as string,
      /298px, 199px/,
      'pointer reached the drag end',
    );
    await showWheel(p, 200, 150, -120);
    assert.match(
      (await p.evaluate(
        `[...document.querySelectorAll('[data-qa-presentation]')].map(e=>e.textContent).join('|')`,
      )) as string,
      /wheel/,
    );
    await showHide(p);
    assert.equal(
      await p.evaluate(
        `document.querySelectorAll('[data-qa-presentation]:not(#__qa_cursor)').length`,
      ),
      0,
    );
    assert.equal(await mutationCount(p), m0);
  } finally {
    await browser.close();
  }
});

test('canvas actions wait for the canvas to stop animating before the next look', async () => {
  const page = `<!doctype html><title>Anim</title><body style="margin:0"><canvas id="c" width="600" height="300" style="display:block"></canvas><p id="z">zoom 3</p>
 <script>const c=document.getElementById('c'),x=c.getContext('2d');let z=3,t=0;function draw(){x.fillStyle='#fff';x.fillRect(0,0,600,300);x.fillStyle='#000';x.font='30px sans-serif';x.fillText('zoom '+z.toFixed(2),20,40);}
 c.addEventListener('wheel',e=>{e.preventDefault();const from=z,to=z+1,s=performance.now();(function step(n){const k=Math.min(1,(n-s)/700);z=from+(to-from)*k;draw();if(k<1)requestAnimationFrame(step);else document.getElementById('z').textContent='zoom '+z;})(s);},{passive:false});draw();</script>`;
  const srv = createServer((_q, res) => {
    res.setHeader('content-type', 'text/html');
    res.end(page);
  });
  const url = await listen(srv);
  const out = join(await mkdtemp(join(tmpdir(), 'v12-settle-')), 'run');
  let seen = '';
  const plan = {
    obligations: [
      {
        id: 'zoom',
        kind: 'action',
        requirement: 'Zoom in once',
        sourceQuote: 'zoom in once',
        phase: 'checkpoint',
        dependsOn: [],
      },
    ],
  };
  const ask = harness(plan, (i, n) => {
    if (n === 0)
      return {
        state,
        goal: goal('zoom'),
        next: {
          type: 'act',
          browser: { type: 'wheel', x: 300, y: 150, dy: -100 },
          requirements: ['zoom'],
          fact: {
            description: 'Wheel up',
            target: 'canvas',
            value: null,
            expectedEffect: 'zoom 4',
          },
        },
      };
    seen = i.observation.elements.find((e: any) => /^zoom/.test(e.text))?.text ?? '';
    return { state, goal: goal('zoom'), next: { type: 'finish' } };
  });
  try {
    const { result } = await runV12(
      { url, scenario: 'Open the page and zoom in once.', ...base },
      { out, ask, usage: () => ({ calls: 0 }) },
    );
    assert.equal(result.status, 'passed', result.error ?? '');
    assert.equal(seen, 'zoom 4', 'the next look came after the animation finished');
    const a1 = JSON.parse(await readFile(join(out, 'trace.json'), 'utf8')).find(
      (t: any) => t.id === 'a1',
    );
    assert.equal(a1.visualSettle.stable, true);
    assert.ok(a1.visualSettle.ms >= 200, JSON.stringify(a1.visualSettle));
    assert.equal(a1.visualSettle.changed, true, JSON.stringify(a1.visualSettle));
    assert.match(a1.receipt.canvas, /visibly changed/);
  } finally {
    srv.close();
  }
});

test('an invented requirement id in a decision is an invalid decision to redo, not an engine failure', async () => {
  const srv = createServer((_q, res) => {
    res.setHeader('content-type', 'text/html');
    res.end(
      '<!doctype html><title>T</title><button onclick="this.textContent=\'Done\'">Go</button>',
    );
  });
  const url = await listen(srv);
  const out = join(await mkdtemp(join(tmpdir(), 'v12-badreq-')), 'run');
  let fb: any;
  const plan = {
    obligations: [
      {
        id: 'go',
        kind: 'action',
        requirement: 'Press Go',
        sourceQuote: 'press Go',
        phase: 'checkpoint',
        dependsOn: [],
      },
    ],
  };
  const ask = harness(plan, (i, n) => {
    if (n === 1) fb = i.feedback;
    const press = (req: string[]) => ({
      state,
      goal: goal('go'),
      next: {
        type: 'act',
        browser: { type: 'click', ref: ref(i, (e) => e.text === 'Go') },
        requirements: req,
        fact: { description: 'Press Go', target: 'Go', value: null, expectedEffect: 'Done' },
      },
    });
    return n === 0
      ? press(['dismiss-notice'])
      : n === 1
        ? press(['go'])
        : { state, goal: goal('go'), next: { type: 'finish' } };
  });
  try {
    const { result } = await runV12(
      {
        url,
        scenario: 'Open the page and press Go.',
        browser: { headless: true, deviceScaleFactor: 1 },
        recordVideo: false,
        timeoutMs: 60000,
      },
      { out, ask, usage: () => ({ calls: 0 }) },
    );
    assert.equal(result.status, 'passed', result.error ?? '');
    assert.match(JSON.stringify(fb), /Unknown requirement id\(s\): dismiss-notice/);
  } finally {
    srv.close();
  }
});
