// Model-facing contracts (brain/schemas.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { labelOf } from '../src/brain/schemas.js';

test('labelOf: the step label carries the gesture parameters the verifier needs (direction, hold, destination, value)', () => {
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
  assert.equal(
    labelOf({ ...base, kind: 'swipe', ref: 'r42', direction: 'left' }, 'Echo row'),
    'swipe left r42: Echo row',
  );
  assert.equal(
    labelOf({ ...base, kind: 'tapCell', cell: 40, text: 'long' }, 'empty Home Screen'),
    'tapCell cell 40 (long press): empty Home Screen',
  );
  assert.equal(
    labelOf({ ...base, kind: 'tapText', text: 'long: Gesture Lab order' }, 'the widget'),
    'tapText "Gesture Lab order" (long press): the widget',
  );
  assert.equal(
    labelOf(
      { ...base, kind: 'drag', ref: 'r39', toRef: 'r41', text: 'bottom-right', hold: true },
      'Alpha row',
    ),
    'drag r39 → r41 (bottom-right) (hold): Alpha row',
  );
  assert.equal(
    labelOf({ ...base, kind: 'drag', cell: 12, direction: 'right', distance: 40 }, 'the square'),
    'drag cell 12 right 40%: the square',
  );
  assert.equal(
    labelOf({ ...base, kind: 'slide', ref: 'r3', to: 0.7 }, 'Level slider'),
    'slide r3 to 0.7: Level slider',
  );
  assert.equal(
    labelOf({ ...base, kind: 'pinch', ref: 'r9', zoom: 2, degrees: 90 }, 'the photo'),
    'pinch r9 zoom 2 90°: the photo',
  );
  assert.equal(
    labelOf(
      {
        ...base,
        kind: 'device',
        op: 'tapNotification',
        text: 'Order shipped',
        ref: 'r16',
        ms: 20000,
      },
      'Submit order',
    ),
    'tap r16 then open the notification "Order shipped": Submit order',
  );
  assert.equal(
    labelOf(
      { ...base, kind: 'device', op: 'tapNotification', text: 'Order shipped', ms: 20000 },
      'the banner',
    ),
    'device tapNotification "Order shipped" 20000 ms: the banner',
  );
  assert.equal(
    labelOf({ ...base, kind: 'device', op: 'recipe', text: 'darkTheme.ui to=on' }, 'Dark theme'),
    'device recipe "darkTheme.ui to=on": Dark theme',
  );
  assert.equal(
    labelOf(
      { ...base, kind: 'typeCredential', ref: 'r7', credential: 'Demo shopper', field: 'password' },
      'Password field',
    ),
    'typeCredential r7 Demo shopper.password: Password field',
  );
  assert.equal(labelOf({ ...base, kind: 'tap', ref: 'r5' }, 'Save'), 'tap r5: Save');
});
