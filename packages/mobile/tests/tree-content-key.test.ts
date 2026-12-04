import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { treeContentKey } from '../src/brain/observe.js';
import type { Observation } from '../src/surface.js';

const fx = JSON.parse(
  readFileSync(
    path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures/expo-sheet-loading.json'),
    'utf8',
  ),
) as { before: Observation; after: Observation };

test('a sheet still loading adds only empty full-screen containers: the content key is unchanged', () => {
  // bench gate-1028b-again expo calendar-browser: Add to calendar → two empty "Toolbar" groups over the app.
  assert.equal(treeContentKey(fx.after), treeContentKey(fx.before));
});

test('a new label or a moved element changes the content key', () => {
  const moved = structuredClone(fx.after);
  moved.tree.children![1]!.bounds.y += 40;
  assert.notEqual(treeContentKey(moved), treeContentKey(fx.before));
  const named = structuredClone(fx.after);
  named.tree.children!.push({
    ref: 'r9',
    role: 'text',
    name: 'New Event',
    bounds: { x: 150, y: 80, w: 100, h: 22 },
  } as never);
  assert.notEqual(treeContentKey(named), treeContentKey(fx.before));
});
