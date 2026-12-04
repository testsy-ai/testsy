import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findText, type OcrLine } from '../src/device/ocr.js';
import { androidOutside, type UiNode } from '../src/surface.js';
import { toAction, modelActionSchema } from '../src/brain/schemas.js';

const line = (text: string, x: number, y: number, w: number, h = 0.02): OcrLine => {
  const words = text.split(' ');
  let cx = x;
  const ww = w / words.length;
  return {
    text,
    x,
    y,
    w,
    h,
    conf: 1,
    words: words.map((t) => {
      const b = { text: t, x: cx, y, w: ww * 0.9, h };
      cx += ww;
      return b;
    }),
  };
};

test('findText: whole line, then words inside a line, then a containing line; ambiguity is an error', () => {
  const lines = [
    line('Allow Full Access', 0.33, 0.73, 0.33),
    line("Don't Allow", 0.39, 0.79, 0.22),
    line('Allow Gesture Lab to access', 0.2, 0.31, 0.6),
    line('Gesture Lab adds an event', 0.2, 0.37, 0.6),
  ];
  const a = findText(lines, 'allow full access');
  assert.ok('box' in a && Math.abs(a.box.y - 0.73) < 1e-9);
  const d = findText(lines, 'Don’t Allow');
  assert.ok('box' in d && d.matched === "Don't Allow");
  const e = findText(lines, 'event');
  assert.ok('box' in e && e.matched === 'event');
  assert.ok('error' in findText(lines, 'Gesture Lab'));
  assert.ok('error' in findText(lines, 'Cancel'));
});

const n = (id: string, h: number): UiNode => ({
  ref: id,
  role: 'other',
  id,
  state: { enabled: true },
  bounds: { x: 0, y: 0, w: 1080, h },
});
test('androidOutside: another activity, the permission controller, the pulled-down shade; a status bar is not outside', () => {
  const app: UiNode = {
    ...n('root', 2400),
    children: [n('com.android.systemui:id/status_bar', 63)],
  };
  assert.equal(androidOutside(app, true, 'com.x/.Main'), undefined);
  assert.equal(
    androidOutside(app, false, 'com.google.android.permissioncontroller/.GrantPermissionsActivity'),
    'a system permission prompt',
  );
  assert.match(androidOutside(app, false, 'com.android.settings/.Settings')!, /another screen/);
  assert.match(
    androidOutside(
      { ...app, children: [n('com.android.systemui:id/notification_stack_scroller', 1800)] },
      true,
      'com.x/.Main',
    )!,
    /shade/,
  );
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
test('tapText takes the words; "long:" makes it a long press', () => {
  const act = (a: Record<string, unknown>) =>
    toAction(
      modelActionSchema.parse({ ...base, kind: 'tapText', ...a }),
      'com.x',
      new Set(),
      {},
      new Map(),
      null,
    );
  assert.deepEqual(act({ text: 'Allow Full Access' }), {
    kind: 'tapText',
    text: 'Allow Full Access',
  });
  assert.deepEqual(act({ text: 'long: Gesture Lab' }), {
    kind: 'tapText',
    text: 'Gesture Lab',
    long: true,
  });
  assert.throws(() => act({ text: null }), /needs text/);
});
