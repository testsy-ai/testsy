import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runV12 } from '../src/run.js';
import { browserActionSchema } from '../src/protocol/controller.js';
import type { Ask } from '../src/model/ask.js';

/** Touch-device gestures without vision: swipe from the screen edge, finger scrolling, pull-to-refresh, two-finger
 * rotate / pan / tap, text selection with a finger, and turning the device. Pages count the touch events they see. */
const page = `<!doctype html><title>Touch</title><body style="margin:0;font:16px sans-serif">
<nav id="dr" style="position:fixed;top:0;left:0;bottom:0;width:240px;background:#223;color:#fff;transform:translateX(-100%);z-index:9">Menu</nav>
<div id="feed" style="height:220px;overflow:auto;border:1px solid #889;touch-action:pan-y">${Array.from({ length: 20 }, (_, i) => `<div style="height:44px;border-bottom:1px solid #eee">Post ${i + 1}</div>`).join('')}</div>
<div id="ph" style="width:260px;height:160px;background:#cde;touch-action:none;margin:8px">Photo</div>
<p id="t">The quick brown fox jumps over the lazy dog.</p>
<p id="out">log:</p>
<script>const log=[];const R=t=>{log.push(t);document.getElementById('out').textContent='log: '+log.join(' | ');};
let x0=null,dx=0;addEventListener('touchstart',e=>{const x=e.touches[0].clientX;x0=x<24?x:null;dx=0;});addEventListener('touchmove',e=>{if(x0!==null)dx=e.touches[0].clientX-x0;},{passive:true});addEventListener('touchend',()=>{if(x0!==null&&dx>100)R('drawer open');x0=null;});
const f=document.getElementById('feed');let y0=null,pull=0;f.addEventListener('touchstart',e=>{y0=f.scrollTop===0?e.touches[0].clientY:null;pull=0;});f.addEventListener('touchmove',e=>{if(y0!==null)pull=e.touches[0].clientY-y0;});f.addEventListener('touchend',()=>{if(y0!==null&&pull>80)R('refreshed');});
let st=0;f.addEventListener('scroll',()=>{clearTimeout(st);st=setTimeout(()=>{if(f.scrollTop>100)R('feed scrolled');},120);});
const ph=document.getElementById('ph');let a0=null,c0=null,deg=0,n=0,moved=false,t0=0;const ang=t=>Math.atan2(t[1].clientY-t[0].clientY,t[1].clientX-t[0].clientX)*180/Math.PI;
ph.addEventListener('touchstart',e=>{n=Math.max(n,e.touches.length);if(e.touches.length===1){n=1;moved=false;t0=Date.now();}if(e.touches.length===2)a0=ang(e.touches);});
ph.addEventListener('touchmove',e=>{moved=true;if(e.touches.length===2&&a0!==null){let d=ang(e.touches)-a0;if(d>180)d-=360;if(d<-180)d+=360;deg=d;}});
ph.addEventListener('touchend',e=>{if(e.touches.length)return;if(n===2&&!moved&&Date.now()-t0<300)R('two-finger tap');else if(n===2&&Math.abs(deg)>20)R('rotated '+Math.round(deg));n=0;a0=null;deg=0;});
document.addEventListener('selectionchange',()=>{const s=String(getSelection());if(s==='brown fox')R('selected brown fox');});
addEventListener('resize',()=>{if(innerWidth>innerHeight&&screen.orientation&&/landscape/.test(screen.orientation.type))R('landscape '+innerWidth);});</script>`;
const state = {
  page: 'p',
  subject: 's',
  phase: 'p',
  previousActionEffect: 'confirmed',
  effectEvidence: 'e',
};
const act = (browser: any) => ({
  state,
  goal: { requirementIds: ['x'], goal: 'g', progress: 'advanced', evidence: 'e' },
  next: {
    type: 'act',
    browser,
    requirements: ['x'],
    fact: { description: 'gesture', target: 't', value: null, expectedEffect: 'e' },
  },
});
const plan = {
  obligations: [
    {
      id: 'x',
      kind: 'action',
      requirement: 'Try the touch gestures',
      sourceQuote: 'try the touch gestures',
      phase: 'checkpoint',
      dependsOn: [],
    },
  ],
};

test('touch schema: swipe, multi_touch and rotate validate; bad values are refused', () => {
  for (const a of [
    { type: 'swipe', ref: null, direction: 'right', edge: true },
    { type: 'swipe', ref: 'e1', direction: 'up', distance: 400, speed: 'normal' },
    { type: 'swipe', ref: 'e1', direction: 'left', speed: null, distance: null, edge: null },
    { type: 'multi_touch', ref: 'e1', gesture: 'rotate', degrees: 45 },
    { type: 'multi_touch', ref: 'e1', gesture: 'tap', fingers: 2 },
    {
      type: 'multi_touch',
      ref: 'e1',
      gesture: 'pan',
      dx: 0,
      dy: -100,
      degrees: null,
      scale: null,
      fingers: null,
    },
    { type: 'rotate', orientation: 'landscape' },
  ])
    assert.ok(browserActionSchema.safeParse(a).success, JSON.stringify(a));
  for (const a of [
    { type: 'swipe', ref: null, direction: 'diagonal' },
    { type: 'multi_touch', ref: 'e1', gesture: 'spin' },
    { type: 'multi_touch', ref: 'e1', gesture: 'tap', fingers: 5 },
    { type: 'rotate', orientation: 'upside-down' },
  ])
    assert.equal(browserActionSchema.safeParse(a).success, false, JSON.stringify(a));
});

test('touch gestures on a phone: edge swipe, pull-to-refresh, finger scroll, two-finger rotate and tap, finger text selection, turning the device', async () => {
  const srv = createServer((_q, res) => {
    res.setHeader('content-type', 'text/html');
    res.end(page);
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const url = `http://127.0.0.1:${(srv.address() as any).port}/`;
  const find = (i: any, re: RegExp) => {
    const e = i.observation.elements.find((e: any) => re.test(e.text ?? ''));
    assert.ok(e, String(re));
    return e.ref;
  };
  const steps = [
    () => ({ type: 'swipe', ref: null, direction: 'right', edge: true, distance: 200 }),
    (i: any) => ({
      type: 'swipe',
      ref: find(i, /^Post 1$/),
      direction: 'down',
      distance: 180,
      speed: 'normal',
    }),
    (i: any) => ({ type: 'swipe', ref: find(i, /^Post 2$/), direction: 'up', distance: 180 }),
    (i: any) => ({ type: 'multi_touch', ref: find(i, /^Photo$/), gesture: 'rotate', degrees: 45 }),
    (i: any) => ({ type: 'multi_touch', ref: find(i, /^Photo$/), gesture: 'tap' }),
    (i: any) => ({ type: 'select_text', ref: find(i, /quick brown fox/), text: 'brown fox' }),
    () => ({ type: 'rotate', orientation: 'landscape' }),
  ];
  let log = '',
    vision = false,
    device: any;
  const ask: Ask = async (_p, i, purpose) => {
    if (purpose === 'plan-coverage') return { gaps: [] };
    if (/^plan/.test(purpose)) return plan;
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
    vision ||= !!i.visionActive;
    device = i.device;
    const k = ((ask as any).n = ((ask as any).n ?? -1) + 1);
    if (k < steps.length) return act(steps[k](i));
    log = i.observation.elements.find((e: any) => /^log:/.test(e.text ?? ''))?.text ?? '';
    return {
      state,
      goal: { requirementIds: ['x'], goal: 'g', progress: 'complete', evidence: 'e' },
      next: { type: 'finish' },
    };
  };
  const dir = await mkdtemp(join(tmpdir(), 'v12-touch-'));
  try {
    const r = await runV12(
      {
        url,
        scenario: 'Open the page and try the touch gestures.',
        browser: { headless: true, deviceScaleFactor: 1 },
        recordVideo: false,
        timeoutMs: 120000,
        uiInspection: 'off',
        vision: 'auto',
        device: 'mobile',
      },
      { out: join(dir, 'run'), ask, usage: () => ({ calls: 0 }) },
    );
    assert.equal(r.result.status, 'passed', r.result.error ?? '');
    assert.equal(vision, false, 'no vision needed');
    for (const want of [
      'drawer open',
      'refreshed',
      'feed scrolled',
      'rotated 45',
      'two-finger tap',
      'selected brown fox',
      'landscape 914',
    ])
      assert.ok(log.includes(want), want + ' in ' + log);
    assert.equal(device.width, 914, 'the controller sees the turned viewport');
    const trace = JSON.parse(await readFile(join(dir, 'run', 'trace.json'), 'utf8'));
    assert.ok(
      trace.filter((t: any) => t.op === 'act').every((t: any) => t.status === 'passed'),
      'all dispatched',
    );
    assert.match(trace.find((t: any) => t.action?.type === 'swipe').actual.modality, /touch/);
  } finally {
    srv.close();
  }
});

test('desktop refuses finger-only gestures with a reason', async () => {
  const srv = createServer((_q, res) => {
    res.setHeader('content-type', 'text/html');
    res.end(page);
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const url = `http://127.0.0.1:${(srv.address() as any).port}/`;
  const ask: Ask = async (_p, i, purpose) => {
    if (purpose === 'plan-coverage') return { gaps: [] };
    if (/^plan/.test(purpose)) return plan;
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
    const k = ((ask as any).n = ((ask as any).n ?? -1) + 1);
    if (k === 0)
      return act({
        type: 'multi_touch',
        ref: i.observation.elements.find((e: any) => e.text === 'Photo').ref,
        gesture: 'rotate',
        degrees: 30,
      });
    if (k === 1) return act({ type: 'rotate', orientation: 'landscape' });
    return {
      state,
      goal: { requirementIds: ['x'], goal: 'g', progress: 'complete', evidence: 'e' },
      next: { type: 'finish' },
    };
  };
  const dir = await mkdtemp(join(tmpdir(), 'v12-touch-desk-'));
  try {
    await runV12(
      {
        url,
        scenario: 'Open the page and try the touch gestures.',
        browser: { headless: true, deviceScaleFactor: 1 },
        recordVideo: false,
        timeoutMs: 60000,
        uiInspection: 'off',
      },
      { out: join(dir, 'run'), ask, usage: () => ({ calls: 0 }) },
    );
    const acts = JSON.parse(await readFile(join(dir, 'run', 'trace.json'), 'utf8')).filter(
      (t: any) => t.op === 'act',
    );
    assert.match(acts[0].error, /touch device/);
    assert.match(acts[1].error, /phone and tablet/);
  } finally {
    srv.close();
  }
});
