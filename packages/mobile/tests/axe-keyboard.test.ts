// iOS 26+ lists the software keyboard without a Keyboard element (its keys sit in a group "UIKeyboardLayoutStar Preview"),
// and a dismissed keyboard stays in the tree below the screen (gate-1028b flutter-ios-choices o39 / o44).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mapAxe } from '../src/adapters/axe/tree.js';

const vp = { w: 402, h: 874 };
const key = (id: string, x: number, y: number) => ({
  type: 'Button',
  AXLabel: id,
  AXUniqueId: id,
  frame: { x, y, width: 40, height: 54 },
  children: [],
});
const app = (keyboardY: number) => [
  {
    type: 'Application',
    AXLabel: 'QA Lab',
    frame: { x: 0, y: 0, width: 402, height: 874 },
    children: [
      {
        type: 'TextField',
        AXLabel: 'Search places',
        frame: { x: 20, y: 140, width: 360, height: 44 },
        children: [],
      },
      {
        type: 'Group',
        AXUniqueId: 'UIKeyboardLayoutStar Preview',
        frame: { x: 0, y: keyboardY, width: 402, height: 226 },
        children: [
          key('q', 5, keyboardY + 7),
          key('shift', 5, keyboardY + 115),
          key('delete', 348, keyboardY + 115),
          key('space', 103, keyboardY + 169),
        ],
      },
    ],
  },
];

test('iOS 27 keyboard keys on the screen: keyboard visible', () => {
  assert.equal(mapAxe(app(590) as never, vp).keyboardVisible, true);
});
test('a dismissed keyboard left below the screen: not visible', () => {
  assert.equal(mapAxe(app(898) as never, vp).keyboardVisible, false);
});
test('no keyboard at all: not visible; a Keyboard element: visible', () => {
  const none = [
    {
      type: 'Application',
      AXLabel: 'QA Lab',
      frame: { x: 0, y: 0, width: 402, height: 874 },
      children: [
        {
          type: 'Button',
          AXLabel: 'Save',
          AXUniqueId: 'save',
          frame: { x: 20, y: 300, width: 80, height: 44 },
          children: [],
        },
      ],
    },
  ];
  assert.equal(mapAxe(none as never, vp).keyboardVisible, false);
  const old = [
    {
      ...none[0],
      children: [
        {
          type: 'Keyboard',
          frame: { x: 0, y: 600, width: 402, height: 274 },
          children: [key('a', 10, 620)],
        },
      ],
    },
  ];
  assert.equal(mapAxe(old as never, vp).keyboardVisible, true);
});
