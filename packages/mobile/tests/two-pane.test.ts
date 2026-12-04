// Android two-pane (tablet Settings from 12L): the first screen's list stays on the left beside every page. A page read
// without it (pageOf) has only its own rows (2026-10-31: the tablet mapper took the list's rows as each page's and mapped
// whole sections again from inside other sections). Phones and single-pane screens are unchanged.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pageOf, sideList, targetsOf } from '../src/device/system-ui.js';
import type { Observation, UiNode } from '../src/surface.js';

let n = 0;
const node = (o: Partial<UiNode> & { bounds: UiNode['bounds'] }): UiNode =>
  ({ ref: `r${++n}`, role: 'other', children: [], ...o }) as UiNode;
const row = (name: string, x: number, y: number, w: number) =>
  node({ role: 'cell', name, bounds: { x, y, w, h: 60 }, attrs: { clickable: 'true' } });
const obs = (w: number, h: number, kids: UiNode[]): Observation =>
  ({
    app: { id: 'com.android.settings', foreground: true },
    screenKey: 'k',
    viewport: { w, h, scale: 2 },
    keyboardVisible: false,
    tree: node({ bounds: { x: 0, y: 0, w, h }, children: kids }),
  }) as unknown as Observation;

test('two-pane: the page is read without the list beside it', () => {
  const left = node({
    scrollable: true,
    bounds: { x: 0, y: 80, w: 400, h: 720 },
    children: ['Network & internet', 'Apps', 'Display', 'System'].map((l, i) =>
      row(l, 0, 100 + i * 70, 400),
    ),
  });
  const right = node({
    scrollable: true,
    bounds: { x: 410, y: 80, w: 870, h: 720 },
    children: ['Date & time', 'Gestures', 'Keyboard'].map((l, i) => row(l, 420, 100 + i * 70, 840)),
  });
  const o = obs(1280, 800, [left, right]);
  assert.ok(sideList(o));
  assert.deepEqual(
    targetsOf(pageOf(o), 'android', 0)
      .map((t) => t.label)
      .sort(),
    ['Date & time', 'Gestures', 'Keyboard'],
  );
  assert.equal(targetsOf(o, 'android', 0).length, 7, 'the whole screen still has both');
});

test('a phone list (full width) is no side list: unchanged', () => {
  const list = node({
    scrollable: true,
    bounds: { x: 0, y: 80, w: 412, h: 800 },
    children: ['Network & internet', 'Apps'].map((l, i) => row(l, 0, 100 + i * 70, 412)),
  });
  const o = obs(412, 915, [list]);
  assert.equal(sideList(o), undefined);
  assert.equal(pageOf(o), o);
});

test('findRow on a two-pane screen takes the page row over the list row of the same name', async () => {
  const { findRow } = await import('../src/device/system-ui.js');
  const left = node({
    scrollable: true,
    bounds: { x: 0, y: 80, w: 400, h: 720 },
    children: ['Apps', 'Notifications', 'Display'].map((l, i) => row(l, 0, 300 + i * 70, 400)),
  });
  const right = node({
    scrollable: true,
    bounds: { x: 410, y: 80, w: 870, h: 720 },
    children: ['See all apps', 'Notifications', 'Default apps'].map((l, i) =>
      row(l, 420, 300 + i * 70, 840),
    ),
  });
  const o = obs(1280, 800, [left, right]);
  const s = { platform: 'android', observe: async () => o } as never;
  const f = await findRow(s, { label: 'Notifications' }, 0, o);
  assert.ok(f && f.node.bounds.x >= 410, 'the page row');
  const g = await findRow(s, { label: 'Display' }, 0, o);
  assert.ok(g && g.node.bounds.x === 0, 'a list row is still found');
});
