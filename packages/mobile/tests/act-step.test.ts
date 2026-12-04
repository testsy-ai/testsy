// A test file's step on a device: the lean answer maps onto a decision, and a finish that quotes the goal on the screen
// (newly there) is proof without the verifier.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  actDecisionJsonSchema,
  actDecisionSchema,
  fromActDecision,
  shownProof,
} from '../src/brain/act-step.js';
import type { Observation, UiNode } from '../src/surface.js';

const obs = (...names: string[]): Observation => ({
  screenKey: 's',
  app: { id: 'a', foreground: true },
  viewport: { w: 1, h: 1, scale: 1 },
  keyboardVisible: false,
  capturedAt: '',
  tree: {
    ref: 'root',
    role: 'other',
    state: { enabled: true },
    bounds: { x: 0, y: 0, w: 1, h: 1 },
    children: names.map((name, i): UiNode => ({
      ref: `r${i}`,
      role: 'text',
      name,
      state: { enabled: true },
      bounds: { x: 0, y: 0, w: 1, h: 1 },
    })),
  },
});

test('shownProof: the quotes on the screen now, the last one new since the step started', () => {
  assert.match(
    shownProof(
      ['Logged in successfully'],
      obs('Login Form', 'Logged in successfully'),
      obs('Login Form', 'Log in'),
    )!,
    /shown on the screen/,
  );
  assert.equal(
    shownProof(['Log in'], obs('Log in'), obs('Log in')),
    null,
    'already there before the step',
  );
  assert.equal(shownProof(['Order placed'], obs('Cart'), obs('Menu')), null, 'not on the screen');
  assert.equal(shownProof(['ok'], obs('ok'), obs('x')), null, 'too short to prove anything');
  assert.match(
    shownProof(['Logged in  “successfully”'], obs('Logged in "successfully"'), null)!,
    /shown/,
  );
});

test('the lean answer becomes a decision the engine runs', () => {
  const nulls = Object.fromEntries(
    [
      'ref',
      'text',
      'credential',
      'field',
      'box',
      'cell',
      'submit',
      'direction',
      'url',
      'ms',
      'to',
      'toRef',
      'toCell',
      'path',
      'distance',
      'hold',
      'zoom',
      'degrees',
      'edge',
      'op',
    ].map((k) => [k, null]),
  );
  const d = actDecisionSchema.parse({
    note: 'Login form; tap Log in',
    next: { type: 'act', action: { ...nulls, kind: 'tap', ref: 'r6' } },
  });
  const full = fromActDecision(d);
  assert.equal(full.next.type, 'act');
  if (full.next.type === 'act') assert.deepEqual(full.next.requirements, ['goal']);
  assert.deepEqual(
    fromActDecision({ note: 'done', next: { type: 'finish', shown: ['Done'] } }).next,
    { type: 'finish' },
  );
});

test('act step: short-form actions carry only their own fields and become the full action', () => {
  const d = actDecisionSchema.parse({
    note: 'Login; type email',
    next: { type: 'act', action: { kind: 'type', ref: 'r3', text: 'a@b.c', submit: null } },
  });
  const a = fromActDecision(d).next;
  assert.ok(
    a.type === 'act' &&
      a.action.kind === 'type' &&
      a.action.ref === 'r3' &&
      a.action.text === 'a@b.c' &&
      a.action.box === null &&
      a.action.op === null,
  );
  const t = fromActDecision(
    actDecisionSchema.parse({
      note: 'tap',
      next: { type: 'act', action: { kind: 'tap', ref: 'r6' } },
    }),
  ).next;
  assert.ok(
    t.type === 'act' && t.action.kind === 'tap' && t.action.ref === 'r6' && t.action.text === null,
  );
  assert.throws(
    () =>
      actDecisionSchema.parse({
        note: 'x',
        next: { type: 'act', action: { kind: 'tap', ref: 'r6', op: 'rotate' } },
      }),
    'a short form with a foreign field is not one',
  );
  const schema = JSON.stringify(actDecisionJsonSchema());
  assert.ok(schema.includes('typeCredential') && schema.length < 20_000);
});
