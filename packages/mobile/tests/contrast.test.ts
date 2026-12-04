import { test } from 'node:test';
import assert from 'node:assert/strict';
import { contrastRatio, textContrast, type Rgb } from '../src/device/contrast.js';

const screen = (
  w: number,
  h: number,
  bg: Rgb,
  text: Rgb,
  glyph: [number, number, number, number],
) => {
  const b = Buffer.alloc(w * h * 3);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const inG =
        x >= glyph[0] && x < glyph[2] && y >= glyph[1] && y < glyph[3] && (x + y) % 3 === 0;
      const c = inG ? text : bg;
      b.set(c, (y * w + x) * 3);
    }
  return b;
};

test('WCAG ratios: black on white is 21, #B0B0B0 on white is about 2.1', () => {
  assert.equal(Math.round(contrastRatio([0, 0, 0], [255, 255, 255])), 21);
  assert.ok(Math.abs(contrastRatio([176, 176, 176], [255, 255, 255]) - 2.14) < 0.05);
});
test('a grey text box on white reads low contrast; black text reads high; an empty box is null', () => {
  const grey = textContrast(
    screen(100, 40, [255, 255, 255], [176, 176, 176], [10, 10, 90, 30]),
    100,
    [0, 0, 100, 40],
  );
  assert.ok(grey && grey.ratio < 2.5 && grey.ratio > 1.8, JSON.stringify(grey));
  const black = textContrast(
    screen(100, 40, [255, 255, 255], [20, 20, 20], [10, 10, 90, 30]),
    100,
    [0, 0, 100, 40],
  );
  assert.ok(black && black.ratio > 15);
  assert.equal(
    textContrast(
      screen(100, 40, [255, 255, 255], [255, 255, 255], [0, 0, 0, 0]),
      100,
      [0, 0, 100, 40],
    ),
    null,
  );
});
