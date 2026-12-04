import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mapAxe, scrollBarOf, scrollBarPages } from '../src/adapters/axe/tree.js';

// A WKWebView's scroll bars as AXe lists them under -AppleLanguages (fr) (probe 2026-10-28), and a real slider.
const bar = (
  label: string,
  frame: { x: number; y: number; width: number; height: number },
  thumb: { x: number; y: number; width: number; height: number },
) => ({
  type: 'Slider',
  AXLabel: label,
  AXValue: '0 %',
  frame,
  children: [{ type: 'Group', frame: thumb }],
});
test('scroll bars are told by shape, in any language; a slider control is not one', () => {
  const m = mapAxe(
    [
      {
        type: 'Application',
        AXLabel: 'QALab',
        frame: { x: 0, y: 0, width: 402, height: 874 },
        children: [
          bar(
            'Barre de défilement verticale, 3 pages',
            { x: 369, y: 235, width: 30, height: 577 },
            { x: 396, y: 980, width: 3, height: 7 },
          ),
          bar(
            'Barre de défilement horizontale, 1 page',
            { x: 62, y: 841, width: 278, height: 30 },
            { x: 392, y: 868, width: 7, height: 3 },
          ),
          {
            type: 'Slider',
            AXLabel: 'Volume',
            AXValue: '40%',
            frame: { x: 16, y: 300, width: 370, height: 30 },
          },
        ],
      },
    ],
    { w: 402, h: 874 },
  );
  const kids = m.root.children!;
  assert.equal(scrollBarOf(kids[0]!), 'vertical');
  assert.equal(scrollBarPages(kids[0]!), 3);
  assert.equal(scrollBarOf(kids[1]!), 'horizontal');
  assert.equal(scrollBarOf(kids[2]!), null);
  assert.equal(
    scrollBarOf({
      ref: 'r',
      role: 'slider',
      name: 'Vertical scroll bar, 2 pages',
      state: { enabled: true },
      bounds: { x: 0, y: 0, w: 1, h: 1 },
    }),
    'vertical',
  );
});
