import { test } from 'node:test';
import assert from 'node:assert/strict';
import { shadeTarget, type UiNode } from '../src/surface.js';
import { toAction, modelActionSchema } from '../src/brain/schemas.js';

const node = (
  ref: string,
  name: string,
  b: [number, number, number, number],
  extra: Partial<UiNode> = {},
): UiNode => ({
  ref,
  role: 'text',
  name,
  state: { enabled: true },
  bounds: { x: b[0], y: b[1], w: b[2], h: b[3] },
  ...extra,
});

test('shadeTarget picks the notification title in the shade, never the status-bar icon', () => {
  const tree: UiNode = {
    ...node('r0', '', [0, 0, 1080, 2400]),
    role: 'other',
    children: [
      node('r1', 'Gesture Lab notification: Order shipped', [115, 0, 58, 63], { role: 'image' }),
      node('r2', 'Order 42 is on its way', [179, 192, 712, 53], { id: 'android:id/text' }),
      node('r3', 'Order shipped', [179, 136, 232, 51], { id: 'android:id/title' }),
    ],
  };
  assert.equal(shadeTarget(tree, 'order shipped')?.ref, 'r3');
  assert.equal(shadeTarget(tree, 'on its way')?.ref, 'r2');
  assert.equal(shadeTarget(tree, 'Welcome'), null);
});

const base = {
  ref: null,
  text: null,
  credential: null,
  field: null,
  cell: null,
  submit: null,
  direction: null,
  url: null,
  ms: null,
  to: null,
  toRef: null,
  toCell: null,
  box: null,
  path: null,
  distance: null,
  hold: null,
  zoom: null,
  degrees: null,
  edge: null,
  op: null,
} as const;
test('tapNotification needs the notification text; notifications does not', () => {
  const act = (a: Record<string, unknown>) =>
    toAction(
      modelActionSchema.parse({ ...base, kind: 'device', ...a }),
      'com.x',
      new Set(),
      {},
      new Map(),
      null,
    );
  assert.deepEqual(act({ op: 'tapNotification', text: 'Welcome', ms: 8000 }), {
    kind: 'device',
    op: 'tapNotification',
    value: 'Welcome',
    ms: 8000,
  });
  assert.throws(() => act({ op: 'tapNotification' }), /needs its value/);
  assert.deepEqual(act({ op: 'notifications' }), { kind: 'device', op: 'notifications' });
  const withRef = toAction(
    modelActionSchema.parse({
      ...base,
      kind: 'device',
      op: 'tapNotification',
      text: 'Welcome',
      ref: 'r15',
    }),
    'com.x',
    new Set(['r15']),
    {},
    new Map(),
    null,
  );
  assert.deepEqual(withRef, {
    kind: 'device',
    op: 'tapNotification',
    value: 'Welcome',
    ref: 'r15',
  });
});

import { describeEvent } from '../src/device/android.js';
test('describeEvent states the day relative to now, in the event time zone', () => {
  const now = Date.parse('2026-10-17T12:00:00Z'); // Sat 17 Oct, 23:00 in Sydney
  const start = Date.parse('2026-10-17T23:00:00Z'); // Sun 18 Oct, 10:00 in Sydney
  assert.equal(
    describeEvent(
      {
        title: 'Gesture Lab review',
        start,
        end: start + 3_600_000,
        tz: 'Australia/Sydney',
        calendar: 'Phone',
      },
      now,
    ),
    'Gesture Lab review — Sun, 18 Oct 2026 (tomorrow) 10:00–11:00 (Australia/Sydney), calendar Phone',
  );
});

import { calendarFact, countEvents } from '../src/device/hardware.js';
test('calendarFact marks events that were on the phone when the run began', () => {
  const ev = (start: number) => ({
    title: 'QA Lab review',
    start,
    end: start + 3_600_000,
    tz: 'UTC',
    calendar: 'Phone',
  });
  const before = countEvents([ev(1_800_000_000_000)]);
  const fact = calendarFact(
    [ev(1_800_000_000_000), ev(1_800_000_000_000), ev(1_800_086_400_000)],
    'QA Lab',
    before,
  );
  assert.equal(
    fact.match(/already on the phone before this run/g)?.length,
    1,
    'one of the two identical events was there before',
  );
  assert.match(fact, /\(3\)/);
  assert.doesNotMatch(calendarFact([ev(1_800_000_000_000)], 'QA Lab'), /already on the phone/);
});
