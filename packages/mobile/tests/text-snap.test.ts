import { test } from 'node:test';
import assert from 'node:assert/strict';
import { snapCellToText } from '../src/brain/text-snap.js';

const line = (text: string, x: number, y: number, w: number, h: number) => ({
  text,
  x,
  y,
  w,
  h,
  conf: 1,
  words: [],
});
const cell = { w: 100 / 6, h: 100 / 12 };
// fix-1029a flutter-ios-choices, o45: three suggestions, the second on the boundary of grid rows 4 and 5.
const lines = [
  line('Sydney Opera House', 0.04, 0.258, 0.4, 0.02),
  line('Sydney Harbour Bridge', 0.04, 0.322, 0.46, 0.022),
  line('Sydney Tower', 0.04, 0.386, 0.28, 0.02),
];

test('a cell that overlaps the named row of text taps the text', () => {
  const r = snapCellToText({ x: 25, y: 29.17 }, cell, 'Sydney Harbour Bridge suggestion', lines);
  assert.deepEqual(r && { x: r.x, y: r.y }, { x: 27, y: 33.3 });
});

test('no snap when the target does not begin with the text, the cell misses it, or the centre is already on it', () => {
  assert.equal(snapCellToText({ x: 25, y: 29.17 }, cell, 'Back arrow', lines), null);
  assert.equal(
    snapCellToText({ x: 25, y: 70 }, cell, 'Sydney Harbour Bridge suggestion', lines),
    null,
  );
  assert.equal(snapCellToText({ x: 20, y: 33.2 }, cell, 'Sydney Harbour Bridge', lines), null);
  // a label beside a control is not the control ("Quantity: 1" is not how "Quantity increase (+) button" begins)
  assert.equal(
    snapCellToText({ x: 91.7, y: 54 }, cell, 'Quantity increase (+) button', [
      line('Quantity: 1', 0.03, 0.53, 0.2, 0.02),
    ]),
    null,
  );
  // a word that only starts a longer word is not it
  assert.equal(snapCellToText({ x: 25, y: 29.17 }, cell, 'Sydneyside tours', lines), null);
});
