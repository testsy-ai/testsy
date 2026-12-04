import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  Action,
  edgeSwipePoints,
  fingerPoints,
  pinchPaths,
  pointOf,
  sliderFraction,
  slidePoint,
  tapVariant,
  turnBases,
  twoFingerPaths,
} from '../src/surface.js';
import { tapChain, toAction, modelActionSchema } from '../src/brain/schemas.js';
import { modelActionOf } from '../src/brain/warm.js';
import { parseLatLon } from '../src/device/hardware.js';
import {
  frameArgs,
  doubleTapFrames,
  dragFrames,
  framesFromPaths,
  tapFrames,
} from '../src/device/touch-android.js';
import { w3cActions } from '../src/device/wda.js';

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
const grid = { region: { x: 0, y: 0, w: 100, h: 100 }, cols: 6, rows: 12 };
const act = (
  a: Record<string, unknown> & { kind: string },
  refs = ['r1', 'r2'],
  g: typeof grid | null = null,
) => toAction(modelActionSchema.parse({ ...base, ...a }), 'com.x', new Set(refs), {}, new Map(), g);

test('slide: target on the track centre line, inset by the thumb; vertical sliders run bottom → top', () => {
  // The Scrumdinger "Length" slider: @32,235 255x31 (points).
  assert.deepEqual(slidePoint({ x: 32, y: 235, w: 255, h: 31 }, 0), { x: 47.5, y: 250.5 });
  assert.deepEqual(slidePoint({ x: 32, y: 235, w: 255, h: 31 }, 1), {
    x: 32 + 255 - 15.5,
    y: 250.5,
  });
  assert.deepEqual(slidePoint({ x: 10, y: 100, w: 30, h: 300 }, 1), { x: 25, y: 115 });
  assert.deepEqual(slidePoint({ x: 0, y: 0, w: 100, h: 10 }, 2), { x: 95, y: 5 });
});

test('slide: current position from the accessibility value when it is readable', () => {
  assert.equal(sliderFraction({ value: '50%' }), 0.5);
  assert.equal(sliderFraction({ value: '3 of 10' }), 0.3);
  assert.equal(sliderFraction({ value: '15', attrs: { min: 5, max: 30 } }), 0.4);
  assert.equal(sliderFraction({ value: '0.25' }), 0.25);
  assert.equal(sliderFraction({ value: '15' }), null);
  assert.equal(sliderFraction({}), null);
});

test('gesture points: an element centre or a percent of the viewport', () => {
  const node = () => ({
    ref: 'r1',
    role: 'button' as const,
    state: { enabled: true },
    bounds: { x: 10, y: 20, w: 100, h: 40 },
  });
  assert.deepEqual(pointOf({ ref: 'r1' }, { w: 400, h: 800 }, node), { x: 60, y: 40 });
  assert.deepEqual(pointOf({ x: 50, y: 25 }, { w: 400, h: 800 }, node), { x: 200, y: 200 });
});

test('pinch: fingers spread for zoom in, close for zoom out, and stay on screen', () => {
  const v = { w: 400, h: 800 };
  const zin = pinchPaths({ x: 200, y: 400 }, v, 3);
  assert.ok(zin.d1 > zin.d0 * 2.5);
  assert.ok(zin.d1 * Math.SQRT1_2 <= 200);
  const zout = pinchPaths({ x: 200, y: 400 }, v, 0.5);
  assert.ok(zout.d1 < zout.d0);
  assert.ok(Math.abs(zout.d1 / zout.d0 - 0.5) < 0.01);
  const corner = pinchPaths({ x: 30, y: 30 }, v, 4);
  assert.ok(corner.d1 * Math.SQRT1_2 <= 30);
  // Zoom out on a wide 340x160 element: the fingers line up horizontally and start inside it (d0 ≤ 170 - 6).
  const wide = { x: 30, y: 320, w: 340, h: 160 },
    inside = pinchPaths({ x: 200, y: 400 }, v, 0.5, wide);
  assert.ok(inside.d0 <= 164.01 && inside.d0 > 100);
  const hp = twoFingerPaths({ x: 200, y: 400 }, v, 0.5, 0, wide);
  assert.equal(hp[0]![0]!.y, 400);
  assert.ok(hp[0]![0]!.x >= 30 && hp[1]![0]!.x <= 370);
  // A squarish element keeps the diagonal: |dx| = |dy| = d0·√½ ≤ 80 - 6 for a 160x160 box.
  const sq = pinchPaths({ x: 200, y: 400 }, v, 0.5, { x: 120, y: 320, w: 160, h: 160 });
  assert.ok(sq.d0 * Math.SQRT1_2 <= 74.01);
  const rot = twoFingerPaths({ x: 200, y: 400 }, v, 1, 90);
  const a0 = rot[0]![0]!,
    a1 = rot[0]!.at(-1)!;
  assert.ok(
    Math.abs(Math.hypot(a0.x - 200, a0.y - 400) - Math.hypot(a1.x - 200, a1.y - 400)) < 1e-6,
  ); // same distance
  // Flutter's turn: angle(first - second) now minus at the start, unwrapped — and XCTest may take either finger as the
  // first pointer (g1103: 90° on the iPad, −270° on the iPhone, same code). Every axis, direction and pointer order reads ±90, never ±270.
  for (const area of [
    undefined,
    { x: 0, y: 380, w: 400, h: 40 },
    { x: 180, y: 200, w: 40, h: 400 },
  ])
    for (const deg of [90, -90, 60, -120]) {
      const [f0, f1] = twoFingerPaths({ x: 200, y: 400 }, v, 1, deg, area);
      for (const [a, b] of [
        [f0!, f1!],
        [f1!, f0!],
      ]) {
        const ang = (i: number) =>
          (Math.atan2(a[i]!.y - b[i]!.y, a[i]!.x - b[i]!.x) * 180) / Math.PI;
        assert.ok(
          Math.abs(ang(a.length - 1) - ang(0) - deg) < 1e-6,
          `area ${JSON.stringify(area)} ${deg}: ${ang(0)} → ${ang(a.length - 1)}`,
        );
      }
    }
  for (const deg of [90, -90, 45, -135])
    for (const [b0, b1] of [turnBases(deg, [180, 0])])
      for (const line of [b1, b0 + 180]) {
        const n = ((line + 540) % 360) - 180;
        assert.ok(n + deg > -180 && n + deg < 180, `turnBases ${deg}: line ${line}`);
      }
  const z = twoFingerPaths({ x: 200, y: 400 }, v, 2);
  assert.ok(
    Math.hypot(z[1]!.at(-1)!.x - z[0]!.at(-1)!.x, z[1]!.at(-1)!.y - z[0]!.at(-1)!.y) >
      1.9 * Math.hypot(z[1]![0]!.x - z[0]![0]!.x, z[1]![0]!.y - z[0]![0]!.y),
  );
});

test('edge swipe: starts at the edge and travels inwards', () => {
  assert.deepEqual(edgeSwipePoints('left', { w: 400, h: 800 }), {
    x1: 1,
    y1: 400,
    x2: 240,
    y2: 400,
  });
  const top = edgeSwipePoints('top', { w: 400, h: 800 });
  assert.equal(top.y1, 1);
  assert.ok(top.y2 > 400);
});

test('model gestures → surface actions (refs preferred, grid cells for drawn content)', () => {
  assert.deepEqual(act({ kind: 'slide', ref: 'r1', to: 0.2 }), {
    kind: 'slide',
    ref: 'r1',
    to: 0.2,
  });
  assert.throws(() => act({ kind: 'slide', ref: 'r1' }), /slide needs to/);
  assert.deepEqual(act({ kind: 'doubleTap', ref: 'r1' }), { kind: 'tap', ref: 'r1', double: true });
  assert.deepEqual(act({ kind: 'doubleTap', cell: 8 }, [], grid), {
    kind: 'tapAt',
    x: 25,
    y: 12.5,
    double: true,
  });
  assert.throws(() => act({ kind: 'doubleTap', cell: 8 }), /needs the numbered grid/);
  assert.deepEqual(act({ kind: 'drag', ref: 'r1', toRef: 'r2', hold: true }), {
    kind: 'drag',
    from: { ref: 'r1' },
    to: { ref: 'r2' },
    hold: true,
  });
  assert.deepEqual(act({ kind: 'drag', cell: 1, toCell: 8 }, [], grid), {
    kind: 'drag',
    from: { x: 8.33, y: 4.17 },
    to: { x: 25, y: 12.5 },
    hold: undefined,
  });
  assert.throws(() => act({ kind: 'drag', ref: 'r1' }), /toRef or toCell/);
  assert.deepEqual(act({ kind: 'drag', ref: 'r1', toRef: 'r2', text: 'lower right', hold: true }), {
    kind: 'drag',
    from: { ref: 'r1' },
    to: { ref: 'r2', at: 'bottom-right' },
    hold: true,
  });
  assert.throws(
    () => act({ kind: 'drag', ref: 'r1', direction: 'right', to: 0.9 }),
    /"to" is for slide/,
  );
  assert.throws(() => act({ kind: 'drag', ref: 'r9', toRef: 'r2' }), /not on the current screen/);
  assert.deepEqual(act({ kind: 'pinch', zoom: 2 }), { kind: 'pinch', zoom: 2 });
  assert.deepEqual(act({ kind: 'pinch', degrees: 90 }), { kind: 'pinch', zoom: 1, degrees: 90 });
  assert.deepEqual(act({ kind: 'pinch', zoom: 0.5, ref: 'r2' }), {
    kind: 'pinch',
    zoom: 0.5,
    at: { ref: 'r2' },
  });
  assert.throws(() => act({ kind: 'pinch' }), /pinch needs zoom/);
  assert.deepEqual(act({ kind: 'edgeSwipe', edge: 'left' }), { kind: 'edgeSwipe', edge: 'left' });
  for (const a of [
    act({ kind: 'drag', ref: 'r1', toRef: 'r2', hold: true }),
    act({ kind: 'pinch', zoom: 2 }),
    act({ kind: 'edgeSwipe', edge: 'top' }),
  ])
    Action.parse(a);
});

test('device actions: op with its value in text, a duration in ms', () => {
  assert.deepEqual(act({ kind: 'device', op: 'background', ms: 5000 }), {
    kind: 'device',
    op: 'background',
    ms: 5000,
  });
  assert.deepEqual(act({ kind: 'device', op: 'rotate', text: 'landscape' }), {
    kind: 'device',
    op: 'rotate',
    value: 'landscape',
  });
  assert.throws(() => act({ kind: 'device', op: 'appearance' }), /needs its value/);
  assert.throws(() => act({ kind: 'device' }), /device needs op/);
  // a recipe text under another op is that recipe (bench qf1101: appFiles / appState "appSettings.ui app=QA Lab"); a file name stays a file
  assert.deepEqual(act({ kind: 'device', op: 'appFiles', text: 'appSettings.ui app=QA Lab' }), {
    kind: 'device',
    op: 'recipe',
    value: 'appSettings.ui app=QA Lab',
  });
  assert.deepEqual(
    act({ kind: 'device', op: 'appState', text: 'toggle.ui label=Allow Notifications; to=off' }),
    { kind: 'device', op: 'recipe', value: 'toggle.ui label=Allow Notifications; to=off' },
  );
  assert.deepEqual(act({ kind: 'device', op: 'appFiles', text: 'layout.ui' }), {
    kind: 'device',
    op: 'appFiles',
    value: 'layout.ui',
  });
  const back = modelActionOf({ kind: 'device', op: 'location', value: '1,2' }, null);
  assert.equal(back.op, 'location');
  assert.equal(back.text, '1,2');
  assert.deepEqual(parseLatLon('-33.8688, 151.2093'), { lat: -33.8688, lon: 151.2093 });
  assert.throws(() => parseLatLon('Sydney'), /lat,lon/);
});

test('warm replay: saved surface actions come back as the model actions that made them', () => {
  assert.equal(modelActionOf({ kind: 'tap', long: true }, 'r1').kind, 'longPress');
  assert.equal(modelActionOf({ kind: 'tap', double: true }, 'r1').kind, 'doubleTap');
  const s = modelActionOf({ kind: 'slide', to: 0.4 }, 'r3');
  assert.equal(s.kind, 'slide');
  assert.equal(s.to, 0.4);
  assert.equal(s.ref, 'r3');
  assert.deepEqual(act({ ...modelActionOf({ kind: 'edgeSwipe', edge: 'left' }, null) }), {
    kind: 'edgeSwipe',
    edge: 'left',
  });
});

test('android touch: frames → the helper arguments (fingers by slot, "-" = lifted)', () => {
  assert.deepEqual(
    frameArgs([{ fingers: [{ x: 10.4, y: 20.6 }], waitMs: 50 }, { fingers: [null] }]),
    ['50:10,21', '0:-'],
  );
  const p = framesFromPaths(twoFingerPaths({ x: 540, y: 1200 }, { w: 1080, h: 2400 }, 4));
  const args = frameArgs(p);
  assert.match(args[0]!, /^20:\d+,\d+:-$/);
  assert.match(args[1]!, /^60:\d+,\d+:\d+,\d+$/);
  assert.equal(args.at(-1), '0:-:-');
  const first = p[1]!.fingers as Array<{ x: number; y: number }>,
    last = p[p.length - 3]!.fingers as Array<{ x: number; y: number }>;
  assert.ok(
    Math.hypot(last[1]!.x - last[0]!.x, last[1]!.y - last[0]!.y) >
      Math.hypot(first[1]!.x - first[0]!.x, first[1]!.y - first[0]!.y) * 3.5,
  );
  assert.equal(doubleTapFrames({ x: 1, y: 2 }).length, 4);
  const hold = dragFrames({ x: 0, y: 0 }, { x: 100, y: 0 }, true);
  assert.equal(hold[0]!.waitMs, 1000);
  assert.deepEqual(hold.at(-2)!.fingers, [{ x: 100, y: 0 }]);
});

import { dragEnd } from '../src/surface.js';
test('drag by direction + distance: a straight move from the start, kept on screen', () => {
  const node = () => ({
    ref: 'r1',
    role: 'other' as const,
    state: { enabled: true },
    bounds: { x: 0, y: 100, w: 100, h: 100 },
  });
  const v = { w: 1000, h: 2000 };
  assert.deepEqual(
    dragEnd({ from: { ref: 'r1' }, by: { direction: 'right', distance: 40 } }, v, node),
    { x: 450, y: 150 },
  );
  assert.deepEqual(
    dragEnd({ from: { ref: 'r1' }, by: { direction: 'left', distance: 40 } }, v, node),
    { x: 2, y: 150 },
  );
  assert.deepEqual(
    dragEnd({ from: { x: 50, y: 50 }, by: { direction: 'up', distance: 10 } }, v, node),
    { x: 500, y: 800 },
  );
  assert.deepEqual(act({ kind: 'drag', ref: 'r1', direction: 'right', distance: 40 }), {
    kind: 'drag',
    from: { ref: 'r1' },
    by: { direction: 'right', distance: 40 },
    hold: undefined,
  });
  assert.throws(() => dragEnd({ from: { ref: 'r1' } }, v, node), /needs to/);
});

test('drag with a path and no end: the last path cell is the end', () => {
  const r = act({ kind: 'drag', ref: 'r1', path: [1, 8, 13] }, ['r1'], grid);
  assert.deepEqual(r, {
    kind: 'drag',
    from: { ref: 'r1' },
    to: { x: 8.33, y: 20.83 },
    hold: undefined,
    via: [
      { x: 8.33, y: 4.17 },
      { x: 25, y: 12.5 },
    ],
  });
});

test('drag with only a path: starts at its first cell, ends at its last', () => {
  assert.deepEqual(act({ kind: 'drag', path: [1, 8, 13] }, [], grid), {
    kind: 'drag',
    from: { x: 8.33, y: 4.17 },
    to: { x: 8.33, y: 20.83 },
    hold: undefined,
    via: [{ x: 25, y: 12.5 }],
  });
});

test('tripleTap / twoFingerTap: model kinds become tap variants; Android frames and WebDriverAgent actions', () => {
  assert.deepEqual(act({ kind: 'tripleTap', ref: 'r1' }), { kind: 'tap', ref: 'r1', taps: 3 });
  assert.deepEqual(act({ kind: 'twoFingerTap', cell: 1 }, [], grid).kind, 'tapAt');
  assert.equal((act({ kind: 'twoFingerTap', ref: 'r2' }) as { fingers?: number }).fingers, 2);
  assert.ok(Action.safeParse({ kind: 'tap', ref: 'r1', taps: 3 }).success);
  assert.ok(!Action.safeParse({ kind: 'tap', ref: 'r1', taps: 9 }).success);
  assert.deepEqual(tapVariant({ taps: 3 }), { taps: 3, fingers: 1 });
  assert.equal(tapVariant({ taps: 2 }), null);
  assert.deepEqual(tapVariant({ fingers: 2 }), { taps: 1, fingers: 2 });
  const two = fingerPoints({ x: 200, y: 400 }, { w: 400 }, 2);
  assert.deepEqual(two, [
    { x: 184, y: 400 },
    { x: 216, y: 400 },
  ]);
  // two fingers: the first lands, both down, the first only, none
  assert.deepEqual(frameArgs(tapFrames(two)), [
    '10:184,400:-',
    '60:184,400:216,400',
    '10:184,400:-',
    '80:-:-',
  ]);
  assert.deepEqual(frameArgs(tapFrames([{ x: 5, y: 6 }], 3)), [
    '60:5,6',
    '80:-',
    '60:5,6',
    '80:-',
    '60:5,6',
    '80:-',
  ]);
  const w = w3cActions([
    { start: { x: 1, y: 2 }, moves: [], holdMs: 60, taps: 3 },
  ]).actions[0]!.actions.map((x) => x.type);
  assert.equal(w.filter((t) => t === 'pointerDown').length, 3);
  assert.equal(w.filter((t) => t === 'pointerUp').length, 3);
  assert.equal(modelActionOf({ kind: 'tap', taps: 3 }, 'r1').kind, 'tripleTap');
  assert.equal(modelActionOf({ kind: 'tap', fingers: 2 }, 'r1').kind, 'twoFingerTap');
});

test('tapText chain: "A > B" is two taps in one turn; a lone ">" in a label is not a chain', () => {
  assert.deepEqual(tapChain('Edit > Add Widget > Gesture Lab'), [
    'Edit',
    'Add Widget',
    'Gesture Lab',
  ]);
  assert.deepEqual(tapChain('Next >'), ['Next >']);
  assert.deepEqual(tapChain('A>B'), ['A>B']);
  assert.deepEqual(tapChain(' Allow '), ['Allow']);
});
test('drag to an anchor of another element: the finger ends where the dragged element sits flush in that corner', () => {
  const nodes: Record<
    string,
    {
      ref: string;
      role: 'other';
      state: { enabled: boolean };
      bounds: { x: number; y: number; w: number; h: number };
    }
  > = {
    sq: {
      ref: 'sq',
      role: 'other',
      state: { enabled: true },
      bounds: { x: 20, y: 20, w: 40, h: 40 },
    },
    area: {
      ref: 'area',
      role: 'other',
      state: { enabled: true },
      bounds: { x: 0, y: 0, w: 300, h: 200 },
    },
  };
  const node = (r: string) => nodes[r]!,
    v = { w: 400, h: 800 };
  // half the square (20) + 6 in from the edges: 300-26, 200-26
  assert.deepEqual(
    dragEnd({ from: { ref: 'sq' }, to: { ref: 'area', at: 'bottom-right' } }, v, node),
    { x: 274, y: 174 },
  );
  assert.deepEqual(dragEnd({ from: { ref: 'sq' }, to: { ref: 'area', at: 'top' } }, v, node), {
    x: 150,
    y: 26,
  });
  // a huge dragged element: never more than a quarter of the target in
  nodes.big = {
    ref: 'big',
    role: 'other',
    state: { enabled: true },
    bounds: { x: 0, y: 0, w: 400, h: 400 },
  };
  assert.deepEqual(
    dragEnd({ from: { ref: 'big' }, to: { ref: 'area', at: 'bottom-left' } }, v, node),
    { x: 75, y: 150 },
  );
  // centre, or a point start: the plain anchor (a quarter in) as before
  assert.deepEqual(
    dragEnd({ from: { x: 10, y: 10 }, to: { ref: 'area', at: 'bottom-right' } }, v, node),
    { x: 225, y: 150 },
  );
});

test('clipToScrollers: a row half under its list edge is cut to the part that shows; rows wholly in or out stay', async () => {
  const { clipToScrollers } = await import('../src/surface.js');
  const row = (ref: string, y: number) => ({
    ref,
    role: 'button' as const,
    state: { enabled: true },
    bounds: { x: 0, y, w: 2400, h: 117 },
  });
  const tree = {
    ref: 'root',
    role: 'other' as const,
    state: { enabled: true },
    bounds: { x: 0, y: 0, w: 2400, h: 1080 },
    children: [
      {
        ref: 'hdr',
        role: 'text' as const,
        state: { enabled: true },
        bounds: { x: 0, y: 250, w: 2400, h: 100 },
      },
      {
        ref: 'list',
        role: 'scroll' as const,
        scrollable: true,
        state: { enabled: true },
        bounds: { x: 0, y: 358, w: 2400, h: 659 },
        children: [row('r42', 295), row('r44', 415), row('r99', 100)],
      },
    ],
  };
  clipToScrollers(tree);
  const k = tree.children[1]!.children!;
  assert.deepEqual(k[0]!.bounds, { x: 0, y: 358, w: 2400, h: 54 }); // a1108L Item 2: its centre was 353, on the header
  assert.equal((k[0] as { clippedTop?: boolean }).clippedTop, true);
  assert.equal((k[1] as { clippedTop?: boolean }).clippedTop, undefined); // (the list is not at its start)
  assert.deepEqual(k[1]!.bounds, { x: 0, y: 415, w: 2400, h: 117 });
  assert.deepEqual(k[2]!.bounds, { x: 0, y: 100, w: 2400, h: 117 }); // wholly outside: left alone
  assert.deepEqual(tree.children[0]!.bounds, { x: 0, y: 250, w: 2400, h: 100 });
});

test('dragStart: a drag by a distance starts higher in its element when the travel would run off the screen', async () => {
  const { dragStart, dragEnd } = await import('../src/surface.js');
  const list = {
    ref: 'r41',
    role: 'scroll' as const,
    state: { enabled: true },
    bounds: { x: 0, y: 358, w: 2400, h: 659 },
  };
  const node = () => list,
    v = { w: 2400, h: 1080 };
  const d = { from: { ref: 'r41' }, by: { direction: 'down' as const, distance: 40 } };
  // a1108L: from the list's centre (687) 40 % (960 px of the long side) cannot fit; it starts 24 px under the list's top
  assert.deepEqual(dragStart(d, v, node), { x: 1200, y: 382 });
  assert.deepEqual(dragEnd(d, v, node), { x: 1200, y: 1078 });
  // a short drag that fits starts where asked
  assert.deepEqual(dragStart({ ...d, by: { direction: 'down', distance: 10 } }, v, node), {
    x: 1200,
    y: 687.5,
  });
  // upright phone: 40 % (960 px) from the centre of a list at 300..2300 fits (1300 + 960 < 2398): unchanged
  const tall = { ...list, bounds: { x: 0, y: 300, w: 1080, h: 2000 } };
  assert.deepEqual(
    dragStart(d, { w: 1080, h: 2400 }, () => tall),
    { x: 540, y: 1300 },
  );
  // to a point, or from a point: unchanged
  assert.deepEqual(
    dragStart({ from: { x: 50, y: 50 }, by: { direction: 'down', distance: 40 } }, v, node),
    { x: 1200, y: 540 },
  );
});
