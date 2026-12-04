import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  mapInspect,
  regexLiteral,
  selectorYaml,
  type MaestroInspect,
} from '../src/adapters/maestro/tree.js';
import { Observation, type UiNode } from '../src/surface.js';

const fixture = JSON.parse(
  readFileSync(new URL('./fixtures/maestro-inspect-android.json', import.meta.url), 'utf8'),
) as MaestroInspect;
const viewport = { w: 1080, h: 2400, scale: 2.625 };

function flat(n: UiNode): UiNode[] {
  return [n, ...(n.children ?? []).flatMap(flat)];
}

test('maps roles, names, ids and state from the compact tree', () => {
  const m = mapInspect(fixture, 'android', viewport);
  const nodes = flat(m.root);
  assert.equal(m.count, 9);
  const byName = (name: string) => nodes.find((n) => n.name === name)!;
  assert.equal(byName('Email').role, 'textfield');
  assert.equal(byName('Email').id, 'com.example:id/email');
  assert.equal(byName('Email').state.focused, true);
  const signInButton = nodes.find((n) => n.name === 'Sign in' && n.role === 'button')!;
  assert.equal(signInButton.state.enabled, false);
  assert.equal(byName('Settings').role, 'button');
  assert.equal(nodes.find((n) => n.scrollable)?.role, 'list');
  assert.deepEqual(byName('Product A ($10)').bounds, { x: 0, y: 1000, w: 1080, h: 200 });
});

test('selectors prefer id, disambiguate duplicates with index, escape regex in text', () => {
  const m = mapInspect(fixture, 'android', viewport);
  const nodes = flat(m.root);
  const a = m.selectors.get(nodes.find((n) => n.name === 'Product A ($10)')!.ref)!;
  const b = m.selectors.get(nodes.find((n) => n.name === 'Product B ($12.50)')!.ref)!;
  assert.deepEqual([a.id, a.index], ['com.example:id/row', 0]);
  assert.deepEqual([b.id, b.index], ['com.example:id/row', 1]);
  assert.equal(selectorYaml(b, 'selector'), 'id: "^com\\\\.example:id/row$", index: 1'); // JSON-escaped regex literal
  assert.equal(selectorYaml(b, 'point'), 'point: "540,1300"');
  const title = m.selectors.get(nodes.find((n) => n.name === 'Sign in' && n.role === 'text')!.ref)!;
  assert.equal(title.index, 0, 'two "Sign in" texts → indexed');
  assert.match(
    selectorYaml(title, 'selector'),
    /^point: "\d+,\d+"$/,
    'repeated text is tapped where it was seen',
  );
  assert.equal(regexLiteral('Product A ($10)'), 'Product A \\(\\$10\\)');
});

test('tree hash is stable across runs and the observation validates', () => {
  const a = mapInspect(fixture, 'android', viewport);
  const b = mapInspect(JSON.parse(JSON.stringify(fixture)), 'android', viewport);
  assert.equal(a.treeHash, b.treeHash);
  Observation.parse({
    screenKey: 'x#' + a.treeHash,
    app: { id: 'com.example', foreground: true },
    viewport,
    keyboardVisible: false,
    tree: a.root,
    capturedAt: new Date().toISOString(),
  });
});

test('caretEndPoint: a text field with an icon button over its right end is tapped left of the icon, not on it', async () => {
  const { caretEndPoint } = await import('../src/adapters/maestro/tree.js');
  const st = { enabled: true };
  const field = {
    ref: 'r196',
    role: 'textfield',
    name: 'Find map',
    bounds: { x: 147, y: 63, w: 933, h: 147 },
    state: st,
  } as any;
  const mic = {
    ref: 'r199',
    role: 'button',
    name: 'Voice search',
    bounds: { x: 954, y: 73, w: 126, h: 126 },
    state: st,
  } as any;
  const box = {
    ref: 'r197',
    role: 'other',
    bounds: { x: 943, y: 63, w: 137, h: 147 },
    state: st,
  } as any;
  const p = caretEndPoint(field, [field, box, mic]);
  assert.equal(p.y, 137);
  assert.ok(p.x < 954 && p.x > 613, `left of the mic, right of the centre: ${p.x}`);
  assert.deepEqual(
    caretEndPoint(field, [field, box]),
    { x: 1064, y: 137 },
    'a plain container over the end is not an icon',
  );
  assert.deepEqual(caretEndPoint(field, [field]), { x: 1064, y: 137 });
  const wide = {
    ref: 'r9',
    role: 'button',
    name: 'Search',
    bounds: { x: 147, y: 63, w: 933, h: 147 },
    state: st,
  } as any;
  assert.deepEqual(
    caretEndPoint(field, [field, wide]),
    { x: 1064, y: 137 },
    'an element as wide as the field is a sibling layer, not an end icon',
  );
});

test('freeBand / pointOnly: a field node that also holds a button (Flutter card) is tapped in its free band, by point', async () => {
  const { freeBand, caretEndPoint, selectorYaml } = await import('../src/adapters/maestro/tree.js');
  const st = { enabled: true };
  const field = {
    ref: 'r46',
    role: 'textfield',
    name: 'Nickname',
    bounds: { x: 42, y: 1092, w: 996, h: 410 },
    state: st,
  } as any;
  const save = {
    ref: 'r47',
    role: 'button',
    name: 'Save nickname',
    bounds: { x: 95, y: 1323, w: 378, h: 126 },
    state: st,
  } as any;
  const y = freeBand(field, [field, save]);
  assert.equal(y, Math.round((1092 + 1323) / 2), 'the band above the button');
  assert.equal(caretEndPoint(field, [field, save], y!).y, y);
  const mic = {
    ref: 'r9',
    role: 'button',
    name: 'Voice search',
    bounds: { x: 954, y: 1100, w: 80, h: 80 },
    state: st,
  } as any;
  assert.equal(
    freeBand(field, [field, mic]),
    null,
    'an icon-sized end button is not a stacked control',
  );
  assert.equal(freeBand(field, [field]), null);
  assert.equal(
    selectorYaml({ text: 'Nickname', point: '540,1207', pointOnly: true }, 'selector'),
    'point: "540,1207"',
  );
  assert.equal(
    selectorYaml({ text: 'Nickname', point: '540,1207' }, 'selector'),
    'text: "^Nickname$"',
  );
});
