// The mapper's reading of iOS 17 / 18 Settings (2026-10-30): rows are groups with a text and a "chevron" button (iOS 27
// makes the row a button), switches are CheckBoxes with the switch subrole, and the scroll bar tells a list that cannot
// move. Trees shaped as AXe describes them on those versions (ios-18 General › Keyboard, ios-17 first screen).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mapAxe, type AxeElement } from '../src/adapters/axe/tree.js';
import { targetsOf, iosCannotScroll, iosSidebar } from '../src/device/system-ui.js';
import type { Observation } from '../src/surface.js';

const f = (x: number, y: number, width: number, height: number) => ({ x, y, width, height });
const text = (label: string, id: string | null, y: number): AxeElement =>
  ({
    type: 'StaticText',
    role: 'AXStaticText',
    AXLabel: label,
    AXUniqueId: id ?? undefined,
    frame: f(70, y, 200, 22),
  }) as AxeElement;
const chevron = (y: number): AxeElement =>
  ({ type: 'Button', role: 'AXButton', AXLabel: 'chevron', frame: f(360, y, 9, 14) }) as AxeElement;
const row = (label: string | null, id: string | null, y: number, kids: AxeElement[]): AxeElement =>
  ({
    type: 'Group',
    role: 'AXGroup',
    AXLabel: label ?? undefined,
    AXUniqueId: id ?? undefined,
    frame: f(16, y, 361, 48),
    children: kids,
  }) as AxeElement;
const bar = (pages: number, value: string): AxeElement =>
  ({
    type: 'Slider',
    role: 'AXSlider',
    AXLabel: `Vertical scroll bar, ${pages} page${pages > 1 ? 's' : ''}`,
    AXValue: value,
    frame: f(385, 98, 5, 705),
  }) as AxeElement;
const obs = (kids: AxeElement[]): Observation => {
  const m = mapAxe(
    {
      type: 'Application',
      role: 'AXApplication',
      AXLabel: 'Settings',
      frame: f(0, 0, 393, 852),
      children: kids,
    } as AxeElement,
    { w: 393, h: 852 },
  );
  return {
    app: { id: 'com.apple.Preferences', foreground: true },
    screenKey: 'k',
    viewport: { w: 393, h: 852, scale: 3 },
    keyboardVisible: false,
    tree: m.root,
  } as unknown as Observation;
};

test('iOS 17/18: a group with a text and a chevron is a nav row, named by the group or its text, found by the text id', () => {
  const o = obs([
    row('About', null, 380, [text('About', 'About', 393), chevron(397)]),
    row(null, 'Privacy', 452, [text('Privacy & Security', null, 465), chevron(468)]),
    {
      type: 'Group',
      role: 'AXGroup',
      AXLabel: 'Auto-Correction',
      AXValue: '0',
      frame: f(16, 452, 361, 47),
      children: [
        text('Auto-Correction', 'KeyboardAutocorrection', 465),
        {
          type: 'CheckBox',
          role: 'AXCheckBox',
          subrole: 'AXSwitch',
          AXLabel: 'Auto-Correction',
          AXValue: '0',
          frame: f(310, 460, 51, 31),
        } as AxeElement,
      ],
    } as AxeElement,
  ]);
  const t = targetsOf(o, 'ios', 0);
  assert.deepEqual(
    t.find((x) => x.label === 'About'),
    { label: 'About', id: 'About', kind: 'nav', scroll: 0 },
  );
  assert.deepEqual(
    t.find((x) => x.label === 'Privacy & Security'),
    { label: 'Privacy & Security', id: 'Privacy', kind: 'nav', scroll: 0 },
  );
  assert.equal(t.find((x) => x.label === 'Auto-Correction')?.kind, 'toggle');
  assert.ok(!t.some((x) => x.label === 'chevron'), 'the chevron itself is not a row');
});

test('iOS 26/27: an empty group whose id is a title is a switch row (Siri / Search pages)', () => {
  const o = obs([
    {
      type: 'Group',
      role: 'AXGroup',
      AXUniqueId: 'Show App in Search',
      frame: f(16, 171, 361, 55),
    } as AxeElement,
    {
      type: 'Group',
      role: 'AXGroup',
      AXUniqueId: 'Toolbar',
      frame: f(0, 0, 393, 852),
    } as AxeElement,
  ]);
  assert.deepEqual(targetsOf(o, 'ios', 0), [
    { label: 'Show App in Search', id: 'Show App in Search', kind: 'toggle', scroll: 0 },
  ]);
});

test('iOS: the scroll bar says when a swipe cannot move the list', () => {
  assert.equal(iosCannotScroll(obs([bar(1, '0%')]), 'up'), true, 'one page');
  assert.equal(iosCannotScroll(obs([bar(3, '100%')]), 'up'), true, 'at the end');
  assert.equal(iosCannotScroll(obs([bar(3, '100%')]), 'down'), false);
  assert.equal(iosCannotScroll(obs([bar(3, '0%')]), 'down'), true, 'at the top');
  assert.equal(iosCannotScroll(obs([bar(3, '47%')]), 'up'), false);
  assert.equal(
    iosCannotScroll(obs([text('No bar', null, 200)]), 'up'),
    false,
    'no bar: swiped to find out',
  );
});

test('iosSidebar: an iPad page with labelled rows down its left edge (iPad 17 Settings), not a phone list', () => {
  const node = (ref: string, name: string, x: number, y: number, w: number, h = 48) => ({
    ref,
    role: 'text',
    name,
    bounds: { x, y, w, h },
    state: {},
    children: [],
  });
  const obs = (w: number, h: number, kids: ReturnType<typeof node>[]) =>
    ({
      viewport: { w, h, scale: 2 },
      tree: { ref: 'r0', role: 'other', bounds: { x: 0, y: 0, w, h }, state: {}, children: kids },
    }) as unknown as Observation;
  const side = ['Screen Time', 'General', 'Accessibility', 'Passwords'].map((n, i) =>
    node(`r${i + 1}`, n, 20, 249 + i * 83, 280),
  );
  assert.equal(iosSidebar(obs(820, 1180, [...side, node('r9', 'About', 341, 92, 460)])), true);
  assert.equal(
    iosSidebar(
      obs(
        402,
        874,
        ['Screen Time', 'General', 'Accessibility'].map((n, i) =>
          node(`r${i + 1}`, n, 0, 200 + i * 50, 402),
        ),
      ),
    ),
    false,
    'a phone',
  );
  assert.equal(
    iosSidebar(
      obs(820, 1180, [node('r1', 'About', 341, 92, 460), node('r2', 'Keyboard', 341, 210, 460)]),
    ),
    false,
    'rows on the right only',
  );
});
