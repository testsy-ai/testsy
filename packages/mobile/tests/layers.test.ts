// What is on top (brain/layers.ts) and how it feeds the effect check, replay matching and the element list — the lessons
// from mapping the phones' own apps (2026-10-21).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { occludedRefs, statusBarRefs } from '../src/brain/layers.js';
import { treeChanges, describeForModel } from '../src/brain/observe.js';
import { resolveSignature, signatureOf } from '../src/brain/warm.js';
import type { Observation, UiNode } from '../src/surface.js';

const n = (
  ref: string,
  role: UiNode['role'],
  name: string | undefined,
  b: [number, number, number, number],
  extra: Partial<UiNode> = {},
): UiNode => ({
  ref,
  role,
  ...(name !== undefined ? { name } : {}),
  state: { enabled: true },
  bounds: { x: b[0], y: b[1], w: b[2], h: b[3] },
  ...extra,
});
const obs = (children: UiNode[]): Observation => ({
  screenKey: 'k',
  app: { id: 'a', foreground: true },
  viewport: { w: 400, h: 800, scale: 3 },
  keyboardVisible: false,
  tree: n('root', 'other', undefined, [0, 0, 400, 800], { children }),
  capturedAt: '',
});

const list = () =>
  n('list', 'list', undefined, [0, 100, 400, 700], {
    children: [
      n('r1', 'cell', 'Inbox', [0, 100, 400, 60]),
      n('r2', 'cell', 'News', [0, 600, 400, 60]),
    ],
  });
const sheet = () =>
  n('sh', 'other', undefined, [0, 300, 400, 500], {
    attrs: { cls: 'com.google.android.material.bottomsheet.BottomSheetDialog' },
    children: [
      n('s1', 'button', 'News', [20, 560, 360, 60]),
      n('s2', 'button', 'Add', [20, 700, 360, 60]),
    ],
  });
const clock = (t: string) =>
  n('clk', 'text', t, [10, 5, 60, 30], { attrs: { pkg: 'com.android.systemui' } });

test('a sheet covers what is under it; what is above it stays visible; the clock is the status bar', () => {
  const o = obs([clock('4:01'), list(), sheet()]);
  const behind = occludedRefs(o);
  assert.ok(behind.has('r2'), 'the row under the sheet is behind');
  assert.ok(!behind.has('r1'), 'the row above the sheet is not');
  assert.ok(!behind.has('s1'), "the sheet's own button is on top");
  assert.deepEqual([...statusBarRefs(o)], ['clk']);
  assert.match(
    describeForModel(o).elements.find((l) => l.startsWith('r2 '))!,
    /\[behind\]/,
  );
});

test('effect check: the clock ticking is no change; a sheet opening reports what appeared and what it covers', () => {
  assert.equal(treeChanges(obs([clock('4:01'), list()]), obs([clock('4:02'), list()])).none, true);
  const ch = treeChanges(obs([clock('4:01'), list()]), obs([clock('4:02'), list(), sheet()]));
  assert.deepEqual(ch.appeared, ['button "News"', 'button "Add"']);
  assert.equal(ch.covered, 1);
  assert.deepEqual(ch.disappeared, [], 'covered is not gone');
});

test('replay: the same name behind a sheet is not a candidate', () => {
  const cold = obs([list(), sheet()]),
    sig = signatureOf(cold.tree.children![1]!.children![0]!, cold); // the sheet's "News"
  assert.equal(sig.of, 1, 'counted without the covered row');
  const r = resolveSignature(cold, { role: 'button', name: 'News', ordinal: 0, of: 1 });
  assert.equal(r.status, 'unique');
  assert.equal(r.status === 'unique' && r.node.ref, 's1');
  const rows = resolveSignature(cold, { role: 'cell', name: 'News', ordinal: 0, of: 1 });
  assert.equal(rows.status, 'missing', 'the covered row is not found while the sheet is up');
});

test('Android windows (topmost first): a dialog window covers the app window under it', () => {
  const dialog = n('w0', 'other', undefined, [40, 250, 320, 300], {
    attrs: { pkg: 'com.android.permissioncontroller' },
    children: [n('allow', 'button', 'Allow', [60, 480, 120, 50])],
  });
  const app = n('w1', 'other', undefined, [0, 0, 400, 800], {
    attrs: { pkg: 'com.example' },
    children: [
      n('go', 'button', 'Go', [150, 380, 100, 50]),
      n('top', 'button', 'Menu', [0, 40, 80, 50]),
    ],
  });
  const behind = occludedRefs(obs([dialog, app]));
  assert.ok(behind.has('go'));
  assert.ok(!behind.has('top'));
  assert.ok(!behind.has('allow'));
});

test("one window's content frame as the root: its children are side by side, not windows stacked", () => {
  const card = n('card', 'other', undefined, [0, 1824, 1080, 576], {
    id: 'modal-card',
    attrs: { cls: 'android.view.ViewGroup', pkg: 'dev.app' },
  });
  const go = n('go', 'button', 'Continue', [63, 2069, 954, 120], {
    attrs: { cls: 'android.view.ViewGroup', clickable: true, pkg: 'dev.app' },
  });
  const o: Observation = {
    screenKey: 'k',
    app: { id: 'a', foreground: true },
    viewport: { w: 1080, h: 2400, scale: 2.625 },
    keyboardVisible: false,
    capturedAt: '',
    tree: n('r7', 'other', undefined, [0, 0, 1080, 2400], {
      id: 'android:id/content',
      attrs: { cls: 'android.widget.FrameLayout', pkg: 'dev.app' },
      children: [card, go],
    }),
  };
  assert.ok(!occludedRefs(o).has('go'), "the modal's own button is on top");
});

test("Android's keyboard window (Maestro tree: Gboard's keyboard_holder, no package attrs) covers the field under its keys", async () => {
  const { mapInspect } = await import('../src/adapters/maestro/tree.js');
  // a1103 RN Android forms, o13 (abridged): the app's window, then the input method's window; the Search field's centre
  // (y 1545) falls on the keyboard's top row (y 1517).
  const b = (x: number, y: number, w: number, h: number) => `[${x},${y}][${x + w},${y + h}]`;
  const inspect = {
    elements: [
      {
        b: b(0, 0, 1080, 2400),
        cls: 'android.widget.FrameLayout',
        c: [
          {
            b: b(42, 1177, 996, 210),
            cls: 'android.widget.EditText',
            txt: '',
            hint: 'Notes',
            focused: true,
          },
          { b: b(42, 1487, 996, 116), cls: 'android.widget.EditText', txt: '', hint: 'Search' },
        ],
      },
      {
        b: b(0, 63, 1080, 2337),
        cls: 'android.widget.FrameLayout',
        c: [
          {
            b: b(0, 1517, 1080, 757),
            cls: 'android.widget.LinearLayout',
            rid: 'com.google.android.inputmethod.latin:id/keyboard_holder',
            c: [
              {
                b: b(5, 1517, 110, 116),
                cls: 'android.widget.FrameLayout',
                a11y: 'Open features menu',
                clickable: true,
              },
              {
                b: b(5, 2118, 160, 156),
                cls: 'android.widget.FrameLayout',
                a11y: 'Symbol keyboard',
                clickable: true,
              },
            ],
          },
        ],
      },
    ],
  } as never;
  const m = mapInspect(inspect, 'android', { w: 1080, h: 2400 });
  const o: Observation = {
    screenKey: 'k',
    app: { id: 'a', foreground: true },
    viewport: { w: 1080, h: 2400, scale: 2.625 },
    keyboardVisible: true,
    tree: m.root,
    capturedAt: '',
  };
  const all: UiNode[] = [];
  const walk = (x: UiNode) => {
    all.push(x);
    x.children?.forEach(walk);
  };
  walk(m.root);
  const search = all.find((x) => x.name === 'Search')!,
    notes = all.find((x) => x.name === 'Notes')!,
    holder = all.find((x) => x.id?.endsWith('keyboard_holder'))!;
  assert.equal(holder.role, 'keyboard');
  const behind = occludedRefs(o);
  assert.ok(behind.has(search.ref), 'the Search field under the keys is behind');
  assert.ok(!behind.has(notes.ref), 'the Notes field above the keyboard is not');
});
