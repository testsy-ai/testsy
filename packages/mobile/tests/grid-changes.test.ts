import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inflateSync } from 'node:zlib';
import { GRID, cellCenter, gridOverlayPng, zoomAround, pixelDiff } from '../src/brain/grid.js';
import { toAction, modelActionSchema } from '../src/brain/schemas.js';
import { treeChanges } from '../src/brain/observe.js';
import type { Observation } from '../src/surface.js';

const base = {
  ref: null,
  text: null,
  submit: null,
  direction: null,
  url: null,
  ms: null,
  credential: null,
  field: null,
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

test('grid: cells numbered left to right, top to bottom; tapCell taps the centre in percent; refused without the grid', () => {
  assert.deepEqual(cellCenter(1), { x: 8.33, y: 4.17 });
  assert.deepEqual(cellCenter(GRID.cols), { x: 91.67, y: 4.17 });
  assert.deepEqual(cellCenter(GRID.cols + 1), { x: 8.33, y: 12.5 });
  assert.equal(cellCenter(0), null);
  assert.equal(cellCenter(GRID.cols * GRID.rows + 1), null);
  const a = modelActionSchema.parse({ ...base, kind: 'tapCell', cell: 8 });
  assert.deepEqual(
    toAction(a, 'app', new Set(), {}, new Map(), {
      region: { x: 0, y: 0, w: 100, h: 100 },
      cols: 6,
      rows: 12,
    }),
    { kind: 'tapAt', x: 25, y: 12.5, long: undefined },
  );
  assert.throws(
    () => toAction(a, 'app', new Set(), {}, new Map(), null),
    /needs the numbered grid/,
  );
  assert.throws(
    () =>
      toAction({ ...a, cell: 99 }, 'app', new Set(), {}, new Map(), {
        region: { x: 0, y: 0, w: 100, h: 100 },
        cols: 6,
        rows: 12,
      }),
    /not on the grid/,
  );
  // Zoom: cell 8 (row 2, column 2) → the 3 × 3 cells around it with a 9 × 9 grid; its cell 1 is the top-left of that area.
  const z = zoomAround(8)!;
  assert.deepEqual(z.region, { x: 0, y: 0, w: 50, h: 25 });
  assert.deepEqual(cellCenter(1, z), { x: 2.78, y: 1.39 });
  assert.deepEqual(cellCenter(81, z), { x: 47.22, y: 23.61 });
  assert.deepEqual(
    zoomAround(72)!.region,
    { x: 50, y: 75, w: 50, h: 25 },
    'clamped at the bottom-right corner',
  );
});

test('grid overlay is a valid RGBA PNG of the screenshot size with drawn pixels', () => {
  const png = gridOverlayPng(360, 780);
  assert.equal(png.subarray(1, 4).toString(), 'PNG');
  assert.equal(png.readUInt32BE(16), 360);
  assert.equal(png.readUInt32BE(20), 780);
  const i = png.indexOf('IDAT'),
    len = png.readUInt32BE(i - 4),
    raw = inflateSync(png.subarray(i + 4, i + 4 + len));
  let opaque = 0;
  for (let y = 0; y < 780; y++)
    for (let x = 0; x < 360; x++) if (raw[y * (360 * 4 + 1) + 1 + x * 4 + 3]! > 0) opaque++;
  assert.ok(
    opaque > 360 * 5 && opaque < 360 * 780 * 0.3,
    `lines and labels drawn, screen mostly visible (${opaque} px)`,
  );
});

const obs = (children: any[], key = 'a') =>
  ({
    platform: 'android',
    deviceId: 'd',
    screenKey: `app/x#${key}`,
    app: { id: 'app', foreground: true },
    viewport: { w: 400, h: 800, scale: 1 },
    keyboardVisible: false,
    capturedAt: 'now',
    tree: {
      ref: 'r0',
      role: 'other',
      bounds: { x: 0, y: 0, w: 400, h: 800 },
      state: {},
      children: children.map((c, i) => ({
        ref: `r${i + 1}`,
        bounds: { x: 0, y: i * 40, w: 400, h: 40 },
        state: {},
        ...c,
      })),
    },
  }) as unknown as Observation;

test('what changed: screen, appeared, gone and changed values; nothing when the tree is the same', () => {
  const before = obs([
    { role: 'button', name: 'Add' },
    { role: 'textfield', name: 'Qty', value: '1' },
    { role: 'text', name: 'Cart empty' },
  ]);
  const after = obs(
    [
      { role: 'button', name: 'Add' },
      { role: 'textfield', name: 'Qty', value: '2' },
      { role: 'text', name: '1 item in cart' },
    ],
    'b',
  );
  const c = treeChanges(before, after, { before: 's1', after: 's2' });
  assert.deepEqual(c, {
    screen: 's1 → s2',
    appeared: ['text "1 item in cart"'],
    disappeared: ['text "Cart empty"'],
    values: [{ element: 'textfield "Qty"', from: '1', to: '2' }],
    none: false,
  });
  assert.equal(treeChanges(before, before, { before: 's1', after: 's1' }).none, true);
});

test('run mode: warm unless more than a third of the saved steps cannot be found again', async () => {
  const { recommendMode } = await import('../src/brain/warm.js');
  const sig = { role: 'button', name: 'Add', ordinal: 0 } as any,
    screen = { template: 's1', parts: [] };
  const act = (kind: string, target: any) =>
    ({
      kind: 'act',
      id: 'x',
      action: { kind },
      target,
      intent: 'i',
      requirements: [],
      screen,
    }) as any;
  assert.equal(
    recommendMode([act('tap', sig), act('tap', sig), act('tapAt', null)]).recommend,
    'warm',
  );
  assert.equal(
    recommendMode([act('tap', sig), act('tapAt', null), act('tapAt', null)]).recommend,
    'cold-only',
  );
  assert.equal(
    recommendMode([act('tap', sig), act('tap', sig)], 2).recommend,
    'cold-only',
    'screenshot reads count',
  );
  assert.match(recommendMode([act('tap', sig)]).reason, /1 of 1 saved steps replay/);
});

test('pixelDiff: share of changed pixels below the status bar', () => {
  const W = 10,
    H = 100,
    a = new Uint8Array(W * H),
    b = new Uint8Array(W * H);
  for (let i = 0; i < 6 * W; i++) b[i] = 255; // status bar (top 6 %): ignored
  assert.equal(pixelDiff(a, b, W, H), 0);
  for (let i = 50 * W; i < 60 * W; i++) b[i] = 200; // a dialog band: 10 of 94 rows
  assert.ok(Math.abs(pixelDiff(a, b, W, H) - 10 / 94) < 1e-9);
  for (let i = 70 * W; i < 80 * W; i++) b[i] = 20; // small shifts (≤ 24 levels) are noise
  assert.ok(Math.abs(pixelDiff(a, b, W, H) - 10 / 94) < 1e-9);
});

test('captureNudge: a visible change after an action for uncaptured items asks for a capture; nothing otherwise', async () => {
  const { captureNudge } = await import('../src/brain/observe.js');
  const ch = {
    screen: null,
    appeared: ['text "Appearance: dark"'],
    disappeared: ['text "Appearance: light"'],
    values: [],
    none: false,
  };
  assert.deepEqual(captureNudge(['dark_mode'], new Set(), ch), {
    ids: ['dark_mode'],
    shown: ['text "Appearance: dark"'],
  });
  assert.equal(captureNudge(['dark_mode'], new Set(['dark_mode']), ch), null, 'already captured');
  assert.equal(captureNudge([], new Set(), ch), null, 'no items');
  assert.equal(
    captureNudge(['dark_mode'], new Set(), { ...ch, appeared: [], disappeared: [], none: true }),
    null,
    'no change',
  );
  assert.deepEqual(
    captureNudge(['qty'], new Set(), {
      screen: null,
      appeared: [],
      disappeared: [],
      values: [{ element: 'textfield "Qty"', from: '1', to: '2' }],
      none: false,
    })!.shown,
    ['textfield "Qty" = "2"'],
  );
  assert.equal(
    captureNudge(['open_article'], new Set(), { ...ch, screen: 's1 → s2' }),
    null,
    'another screen: navigation, not a state',
  );
  const many = [
    'button "Close"',
    'text "No recent searches yet"',
    'button "Q"',
    'text "Typing Predictions"',
  ];
  assert.equal(
    captureNudge(['open_search'], new Set(), { ...ch, appeared: many }),
    null,
    'a sheet or keyboard appearing: many elements',
  );
  assert.ok(
    captureNudge(
      ['open_article'],
      new Set(),
      { ...ch, screen: 's1 → s2' },
      { QA_CAPTURE_NUDGE: 'all' },
    ),
    'QA_CAPTURE_NUDGE=all restores the nudge after every visible change',
  );
});

test('holdsControls: a merged container holding a button, not a field with an end icon', async () => {
  const { holdsControls } = await import('../src/brain/observe.js');
  const st = { enabled: true };
  const field = {
    ref: 'r46',
    role: 'textfield',
    name: 'Nickname',
    bounds: { x: 42, y: 1092, w: 996, h: 410 },
    state: st,
  } as any;
  const save = {
    ref: 'r47',
    role: 'button',
    name: 'Save nickname',
    bounds: { x: 95, y: 1323, w: 378, h: 126 },
    state: st,
  } as any;
  const mic = {
    ref: 'r9',
    role: 'button',
    name: 'Voice search',
    bounds: { x: 954, y: 1100, w: 80, h: 80 },
    state: st,
  } as any;
  assert.equal(holdsControls(field, [field, save]), true);
  assert.equal(holdsControls(field, [field, mic]), false);
  assert.equal(holdsControls(save, [field, save]), false);
});

test('cellAt: the full-grid cell that holds a point, so a close-up hit can stand in for its cell centre', async () => {
  const { cellAt, cellCenter: centre } = await import('../src/brain/grid.js');
  assert.equal(cellAt(86.11, 4.17), 6); // the close X hit through the close-up (j_mwehaa59307df2bfa8) lies in cell 6
  assert.deepEqual(centre(6), { x: 91.67, y: 4.17 }); // …whose centre missed it
  assert.equal(cellAt(0, 0), 1);
  assert.equal(cellAt(100, 100), 72);
  assert.equal(cellAt(50.1, 94.2), 70);
});
