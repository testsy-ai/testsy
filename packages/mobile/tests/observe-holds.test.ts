import { test } from 'node:test';
import assert from 'node:assert/strict';
import { describeForModel } from '../src/brain/observe.js';
import type { Observation } from '../src/surface.js';

test('a control without a name of its own lists the texts it holds', () => {
  // gate-1028b-again compose-android-lists: the row after "Item 75" in the flat list was Item 76's.
  const row = (r: number, i: number, y: number) => ({
    ref: `r${r}`,
    role: 'button',
    state: { enabled: true },
    bounds: { x: 0, y, w: 1080, h: 189 },
    children: [
      {
        ref: `r${r + 1}`,
        role: 'text',
        name: `Item ${i}`,
        state: { enabled: true },
        bounds: { x: 42, y: y + 37, w: 151, h: 63 },
      },
      {
        ref: `r${r + 2}`,
        role: 'text',
        name: `Row ${i} of 100`,
        state: { enabled: true },
        bounds: { x: 42, y: y + 100, w: 239, h: 53 },
      },
    ],
  });
  const obs = {
    screenKey: 'x#1',
    app: { foreground: true },
    viewport: { w: 1080, h: 2400, scale: 2.625 },
    keyboardVisible: false,
    tree: {
      ref: 'root',
      role: 'other',
      state: { enabled: true },
      bounds: { x: 0, y: 0, w: 1080, h: 2400 },
      children: [row(37, 75, 1890), row(40, 76, 2082)],
    },
  } as unknown as Observation;
  const els = describeForModel(obs).elements;
  assert.ok(
    els.includes('r37 button (holds "Item 75", "Row 75 of 100") @0,1890 1080x189'),
    els.join('\n'),
  );
  assert.ok(els.includes('r38 text "Item 75" @42,1927 151x63'));
});
