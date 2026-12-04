import { test } from 'node:test';
import assert from 'node:assert/strict';
import { elementAtPoint } from '../src/brain/observe.js';
import type { Observation, UiNode } from '../src/surface.js';

const vp = { w: 402, h: 874, scale: 3 };
const n = (
  ref: string,
  role: UiNode['role'],
  name: string | undefined,
  b: [number, number, number, number],
  children: UiNode[] = [],
): UiNode =>
  ({
    ref,
    role,
    ...(name ? { name } : {}),
    state: { enabled: true },
    bounds: { x: b[0], y: b[1], w: b[2], h: b[3] },
    children,
  }) as UiNode;
const obs = (tree: UiNode): Observation =>
  ({
    screenKey: 'a/#1',
    app: { id: 'a', foreground: true },
    viewport: vp,
    keyboardVisible: false,
    tree,
    capturedAt: '',
  }) as Observation;

// Wikipedia's article: a web body filling the screen, the bottom toolbar, and the "Add to a reading list?" prompt drawn over it.
const article = n(
  'root',
  'other',
  undefined,
  [0, 0, 402, 874],
  [
    n('r1', 'other', 'Sydney Opera House', [0, 100, 402, 700]),
    n('r12', 'image', undefined, [12, 802, 26, 26]),
    n('r13', 'text', 'Add “Sydney Opera House” to a reading list?', [50, 806, 340, 18]),
    n('r14', 'button', 'Table of contents', [27, 800, 33, 33]),
    n('r15', 'button', 'Change language', [92, 804, 28, 24]),
    n('r16', 'button', 'Saved. Activate to unsave.', [161, 805, 16, 23]),
  ],
);

test('a grid tap on the prompt presses the prompt, not the toolbar button under it', () => {
  assert.equal(elementAtPoint(obs(article), { x: 300, y: 814 })?.ref, 'r13');
});
test('a grid tap where two named elements overlap takes the innermost (smallest)', () => {
  assert.equal(elementAtPoint(obs(article), { x: 168, y: 815 })?.ref, 'r16');
});
test('a grid tap on web content with no named element around it stays a point tap', () => {
  assert.equal(elementAtPoint(obs(article), { x: 200, y: 400 }), null);
});
test('unnamed elements and "other" containers never capture a tap', () => {
  assert.equal(elementAtPoint(obs(article), { x: 20, y: 812 }), null); // inside the unnamed image r12 only: stays a point tap
  assert.equal(elementAtPoint(obs(article), { x: 30, y: 812 })?.ref, 'r14'); // inside the image and the named button: the button
});

test("a tap is never turned into a press on a slider: a web page's scroll bar runs down its whole edge", () => {
  // The iPhone welcome page of j_mwii5mxnd398f160c3: the close X is at 370,95, one point inside the scroll bar's strip.
  const page = n(
    'root',
    'other',
    undefined,
    [0, 0, 402, 874],
    [
      n('r0', 'slider', 'Vertical scroll bar, 1 page', [369, 62, 30, 750]),
      n('r1', 'slider', 'Horizontal scroll bar, 1 page', [62, 841, 278, 30]),
      n('r5', 'text', 'DEV', [20, 704, 50, 50]),
    ],
  );
  assert.equal(elementAtPoint(obs(page), { x: 370, y: 95 }), null);
  assert.equal(elementAtPoint(obs(page), { x: 40, y: 720 })?.ref, 'r5');
});
