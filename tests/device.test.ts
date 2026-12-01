import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runV12 } from '../src/run.js';
import { resolveDevice } from '../src/web/browser/device.js';
import { validateWarmLock } from '../src/warm/core.js';
import type { Ask } from '../src/model/ask.js';

/** Records how it was touched: taps on the button, a one-finger stroke and a two-finger pinch on the canvas, and the
 * mouse path (with Shift state) of a desktop drag. */
const page = `<!doctype html><title>Pad</title><meta name="viewport" content="width=device-width,initial-scale=1"><body style="margin:0;font:16px sans-serif">
<button id="b" style="margin:10px;width:140px;height:44px">Press</button><p id="log">none</p><p id="vw"></p>
<canvas id="c" width="360" height="300" style="display:block;margin:10px;border:1px solid #999;touch-action:none"></canvas>
<script>const L=document.getElementById('log'),c=document.getElementById('c');document.getElementById('vw').textContent='vw '+innerWidth+' touch '+('ontouchstart' in window);
let kind='',moves=0,maxD=0,minD=1e9,pts=[],shift=null;
document.getElementById('b').addEventListener('touchstart',()=>{kind='tap'});document.getElementById('b').addEventListener('click',()=>{L.textContent=(kind||'mouse')+' press'});
c.addEventListener('touchstart',e=>{moves=0;maxD=0;minD=1e9;});
c.addEventListener('touchmove',e=>{moves++;if(e.touches.length===2){const d=Math.hypot(e.touches[0].clientX-e.touches[1].clientX,e.touches[0].clientY-e.touches[1].clientY);maxD=Math.max(maxD,d);minD=Math.min(minD,d);}});
c.addEventListener('touchend',e=>{if(e.touches.length===0)L.textContent=maxD>0?('pinch '+(maxD>minD*1.5?'out':'flat')):('stroke '+(moves>5?'ok':'short'));});
c.addEventListener('mousedown',e=>{pts=[];shift=e.shiftKey;});c.addEventListener('mousemove',e=>{if(e.buttons)pts.push([e.offsetX,e.offsetY]);});
c.addEventListener('mouseup',e=>{const nearVia=pts.some(([x,y])=>Math.hypot(x-300,y-40)<12);L.textContent='mouse drag '+(nearVia?'via':'straight')+(shift?' shift':'');});</script>`;
const state = {
  page: 'Pad',
  subject: 'pad',
  phase: 'p',
  previousActionEffect: 'confirmed',
  effectEvidence: 'e',
};
const goal = { requirementIds: ['r'], goal: 'g', progress: 'advanced', evidence: 'e' };
const plan = {
  obligations: [
    {
      id: 'r',
      kind: 'action',
      requirement: 'Use the pad',
      sourceQuote: 'use the pad',
      phase: 'checkpoint',
      dependsOn: [],
    },
  ],
};
const act = (browser: any) => ({
  state,
  goal,
  next: {
    type: 'act',
    browser,
    requirements: ['r'],
    fact: { description: 'd', target: 't', value: null, expectedEffect: 'e' },
  },
});
function harness(steps: ((i: any) => any)[], seen: string[], feedback: any[]): Ask {
  let n = 0;
  return async (_p, i, purpose) => {
    if (purpose === 'ui-inspection')
      return { status: 'no-visible-defect', reason: 'test', findings: [] };
    if (purpose === 'plan') return plan;
    if (purpose === 'plan-coverage') return { gaps: [] };
    if (purpose === 'final-consistency') return { issues: [], uncoveredRequirements: [] };
    if (purpose === 'verify-evidence') return { screenshotIds: [i.catalog.at(-1).id], reason: 's' };
    if (purpose === 'verify')
      return {
        checks: i.assigned.map((o: any) => ({
          id: o.id,
          status: 'verified',
          reason: 's',
          sources: [i.currentScreenshot ?? i.sourceScreenshots?.[0]?.id].filter(Boolean),
        })),
      };
    if (purpose === 'pre-click')
      return { status: 'confirmed', observedTarget: 'canvas', reason: 'ok' };
    if (n > 0) {
      seen.push(
        i.observation.elements.find(
          (e: any) => e.ref && /press|stroke|pinch|drag|none/.test(e.text) && e.tag === 'p',
        )?.text ?? '?',
      );
      feedback.push(i.feedback);
    }
    if (n === 0)
      seen.push(
        i.observation.elements.find((e: any) => /^vw /.test(e.text))?.text +
          ' | ' +
          JSON.stringify(i.device),
      );
    const f = steps[n++];
    return f ? f(i) : { state, goal, next: { type: 'finish' } };
  };
}
const listen = async (srv: any) => {
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  return `http://127.0.0.1:${srv.address().port}/`;
};
const ref = (i: any, t: string) => i.observation.elements.find((e: any) => e.text === t).ref;

test('device presets: mobile and tablet are touch devices with their viewport; custom sizes are honoured', () => {
  const ua =
    'Mozilla/5.0 (Macintosh) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.7390.37 Safari/537.36';
  const m = resolveDevice('mobile', ua);
  assert.deepEqual([m.viewport, m.touch, m.mobile], [{ width: 412, height: 914 }, true, true]);
  assert.deepEqual(
    resolveDevice({ width: 1001, height: 701, touch: false, mobile: false }, ua).viewport,
    { width: 1000, height: 700 },
    'even size for the video encoder',
  );
  assert.match(m.userAgent, /Android.*Chrome\/141\.0\.7390\.37 Mobile/);
  const t = resolveDevice('tablet', ua);
  assert.deepEqual([t.viewport.width, t.touch], [820, true]);
  assert.doesNotMatch(t.userAgent, /Mobile/);
  assert.deepEqual(resolveDevice('desktop', ua).viewport, { width: 1280, height: 800 });
  const c = resolveDevice({ width: 1024, height: 700, touch: true, mobile: false }, ua);
  assert.deepEqual([c.viewport, c.touch, c.userAgent], [{ width: 1024, height: 700 }, true, ua]);
});

test('on a touch device: taps, a finger stroke and a pinch; hover and wheel are refused with a reason', async () => {
  const srv = createServer((_q, res) => {
    res.setHeader('content-type', 'text/html');
    res.end(page);
  });
  const url = await listen(srv);
  const out = join(await mkdtemp(join(tmpdir(), 'v12-touch-')), 'run');
  const seen: string[] = [],
    fb: any[] = [];
  const ask = harness(
    [
      (i) => act({ type: 'click', ref: ref(i, 'Press') }),
      () =>
        act({
          type: 'drag',
          from: { x: 60, y: 200 },
          via: [
            { x: 150, y: 260 },
            { x: 250, y: 200 },
          ],
          to: { x: 330, y: 280 },
        }),
      () => act({ type: 'pinch', x: 190, y: 250, scale: 2.5 }),
      (i) => act({ type: 'hover', ref: ref(i, 'Press') }),
      () => act({ type: 'wheel', x: 190, y: 250, dy: -100 }),
    ],
    seen,
    fb,
  );
  try {
    const { result } = await runV12(
      {
        url,
        scenario: 'Open the pad and use the pad.',
        browser: { headless: true, deviceScaleFactor: 1 },
        recordVideo: true,
        timeoutMs: 120000,
        vision: 'always',
        device: 'mobile',
      },
      { out, ask, usage: () => ({ calls: 0 }) },
    );
    assert.equal(result.status, 'passed', result.error ?? '');
    assert.match(seen[0], /^vw 412 touch true \| .*"touch":true/);
    assert.deepEqual(seen.slice(1, 4), ['tap press', 'stroke ok', 'pinch out']);
    assert.match(JSON.stringify(fb[3]), /No hover on a touch screen/);
    assert.match(JSON.stringify(fb[4]), /No mouse wheel on a touch screen/);
    assert.equal((result as any).device.name, 'mobile');
    const { stat } = await import('node:fs/promises');
    assert.ok(
      (await stat(join(out, 'customer', 'review.mp4'))).size > 1000,
      'review video rendered for the phone viewport',
    );
    const caps = JSON.parse(await readFile(join(out, 'motion-review.json'), 'utf8'))
      .chapters.filter((c: any) => !c.hold)
      .map((c: any) => c.caption.split(' ')[0]);
    for (const w of ['Tap', 'Swipe', 'Pinch'])
      assert.ok(
        caps.includes(w),
        'review video shows the ' + w + ' gesture: ' + JSON.stringify(caps),
      );
  } finally {
    srv.close();
  }
});

test('desktop drag follows its via points and holds modifier keys; a warm lock is bound to its device', async () => {
  const srv = createServer((_q, res) => {
    res.setHeader('content-type', 'text/html');
    res.end(page);
  });
  const url = await listen(srv);
  const out = join(await mkdtemp(join(tmpdir(), 'v12-via-')), 'run');
  const seen: string[] = [],
    fb: any[] = [];
  const ask = harness(
    [
      () =>
        act({
          type: 'drag',
          from: { x: 40, y: 200 },
          via: [{ x: 310, y: 150 }],
          to: { x: 300, y: 300 },
          modifiers: ['Shift'],
        }),
    ],
    seen,
    fb,
  );
  try {
    const { result } = await runV12(
      {
        url,
        scenario: 'Open the pad and use the pad.',
        browser: { headless: true, deviceScaleFactor: 1 },
        recordVideo: false,
        timeoutMs: 120000,
        vision: 'always',
      },
      { out, ask, usage: () => ({ calls: 0 }) },
    );
    assert.equal(result.status, 'passed', result.error ?? '');
    assert.equal(seen[1], 'mouse drag via shift');
    const lock = {
      version: 'v11-warm-1',
      id: 'x',
      coldRunId: 'c',
      coldOut: 'o',
      request: { url, scenario: 's', device: 'mobile' },
      contract: plan,
      integrity: { requestHash: 'h', contractHash: 'h' },
      steps: [
        {
          id: 'c0',
          kind: 'capture',
          name: 'n',
          requirements: ['r'],
          captureKind: 'value',
          subject: 's',
          property: 'p',
          context: '',
          targets: [
            { tag: 'p', role: null, name: '', text: 't', sig: {}, ordinal: 0, structureKey: 'p' },
          ],
        },
      ],
      compile: { calls: 1, classifications: [], skipped: [] },
    };
    assert.throws(() => validateWarmLock(lock, { url, scenario: 's' }), /different device/);
  } finally {
    srv.close();
  }
});

test('right-click, double-click and keyboard shortcuts on a canvas (desktop); long press and double tap on touch', async () => {
  const pg = `<!doctype html><title>Ctx</title><body style="margin:0"><canvas id="c" width="400" height="300" style="display:block"></canvas><p id="log">none</p>
 <script>const L=document.getElementById('log'),c=document.getElementById('c');const add=t=>{L.textContent=L.textContent==='none'?t:L.textContent+','+t;};
 c.addEventListener('contextmenu',e=>{e.preventDefault();add('context')});c.addEventListener('dblclick',()=>add('double'));
 addEventListener('keydown',e=>{if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='z')add('undo');});</script>`;
  const srv = createServer((_q, res) => {
    res.setHeader('content-type', 'text/html');
    res.end(pg);
  });
  const url = await listen(srv);
  for (const device of ['desktop', 'tablet'] as const) {
    let logText = '';
    let n = 0;
    const ask: Ask = async (_p, i, purpose) => {
      if (purpose === 'ui-inspection')
        return { status: 'no-visible-defect', reason: 'test', findings: [] };
      if (purpose === 'plan') return plan;
      if (purpose === 'plan-coverage') return { gaps: [] };
      if (purpose === 'final-consistency') return { issues: [], uncoveredRequirements: [] };
      if (purpose === 'verify-evidence')
        return { screenshotIds: [i.catalog.at(-1).id], reason: 's' };
      if (purpose === 'verify')
        return {
          checks: i.assigned.map((o: any) => ({
            id: o.id,
            status: 'verified',
            reason: 's',
            sources: [i.currentScreenshot ?? i.sourceScreenshots?.[0]?.id].filter(Boolean),
          })),
        };
      if (purpose === 'pre-click')
        return { status: 'confirmed', observedTarget: 'canvas', reason: 'ok' };
      const k = n++;
      logText = i.observation.elements.find((e: any) => e.tag === 'p')?.text ?? logText;
      if (k === 0) return act({ type: 'click_at', x: 200, y: 150, button: 'right' });
      if (k === 1) return act({ type: 'click_at', x: 200, y: 150, count: 2 });
      if (k === 2 && device === 'desktop')
        return act({ type: 'press', ref: null, key: 'ControlOrMeta+Z' });
      return { state, goal, next: { type: 'finish' } };
    };
    const out = join(await mkdtemp(join(tmpdir(), 'v12-ctx-')), device);
    try {
      const { result } = await runV12(
        {
          url,
          scenario: 'Open the pad and use the pad.',
          browser: { headless: true, deviceScaleFactor: 1 },
          recordVideo: false,
          timeoutMs: 60000,
          vision: 'always',
          device,
        },
        { out, ask, usage: () => ({ calls: 0 }) },
      );
      assert.equal(result.status, 'passed', result.error ?? '');
      assert.equal(
        logText,
        device === 'desktop' ? 'context,double,undo' : 'context,double',
        device,
      );
    } catch (e) {
      srv.close();
      throw e;
    }
  }
  srv.close();
});
