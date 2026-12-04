import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  ScreenIndex,
  containment,
  matchScore,
  screenParts,
  similarity,
} from '../src/brain/screen.js';
import { mapUiautomator } from '../src/adapters/adb/tree.js';
import { mapInspect, type MaestroInspect } from '../src/adapters/maestro/tree.js';
import type { Observation } from '../src/surface.js';

const obsOf = (tree: Observation['tree']): Observation => ({
  screenKey: 'k',
  app: { id: 'com.example', foreground: true },
  viewport: { w: 1080, h: 2400, scale: 2.625 },
  keyboardVisible: false,
  tree,
  capturedAt: '',
});

test('screen parts ignore the keyboard, system ids and content-derived ids; keep developer ids and static labels', () => {
  const xml = readFileSync(new URL('./fixtures/uiautomator-dump.xml', import.meta.url), 'utf8');
  const parts = screenParts(obsOf(mapUiautomator(xml, { w: 1080, h: 2400 }).root));
  assert.ok(parts.has('textfield#com.example:id/email'));
  assert.ok(parts.has('securefield#com.example:id/password'));
  assert.ok(![...parts].some((p) => p.includes('inputmethod') || p.includes('keyboard_area')));
  assert.ok(parts.has('button:Sign & go'), 'short ampersand labels are static controls');
  assert.ok(
    ![...parts].some((p) => p.includes('a@b.c')),
    'field values never enter the fingerprint',
  );
});

test('same screen with different content matches; a different screen does not', () => {
  const fixture = JSON.parse(
    readFileSync(new URL('./fixtures/maestro-inspect-android.json', import.meta.url), 'utf8'),
  ) as MaestroInspect;
  const a = obsOf(mapInspect(fixture, 'android', { w: 1080, h: 2400 }).root);
  const changed = JSON.parse(JSON.stringify(fixture)) as MaestroInspect;
  changed.elements[0]!.c![4]!.c![0]!.txt = 'Product Z ($99)';
  changed.elements[0]!.c![0]!.txt = 'Sign in'; // list content changes
  const b = obsOf(mapInspect(changed, 'android', { w: 1080, h: 2400 }).root);
  assert.ok(similarity(screenParts(a), screenParts(b)) >= 0.8);
  const other = obsOf({
    ref: 'root',
    role: 'other',
    state: { enabled: true },
    bounds: { x: 0, y: 0, w: 1, h: 1 },
    children: [
      {
        ref: 'r1',
        role: 'button',
        name: 'Place order',
        id: 'com.example:id/place',
        state: { enabled: true },
        bounds: { x: 0, y: 0, w: 1, h: 1 },
      },
    ],
  });
  const idx = new ScreenIndex();
  const first = idx.assign(a, 'o1');
  const second = idx.assign(b, 'o2');
  const third = idx.assign(other, 'o3');
  assert.equal(first.template.id, 's1');
  assert.equal(second.template.id, 's1');
  assert.equal(second.isNew, false);
  assert.equal(third.template.id, 's2');
  idx.name('s1', 'Sign in');
  assert.deepEqual(idx.summary()[0]!.names, ['Sign in']);
});

test('a scrolled or keyboard-shortened view joins its screen; a small generic dialog does not', () => {
  const full = new Set(Array.from({ length: 30 }, (_, i) => `text#com.app:id/row_${i}`));
  const scrolled = new Set([...full].slice(0, 12));
  assert.ok(similarity(full, scrolled) < 0.8);
  assert.equal(containment(full, scrolled), 1);
  assert.ok(matchScore(full, scrolled) >= 0.8);
  const dialog = new Set(['button:OK', 'button:Cancel', 'text#com.app:id/row_1']);
  assert.ok(matchScore(full, dialog) < 0.8, 'fewer than 8 parts never match by containment');
  const mostly = new Set([
    ...[...full].slice(0, 9),
    'button:Delete',
    'button:Duplicate',
    'button:Share',
  ]);
  assert.ok(matchScore(full, mostly) < 0.8, '75 % contained is a different screen');
});

test('over the element cap, actionable and focused elements are never dropped', async () => {
  const { elementLines } = await import('../src/brain/observe.js');
  const kids = Array.from({ length: 200 }, (_, i) => ({
    ref: `d${i}`,
    role: 'text' as const,
    name: `span ${i}`,
    state: { enabled: true },
    bounds: { x: 0, y: i, w: 10, h: 1 },
  }));
  kids.push({
    ref: 'field',
    role: 'textfield' as any,
    name: 'Body',
    state: { enabled: true, focused: true } as any,
    bounds: { x: 0, y: 300, w: 10, h: 10 },
  });
  const lines = elementLines(
    obsOf({
      ref: 'root',
      role: 'other',
      state: { enabled: true },
      bounds: { x: 0, y: 0, w: 1, h: 1 },
      children: kids as any,
    }),
    160,
  );
  assert.equal(lines.length, 160);
  assert.ok(lines.some((l) => l.ref === 'field'));
});
