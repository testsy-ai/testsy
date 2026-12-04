// tapBox: a target the element list does not have is given as its bounding box in pixels of the screenshot the model got;
// the engine taps the box's centre (docs/point-vs-grid-2026-11-13.md).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  boxPoint,
  labelOf,
  modelActionSchema,
  toAction,
  NEEDS_GRID,
  NEEDS_SCREENSHOT,
} from '../src/brain/schemas.js';
import { tapMode } from '../src/util/flags.js';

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
const act = (
  a: Record<string, unknown>,
  image: Parameters<typeof toAction>[7] = null,
  grid: Parameters<typeof toAction>[5] = null,
) =>
  toAction(
    modelActionSchema.parse({ ...base, ...a }),
    'app',
    new Set(['r1']),
    {},
    new Map(),
    grid,
    false,
    image,
  );

test('tapBox taps the centre of the box, as a percent of the screen', () => {
  // The iPad's close X: 1389,111 to 1422,144 on the 1640 × 2360 image (j_mwerh1kc540c7c83b3 o16).
  assert.deepEqual(
    act({ kind: 'tapBox', box: { x1: 1389, y1: 111, x2: 1422, y2: 144 } }, { w: 1640, h: 2360 }),
    { kind: 'tapAt', x: 85.7, y: 5.4, long: undefined },
  );
  assert.deepEqual(
    act(
      { kind: 'tapBox', text: 'long', box: { x1: 0, y1: 0, x2: 100, y2: 50 } },
      { w: 1000, h: 500 },
    ),
    { kind: 'tapAt', x: 5, y: 5, long: true },
  );
  // Corners given the other way round are the same box.
  assert.deepEqual(boxPoint({ x1: 100, y1: 50, x2: 0, y2: 0 }, { w: 1000, h: 500 }, 'tapBox'), {
    x: 5,
    y: 5,
  });
});

test('tapBox on a close-up is mapped through the part of the screen the close-up shows', () => {
  // The close-up shows x 50-100 %, y 0-25 %: its centre is the screen's 75 %, 12.5 %.
  assert.deepEqual(
    boxPoint(
      { x1: 400, y1: 400, x2: 600, y2: 600 },
      { w: 1000, h: 1000, region: { x: 50, y: 0, w: 50, h: 25 } },
      'tapBox',
    ),
    { x: 75, y: 12.5 },
  );
});

test('tapBox is refused, with what to do, when there is nothing to tap', () => {
  assert.throws(
    () => act({ kind: 'tapBox', box: { x1: 10, y1: 10, x2: 20, y2: 20 } }),
    new RegExp(NEEDS_SCREENSHOT),
  );
  assert.throws(() => act({ kind: 'tapBox' }, { w: 800, h: 1600 }), /needs box/);
  // A box with no area is the model saying the target is not there (5 of 216 answers on real screens, all on targets hidden or gone).
  assert.throws(
    () => act({ kind: 'tapBox', box: { x1: 0, y1: 0, x2: 0, y2: 0 } }, { w: 800, h: 1600 }),
    /no area.*not on this screen/,
  );
  // A box with no area anywhere else is a point, taken as given.
  assert.deepEqual(
    act({ kind: 'tapBox', box: { x1: 400, y1: 800, x2: 400, y2: 800 } }, { w: 800, h: 1600 }),
    { kind: 'tapAt', x: 50, y: 50, long: undefined },
  );
  // In the element list's units instead of the image's pixels, or far too large for one control.
  assert.throws(
    () =>
      act({ kind: 'tapBox', box: { x1: 1000, y1: 2000, x2: 1100, y2: 2100 } }, { w: 823, h: 1829 }),
    /outside the attached image, which is 823 × 1829/,
  );
  assert.throws(
    () => act({ kind: 'tapBox', box: { x1: 0, y1: 0, x2: 800, y2: 1000 } }, { w: 800, h: 1600 }),
    /more than half/,
  );
});

test('a box also aims a long press, a double tap and the start of a drag; cells still need the grid', () => {
  const image = { w: 1000, h: 2000 },
    box = { x1: 400, y1: 900, x2: 600, y2: 1100 };
  assert.deepEqual(act({ kind: 'longPress', box }, image), {
    kind: 'tapAt',
    x: 50,
    y: 50,
    long: true,
  });
  assert.deepEqual(act({ kind: 'doubleTap', box }, image), {
    kind: 'tapAt',
    x: 50,
    y: 50,
    double: true,
  });
  assert.deepEqual(act({ kind: 'longPress', ref: 'r1', box }, image), {
    kind: 'tap',
    ref: 'r1',
    long: true,
  });
  assert.throws(() => act({ kind: 'tapCell', cell: 6 }, image), new RegExp(NEEDS_GRID));
});

test('the label shows the box, rounded so the same target reads the same; box taps are the default', () => {
  assert.equal(
    labelOf({ ...base, kind: 'tapBox', box: { x1: 1389, y1: 111, x2: 1422, y2: 144 } }, 'Close X'),
    'tapBox box 1390,110,1420,140: Close X',
  );
  assert.equal(
    labelOf(
      { ...base, kind: 'tapBox', text: 'long', box: { x1: 1, y1: 2, x2: 30, y2: 40 } },
      'a widget',
    ),
    'tapBox box 0,0,30,40 (long press): a widget',
  );
  assert.equal(tapMode({}), 'box');
  assert.equal(tapMode({ QA_TAP_MODE: 'grid' }), 'grid');
});
