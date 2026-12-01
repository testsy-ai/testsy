import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runV12 } from '../src/run.js';
import { compileWarmLockV12 as compileWarmLock } from '../src/warm/lock.js'; // what the V12 CLI compiles with
import { browserActionSchema } from '../src/protocol/controller.js';
import type { Ask } from '../src/model/ask.js';

/** Ref-anchored gestures in DOM mode (vision=auto, never activated): drag_ref to an element, to a slider fraction
 * (read back and corrected while held) and to an off-screen list position (auto-scroll at the edge); the human drag
 * tempo (hold before moving) that press-delay sortables need; click count/button/modifiers, printable keys,
 * press_hold and wheel_ref; slider values in the observation; warm replay of a drag_ref. */
const LIST = `<ul id="l" style="padding:0;width:300px">${['Alpha', 'Bravo', 'Charlie', 'Delta'].map((n) => `<li style="list-style:none;height:44px;line-height:44px;margin:0 0 6px;border:1px solid #889;padding:0 12px;touch-action:none">${n}</li>`).join('')}</ul>`;
// A sortable that starts only after the pointer is held still for 250 ms (SortableJS delay / dnd-kit delay sensor).
const holdList = `<!doctype html><title>Hold to reorder</title><body style="margin:20px;font:16px sans-serif">${LIST}<p id="out">ready</p>
<script>const l=document.getElementById('l'),out=document.getElementById('out');let src=null,ready=false,sx=0,sy=0,tm=0;
l.addEventListener('pointerdown',e=>{src=e.target.closest('li');sx=e.clientX;sy=e.clientY;ready=false;tm=setTimeout(()=>{ready=true;},250);});
addEventListener('pointermove',e=>{if(src&&!ready&&Math.hypot(e.clientX-sx,e.clientY-sy)>5){clearTimeout(tm);src=null;out.textContent='cancelled: moved before the hold';}});
addEventListener('pointerup',e=>{if(!src)return;const s=src;src=null;if(!ready)return;const over=document.elementFromPoint(e.clientX,e.clientY);const li=over&&over.closest('li');
 if(li&&li!==s){li.after(s);out.textContent='order='+[...l.children].map(x=>x.textContent).join(',');}});</script>`;
// A slider whose value maps an inset track (like Radix): the naive fraction lands one step off; the read-back corrects it.
const sliderPage = `<!doctype html><title>Slider</title><body style="margin:40px;font:16px sans-serif"><label id="lab">Volume</label>
<div id="tr" style="position:relative;width:400px;height:8px;background:#ccc;margin:20px 0;touch-action:none"><div id="k" role="slider" aria-labelledby="lab" tabindex="0" aria-valuemin="0" aria-valuemax="100" aria-valuenow="20" style="position:absolute;width:20px;height:20px;border-radius:10px;background:#06c;top:-6px"></div></div><p id="out">value=20</p>
<script>const tr=document.getElementById('tr'),k=document.getElementById('k');function set(v){k.setAttribute('aria-valuenow',v);k.style.left=(10+3.8*v-10)+'px';document.getElementById('out').textContent='value='+v;}set(20);
k.addEventListener('pointerdown',e=>k.setPointerCapture(e.pointerId));k.addEventListener('pointermove',e=>{if(!k.hasPointerCapture(e.pointerId))return;const r=tr.getBoundingClientRect();set(Math.max(0,Math.min(100,Math.round((e.clientX-r.left-10)/(r.width-20)*100))));});</script>`;
// A list that auto-scrolls only while the dragged pointer rests near its bottom edge.
const scrollList = `<!doctype html><title>Long list</title><body style="margin:20px;font:16px sans-serif"><ul id="l" style="padding:0;margin:0;width:300px;height:300px;overflow:auto;border:1px solid #889">${Array.from({ length: 30 }, (_, i) => `<li style="list-style:none;height:40px;line-height:40px;padding:0 10px;border-bottom:1px solid #ddd">Item ${i + 1}</li>`).join('')}</ul><p id="out">ready</p>
<script>const l=document.getElementById('l'),out=document.getElementById('out');let src=null,y=0,timer=0;
l.addEventListener('mousedown',e=>{src=e.target.closest('li');e.preventDefault();timer=setInterval(()=>{const r=l.getBoundingClientRect();if(src&&y>r.bottom-30)l.scrollTop+=15;},30);});
addEventListener('mousemove',e=>{y=e.clientY;});addEventListener('mouseup',e=>{clearInterval(timer);if(!src)return;const s=src;src=null;const li=document.elementFromPoint(e.clientX,e.clientY)?.closest('li');out.textContent=li?'dropped '+s.textContent+' on '+li.textContent:'dropped nowhere';});</script>`;
// Click variants, a printable shortcut key, hold-to-confirm and a sideways wheel, all on refs.
const miscPage = `<!doctype html><title>Gestures</title><body style="margin:20px;font:16px sans-serif">
<div id="cell" tabindex="0" style="width:200px;padding:8px;border:1px solid #889">Double-click to rename</div>
<div id="file" tabindex="0" style="width:200px;padding:8px;border:1px solid #889;margin-top:8px">Right-click this file</div>
<button id="row" style="margin-top:8px">Row 4</button> <button id="hold" style="margin-top:8px">Hold to delete</button>
<div id="h" tabindex="0" aria-label="Wide table" style="width:300px;overflow-x:auto;border:1px solid #889;margin-top:8px"><div style="width:2000px;height:60px">Wide content</div></div>
<div id="sep" role="separator" tabindex="0" aria-label="Resize panels" aria-valuenow="40" aria-valuemin="10" aria-valuemax="90" style="width:8px;height:40px;background:#556;margin-top:8px"></div>
<p id="fox" style="width:600px">The quick brown fox jumps over the lazy dog.</p>
<p id="out">log:</p>
<script>const log=[];const R=t=>{log.push(t);document.getElementById('out').textContent='log: '+log.join(' | ');};
cell.ondblclick=()=>R('dblclick');file.oncontextmenu=e=>{e.preventDefault();R('contextmenu');};row.onclick=e=>R('click shift='+e.shiftKey);
let t=0;hold.onpointerdown=()=>{t=setTimeout(()=>R('held'),700);};hold.onpointerup=()=>{clearTimeout(t);};
h.onscroll=()=>{if(!h.dataset.done){h.dataset.done=1;setTimeout(()=>R('scrolled sideways '+h.scrollLeft),100);}};
document.addEventListener('keydown',e=>{if(e.key==='/')R('slash');});</script>`;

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
const act = (browser: any, id = 'x') => ({
  state,
  goal: goal(id),
  next: {
    type: 'act',
    browser,
    requirements: [id],
    fact: { description: 'gesture', target: 't', value: null, expectedEffect: 'e' },
  },
});
const finish = { state, goal: goal('x'), next: { type: 'finish' } };
const plan = (q: string) => ({
  obligations: [
    { id: 'x', kind: 'action', requirement: q, sourceQuote: q, phase: 'checkpoint', dependsOn: [] },
  ],
});
const base = {
  browser: { headless: true, deviceScaleFactor: 1 },
  recordVideo: false,
  timeoutMs: 120000,
  vision: 'auto' as const,
  uiInspection: 'off' as const,
};
function harness(
  pl: any,
  decide: (i: any, n: number) => any,
  seen: { vision: boolean[] } = { vision: [] },
): Ask {
  let n = 0;
  return async (_p, i, purpose) => {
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
    if (purpose === 'warm-compile')
      return {
        steps: i.steps.map((s: any) => ({
          id: s.id,
          selection: 'identity',
          optional: false,
          reason: 't',
        })),
      };
    if (i?.observation) seen.vision.push(!!i.visionActive);
    return decide(i, n++);
  };
}
const serve = async (pages: Record<string, () => string>) => {
  const srv = createServer((q, res) => {
    res.setHeader('content-type', 'text/html');
    res.end((pages[q.url!] ?? pages['/'])());
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  return { srv, url: `http://127.0.0.1:${(srv.address() as any).port}/` };
};
const ref = (i: any, pred: (e: any) => boolean, what = 'element') => {
  const e = i.observation.elements.find(pred);
  assert.ok(e, what + ' observed');
  return e.ref;
};
const text = (i: any, re: RegExp) =>
  i.observation.elements.find((e: any) => re.test(e.text ?? ''))?.text ?? '';

test('schema: ref gestures, click variants and printable keys validate; pixel fields are not accepted on drag_ref', () => {
  for (const a of [
    { type: 'drag_ref', ref: 'e1', to: { ref: 'e2' } },
    { type: 'drag_ref', ref: 'e1', to: { ref: 'e2', side: 'after' } },
    {
      type: 'drag_ref',
      ref: 'e1',
      grip: null,
      holdMs: null,
      modifiers: null,
      to: { ref: 'e2', side: null },
    },
    { type: 'click', ref: 'e1', count: 2, button: null, modifiers: null },
    { type: 'wheel_ref', ref: 'e1', dx: null, dy: -300, modifiers: null },
    { type: 'drag_ref', ref: 'e1', to: { dx: 120, dy: 0 }, holdMs: 600 },
    { type: 'drag_ref', ref: 'e1', to: { fraction: 0.7 } },
    { type: 'drag_ref', ref: 'e1', to: { fraction: 1, track: 'e4', axis: 'y' } },
    { type: 'drag_ref', ref: 'e1', grip: 'bottom-right', to: { dx: 150, dy: 80 } },
    { type: 'click', ref: 'e1', count: 2 },
    { type: 'click', ref: 'e1', button: 'right' },
    { type: 'click', ref: 'e1', modifiers: ['Shift'] },
    { type: 'press', ref: null, key: '/' },
    { type: 'press', ref: null, key: '?' },
    { type: 'press_hold', ref: 'e1', ms: 800 },
    { type: 'select_text', ref: 'e1' },
    { type: 'select_text', ref: 'e1', text: 'brown fox' },
    { type: 'wheel_ref', ref: 'e1', dx: 300 },
    { type: 'pinch_ref', ref: 'e1', scale: 2 },
  ])
    assert.ok(browserActionSchema.safeParse(a).success, JSON.stringify(a));
  for (const a of [
    { type: 'drag_ref', ref: 'e1', to: { x: 10, y: 10 } },
    { type: 'drag_ref', ref: 'e1', to: { fraction: 1.5 } },
    { type: 'press', ref: null, key: 'ab' },
    { type: 'click', ref: 'e1', count: 4 },
    { type: 'press_hold', ref: 'e1', ms: 50 },
    { type: 'drag_ref', ref: 'e1', grip: 'middle', to: { dx: 1, dy: 1 } },
    { type: 'drag_ref', ref: 'e1', to: { ref: 'e2', side: 'below' } },
  ])
    assert.equal(browserActionSchema.safeParse(a).success, false, JSON.stringify(a));
});

test('drag_ref in DOM mode: a hold-to-start sortable reorders, the drop target signature is saved, and a warm run replays it without decisions', async () => {
  const { srv, url } = await serve({ '/': () => holdList });
  const dir = await mkdtemp(join(tmpdir(), 'v12-dragref-'));
  const seen = { vision: [] as boolean[] };
  let order = '';
  const pl = plan('Move Alpha below Charlie');
  const cold = harness(
    pl,
    (i, n) => {
      if (n === 0)
        return act({
          type: 'drag_ref',
          ref: ref(i, (e) => e.text === 'Alpha'),
          to: { ref: ref(i, (e) => e.text === 'Charlie') },
        });
      order = text(i, /^order=|^cancelled/);
      return finish;
    },
    seen,
  );
  try {
    const c = await runV12(
      { url, scenario: 'Open the list and move Alpha below Charlie.', ...base },
      { out: join(dir, 'cold'), ask: cold, usage: () => ({ calls: 0 }) },
    );
    assert.equal(c.result.status, 'passed', c.result.error ?? '');
    assert.equal(order, 'order=Bravo,Charlie,Alpha,Delta');
    assert.ok(
      seen.vision.every((v) => !v),
      'vision never activated',
    );
    const a1 = JSON.parse(await readFile(join(dir, 'cold', 'trace.json'), 'utf8')).find(
      (t: any) => t.id === 'a1',
    );
    assert.equal(a1.action.type, 'drag_ref');
    assert.equal(a1.action.to.refSig.text, 'Charlie');
    assert.equal(a1.input.mode, 'element');
    assert.equal(a1.actual.modality, 'mouse');
    const lock = await compileWarmLock(join(dir, 'cold'), cold);
    assert.equal(lock.steps[0].kind, 'act');
    let decides = 0;
    const warm = harness(pl, (i) => {
      decides++;
      order = text(i, /^order=/);
      return finish;
    });
    const w = await runV12(
      { url, scenario: 'Open the list and move Alpha below Charlie.', ...base },
      {
        out: join(dir, 'warm'),
        ask: warm,
        usage: () => ({ calls: 0 }),
        warm: lock,
        policy: 'adaptive',
      },
    );
    assert.equal(w.result.status, 'passed', w.result.error ?? '');
    const wt = JSON.parse(await readFile(join(dir, 'warm', 'trace.json'), 'utf8')).find(
      (t: any) => t.action?.type === 'drag_ref',
    );
    assert.ok(wt && wt.status === 'passed', 'drag replayed');
    assert.equal(wt.warm.step, 'a1');
  } finally {
    srv.close();
  }
});

test('drag_ref to a slider fraction reads the value back while held and lands on it exactly; the observation shows the slider value', async () => {
  const { srv, url } = await serve({ '/': () => sliderPage });
  const dir = await mkdtemp(join(tmpdir(), 'v12-slider-'));
  let before = '',
    after = '';
  const ask = harness(plan('Set the volume to 70'), (i, n) => {
    if (n === 0) {
      before = i.observation.elements.find((e: any) => e.role === 'slider')?.value ?? '';
      return act({
        type: 'drag_ref',
        ref: ref(i, (e) => e.role === 'slider'),
        to: { fraction: 0.7 },
      });
    }
    after = text(i, /^value=/);
    return finish;
  });
  try {
    const r = await runV12(
      { url, scenario: 'Open the page and set the volume to 70.', ...base },
      { out: join(dir, 'run'), ask, usage: () => ({ calls: 0 }) },
    );
    assert.equal(r.result.status, 'passed', r.result.error ?? '');
    assert.equal(before, '20 (range 0–100)');
    assert.equal(after, 'value=70');
    const a1 = JSON.parse(await readFile(join(dir, 'run', 'trace.json'), 'utf8')).find(
      (t: any) => t.id === 'a1',
    );
    assert.equal(a1.input.mode, 'slider');
    assert.ok(a1.input.corrections >= 1, 'corrected after reading back');
  } finally {
    srv.close();
  }
});

test('drag_ref to an item scrolled out of view rests at the list edge until it scrolls in, then drops on it', async () => {
  const { srv, url } = await serve({ '/': () => scrollList });
  const dir = await mkdtemp(join(tmpdir(), 'v12-autoscroll-'));
  let res = '';
  const ask = harness(plan('Drop Item 1 on Item 25'), (i, n) => {
    if (n === 0)
      return act({
        type: 'drag_ref',
        ref: ref(i, (e) => e.text === 'Item 1'),
        to: { ref: ref(i, (e) => e.text === 'Item 25') },
      });
    res = text(i, /^dropped/);
    return finish;
  });
  try {
    const r = await runV12(
      { url, scenario: 'Open the list and drop Item 1 on Item 25.', ...base },
      { out: join(dir, 'run'), ask, usage: () => ({ calls: 0 }) },
    );
    assert.equal(r.result.status, 'passed', r.result.error ?? '');
    assert.equal(res, 'dropped Item 1 on Item 25');
    const a1 = JSON.parse(await readFile(join(dir, 'run', 'trace.json'), 'utf8')).find(
      (t: any) => t.id === 'a1',
    );
    assert.ok(a1.input.autoScrollMs > 0, 'waited at the edge');
  } finally {
    srv.close();
  }
});

test('ref gestures without vision: double-click, right-click, Shift-click, "/" key, press_hold, a sideways wheel and a text selection; separators show their value', async () => {
  const { srv, url } = await serve({ '/': () => miscPage });
  const dir = await mkdtemp(join(tmpdir(), 'v12-misc-'));
  let log = '',
    sep = '';
  const seen = { vision: [] as boolean[] };
  const steps = [
    (i: any) => ({ type: 'click', ref: ref(i, (e) => /Double-click/.test(e.text)), count: 2 }),
    (i: any) => ({
      type: 'click',
      ref: ref(i, (e) => /Right-click/.test(e.text)),
      button: 'right',
    }),
    (i: any) => ({ type: 'click', ref: ref(i, (e) => e.text === 'Row 4'), modifiers: ['Shift'] }),
    () => ({ type: 'press', ref: null, key: '/' }),
    (i: any) => ({ type: 'press_hold', ref: ref(i, (e) => e.text === 'Hold to delete'), ms: 900 }),
    (i: any) => ({
      type: 'wheel_ref',
      ref: ref(i, (e) => e.name === 'Wide table' || /Wide content/.test(e.text)),
      dx: 400,
    }),
    (i: any) => ({
      type: 'select_text',
      ref: ref(i, (e) => /quick brown fox/.test(e.text)),
      text: 'brown fox jumps',
    }),
  ];
  const ask = harness(
    plan('Try every gesture'),
    (i, n) => {
      if (n === 0)
        sep = i.observation.elements.find((e: any) => e.role === 'separator')?.value ?? '';
      if (n < steps.length) return act(steps[n](i));
      log = text(i, /^log:/);
      return finish;
    },
    seen,
  );
  try {
    const r = await runV12(
      { url, scenario: 'Open the page and try every gesture.', ...base },
      { out: join(dir, 'run'), ask, usage: () => ({ calls: 0 }) },
    );
    assert.equal(r.result.status, 'passed', r.result.error ?? '');
    assert.ok(
      seen.vision.every((v) => !v),
      'vision never activated',
    );
    assert.equal(sep, '40 (range 10–90)');
    for (const want of [
      'dblclick',
      'contextmenu',
      'click shift=true',
      'slash',
      'held',
      'scrolled sideways',
    ])
      assert.ok(log.includes(want), want + ' in ' + log);
    const trace = JSON.parse(await readFile(join(dir, 'run', 'trace.json'), 'utf8'));
    assert.ok(
      trace.filter((t: any) => t.op === 'act').every((t: any) => t.status === 'passed'),
      'all dispatched',
    );
    assert.equal(
      trace.find((t: any) => t.action?.type === 'select_text').input.selected,
      'brown fox jumps',
    );
  } finally {
    srv.close();
  }
});

test('drag_ref on a touch device: hold-to-start reorder with a finger', async () => {
  const { srv, url } = await serve({ '/': () => holdList });
  const dir = await mkdtemp(join(tmpdir(), 'v12-touchdrag-'));
  let order = '';
  const ask = harness(plan('Move Alpha below Charlie'), (i, n) => {
    if (n === 0)
      return act({
        type: 'drag_ref',
        ref: ref(i, (e) => e.text === 'Alpha'),
        to: { ref: ref(i, (e) => e.text === 'Charlie'), side: 'after' },
      });
    order = text(i, /^order=|^cancelled/);
    return finish;
  });
  try {
    const r = await runV12(
      { url, scenario: 'Open the list and move Alpha below Charlie.', ...base, device: 'mobile' },
      { out: join(dir, 'run'), ask, usage: () => ({ calls: 0 }) },
    );
    assert.equal(r.result.status, 'passed', r.result.error ?? '');
    assert.equal(order, 'order=Bravo,Charlie,Alpha,Delta');
    const a1 = JSON.parse(await readFile(join(dir, 'run', 'trace.json'), 'utf8')).find(
      (t: any) => t.id === 'a1',
    );
    assert.match(a1.actual.modality, /touch/);
  } finally {
    srv.close();
  }
});
