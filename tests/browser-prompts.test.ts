import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runV12 } from '../src/run.js';
import {
  v12DecisionSchema,
  v12Conventions,
  v12ControlPrompt,
  V12_VALUE_CONVENTIONS,
  PLAN_PROMPT,
  CONTROL_PROMPT,
} from '../src/protocol/decision.js';
import type { Ask } from '../src/model/ask.js';

/** answers the browser's own prompts as part of the act that raises them (a prompt's text, confirm, permission
 * requests), counts a click inside an open shadow root once, and carries on when a tab closes itself. */
const LAB = `<!doctype html><html><head><title>Lab</title></head><body>
<button id="ask">Ask city</button> <button id="conf">Confirm</button> <button id="loc">Locate</button> <button id="noti">Notify</button>
<lab-counter></lab-counter> <a href="/tab" target="_blank">Open in new tab</a>
<p id="r1">Prompt: none</p><p id="r2">Confirm: none</p><p id="r3">Location: not asked</p><p id="r4">Notifications: not asked</p>
<script>
var $=function(id){return document.getElementById(id);};
$('ask').onclick=function(){var a=prompt('Your city?');$('r1').textContent='Prompt: '+(a===null?'cancel':a);};
$('conf').onclick=function(){$('r2').textContent='Confirm: '+(confirm('Continue?')?'ok':'cancel');};
$('loc').onclick=function(){navigator.geolocation.getCurrentPosition(function(){$('r3').textContent='Location: granted';},function(e){$('r3').textContent='Location: '+(e.code===1?'denied':'unavailable');},{timeout:5000});};
$('noti').onclick=function(){Notification.requestPermission().then(function(r){$('r4').textContent='Notifications: '+r;});};
customElements.define('lab-counter',class extends HTMLElement{connectedCallback(){var r=this.attachShadow({mode:'open'}),n=0;r.innerHTML='<button>Add one</button> <span>Count: 0</span>';r.querySelector('button').onclick=function(){n++;r.querySelector('span').textContent='Count: '+n;};}});
</script></body></html>`;
const TAB = `<!doctype html><html><head><title>Tab</title></head><body><p>You are in the new tab</p><button onclick="window.close()">Close tab</button></body></html>`;
const scenario =
  'Open the lab, answer the city prompt with Sydney, cancel the confirm, allow location, block notifications, tap Add one once, then open the new tab and close it.';
const ids = ['prompt', 'confirm', 'location', 'notify', 'add', 'tab'];
const quotes = [
  'answer the city prompt with Sydney',
  'cancel the confirm',
  'allow location',
  'block notifications',
  'tap Add one once',
  'open the new tab and close it',
];
const plan = {
  obligations: ids.map((id, i) => ({
    id,
    kind: 'action',
    requirement: quotes[i],
    sourceQuote: quotes[i],
    phase: 'checkpoint',
    dependsOn: [],
  })),
};

function scripted(log: string[]): Ask {
  let n = 0;
  return async (_prompt, input, purpose) => {
    log.push(purpose);
    if (purpose === 'plan') return plan;
    if (purpose === 'plan-coverage') return { gaps: [] };
    if (purpose === 'final-consistency') return { issues: [], uncoveredRequirements: [] };
    if (purpose === 'verify-evidence')
      return { screenshotIds: [input.catalog.at(-1).id], reason: 'scripted' };
    if (purpose === 'verify') {
      const shot = input.currentScreenshot ?? input.sourceScreenshots[0]?.id;
      return {
        checks: input.assigned.map((o: any) => ({
          id: o.id,
          status: 'verified',
          reason: 'scripted',
          sources: [shot].filter(Boolean),
        })),
      };
    }
    if (purpose === 'ui-inspection') return { issues: [] };
    if (purpose !== 'decide') throw Error('unexpected purpose ' + purpose);
    if (input.feedback?.captureRejected)
      log.push('capture rejected: ' + String(input.feedback.captureRejected).slice(0, 300));
    const obs = input.observation,
      ref = (t: string) => {
        const e = obs.elements.find((e: any) => e.text === t && e.interactive);
        if (!e) throw Error('not observed: ' + t);
        return e.ref;
      };
    const state = {
      page: obs.title,
      subject: 'lab',
      phase: 'step ' + n,
      previousActionEffect: 'confirmed',
      effectEvidence: 'scripted',
    };
    const goal = (id: string) => ({
      requirementIds: [id],
      goal: 'scripted',
      progress: 'advanced',
      evidence: 'scripted',
    });
    const act = (text: string, id: string, extra: any = {}) => ({
      state,
      goal: goal(id),
      next: {
        type: 'act',
        browser: { type: 'click', ref: ref(text) },
        requirements: [id],
        fact: {
          description: 'Click ' + text,
          target: text,
          value: null,
          expectedEffect: 'scripted',
        },
        ...extra,
      },
    });
    if (obs.title === 'Tab') return act('Close tab', 'tab');
    switch (n++) {
      case 0:
        return act('Ask city', 'prompt', { dialog: { accept: true, text: 'Sydney' } });
      case 1:
        return act('Confirm', 'confirm');
      case 2:
        return act('Locate', 'location', { permissions: [{ name: 'geolocation', allow: true }] });
      case 3:
        return act('Notify', 'notify', { permissions: [{ name: 'notifications', allow: false }] });
      case 4:
        return act('Add one', 'add');
      case 5:
        return act('Open in new tab', 'tab');
      case 6: {
        const refs = ['Prompt:', 'Confirm:', 'Location:', 'Notifications:', 'Count:'].map((p) => {
          const e = obs.elements.find((e: any) => String(e.text).startsWith(p));
          if (!e) throw Error('readout not observed: ' + p);
          return e.ref;
        });
        return {
          state,
          goal: goal('add'),
          next: {
            type: 'capture',
            caption: 'Readouts',
            captures: [
              {
                refs,
                name: 'readouts',
                requirements: ids,
                subject: 'lab readouts',
                property: 'text',
                context: '',
              },
            ],
          },
        };
      }
      default:
        return { state, goal: goal('tab'), next: { type: 'finish' } };
    }
  };
}

test('browser prompts: a prompt answered with text, a confirm cancelled, location allowed, notifications blocked; one click in a shadow root counts once; a tab that closes itself hands the run back', async () => {
  const server = createServer((req, res) => {
    res.setHeader('content-type', 'text/html');
    res.end(req.url === '/tab' ? TAB : LAB);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const url = 'http://127.0.0.1:' + (server.address() as any).port + '/',
    out = join(await mkdtemp(join(tmpdir(), 'v12-prompts-')), 'run'),
    log: string[] = [];
  try {
    const { result } = await runV12(
      {
        url,
        scenario,
        browser: { headless: true, deviceScaleFactor: 1 },
        recordVideo: false,
        timeoutMs: 120000,
      },
      { out, ask: scripted(log), usage: () => ({ calls: log.length, costUsd: 0 }) },
    );
    assert.equal(
      result.status,
      'passed',
      JSON.stringify({ category: result.category, error: result.error }, null, 1),
    );
    const captures = JSON.parse(await readFile(join(out, 'captures.json'), 'utf8')),
      trace = JSON.parse(await readFile(join(out, 'trace.json'), 'utf8')),
      acts = trace.filter((t: any) => t.op === 'act');
    const readouts = captures.find((c: any) => c.name === 'readouts');
    assert.ok(
      readouts,
      'readouts captured: ' +
        JSON.stringify({
          captures: captures.map((c: any) => c.name),
          acts: acts.map((t: any) => [
            t.intent?.target,
            t.status,
            t.error,
            t.receipt?.tabClosed,
            t.receipt?.retry?.trigger,
          ]),
          log,
        }),
    );
    const value = readouts.value;
    assert.match(value, /Prompt: Sydney/);
    assert.match(value, /Confirm: cancel/);
    assert.match(value, /Location: granted/);
    assert.match(value, /Notifications: (denied|default)/);
    assert.match(value, /Count: 1\b/, 'one click in the shadow root is one click: ' + value);
    const ask = acts.find((t: any) => t.intent?.target === 'Ask city');
    assert.deepEqual(
      ask.action.dialog,
      { accept: true, text: 'Sydney' },
      'the answer stays on the step for a warm replay',
    );
    assert.ok(
      ask.receipt.dialogs.some(
        (d: any) => d.type === 'prompt' && d.handled === 'accepted' && d.answer === 'Sydney',
      ),
    );
    assert.ok(
      acts
        .find((t: any) => t.intent?.target === 'Confirm')
        .receipt.dialogs.some((d: any) => d.type === 'confirm' && d.handled === 'dismissed'),
    );
    assert.equal(
      acts.find((t: any) => t.intent?.target === 'Locate').receipt.permissions,
      'geolocation allowed',
    );
    const add = acts.find((t: any) => t.intent?.target === 'Add one');
    assert.equal(
      add.receipt.retry,
      undefined,
      'no no-effect retry for a click whose change is inside the shadow root',
    );
    const close = acts.find((t: any) => t.intent?.target === 'Close tab');
    assert.equal(close.status, 'passed');
    const events = JSON.parse(await readFile(join(out, 'events.json'), 'utf8'));
    assert.ok(
      close.receipt.tabClosed || events.some((e: any) => e.kind === 'tab-closed'),
      'the closed tab is reported',
    );
    const views = JSON.parse(await readFile(join(out, 'observations.json'), 'utf8'));
    assert.equal(views.at(-1).tab, 0, 'the run continues on the opener tab');
  } finally {
    server.close();
  }
});

test('act schema: dialog and permission answers on an act, also inside a batch; unknown permissions refused', () => {
  const base = {
    state: {
      page: 'p',
      subject: 's',
      phase: 'x',
      previousActionEffect: 'confirmed',
      effectEvidence: 'e',
    },
    goal: { requirementIds: ['a'], goal: 'g', progress: 'advanced', evidence: 'e' },
  };
  const act = {
    type: 'act',
    browser: { type: 'click', ref: 'e1' },
    requirements: ['a'],
    fact: { description: 'd', target: 't', value: null, expectedEffect: 'x' },
  };
  assert.ok(
    v12DecisionSchema.safeParse({
      ...base,
      next: {
        ...act,
        dialog: { accept: true, text: 'Sydney' },
        permissions: [{ name: 'geolocation', allow: true }],
      },
    }).success,
  );
  assert.ok(
    v12DecisionSchema.safeParse({
      ...base,
      next: { type: 'batch', operations: [{ ...act, dialog: { accept: false } }] },
    }).success,
  );
  assert.ok(v12DecisionSchema.safeParse({ ...base, next: act }).success, 'both stay optional');
  assert.equal(
    v12DecisionSchema.safeParse({
      ...base,
      next: { ...act, permissions: [{ name: 'usb', allow: true }] },
    }).success,
    false,
  );
  assert.equal(
    v12DecisionSchema.safeParse({ ...base, next: { ...act, dialogs: { accept: true } } }).success,
    false,
    'still strict',
  );
});

test('conventions: a closing full stop and a shown text inside a longer message, added once to every prompt that carries the site conventions', () => {
  for (const p of [PLAN_PROMPT, CONTROL_PROMPT]) {
    const x = v12Conventions(p);
    assert.equal(x.split(V12_VALUE_CONVENTIONS).length, 2);
    assert.equal(v12Conventions(x), x, 'idempotent');
  }
  assert.equal(v12Conventions('no conventions here'), 'no conventions here');
  const desktop = v12ControlPrompt({
    touch: false,
    gestures: false,
    visionActive: false,
    services: false,
    actors: false,
    role: 'tester',
  });
  assert.ok(
    desktop.includes(V12_VALUE_CONVENTIONS) &&
      /^browser prompts:/m.test(desktop) &&
      /^tap: on a device without touch/m.test(desktop),
  );
});
