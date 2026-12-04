import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mapAxe } from '../src/adapters/axe/tree.js';
import { mapUiautomator, parseUiautomatorXml } from '../src/adapters/adb/tree.js';
import { adbText } from '../src/adapters/adb/surface.js';
import { Observation, type UiNode } from '../src/surface.js';

const flat = (n: UiNode): UiNode[] => [n, ...(n.children ?? []).flatMap(flat)];
const vp = { w: 393, h: 852, scale: 3 };

test('axe describe-ui → UiNode: roles, ids, values, disabled, keyboard, groups collapsed', () => {
  const m = mapAxe(
    JSON.parse(readFileSync(new URL('./fixtures/axe-describe-ui.json', import.meta.url), 'utf8')),
    vp,
  );
  const nodes = flat(m.root);
  assert.equal(m.keyboardVisible, true);
  const email = nodes.find((n) => n.id === 'email')!;
  assert.equal(email.role, 'textfield');
  assert.equal(email.name, 'Email');
  assert.equal(email.value, 'a@b.c');
  assert.equal(nodes.find((n) => n.id === 'password')!.role, 'securefield');
  assert.equal(
    nodes.find((n) => n.name === 'Sign in' && n.role === 'button')!.state.enabled,
    false,
  );
  assert.ok(!nodes.some((n) => n.bounds.w === 0), 'zero-size nodes dropped');
  assert.ok(!nodes.some((n) => n.attrs?.type === 'Group'), 'unlabeled groups collapsed');
  Observation.parse({
    screenKey: 'x',
    app: { id: 'a', foreground: true },
    viewport: vp,
    keyboardVisible: true,
    tree: m.root,
    capturedAt: new Date().toISOString(),
  });
});

test('uiautomator dump → UiNode: nesting, entities, password, keyboard package, foreground pkg', () => {
  const xml = readFileSync(new URL('./fixtures/uiautomator-dump.xml', import.meta.url), 'utf8');
  const roots = parseUiautomatorXml(xml);
  assert.equal(roots.length, 2);
  assert.equal(roots[0]!.children.length, 5);
  const m = mapUiautomator(xml, { w: 1080, h: 2400 });
  const nodes = flat(m.root);
  assert.equal(m.pkg, 'com.example');
  assert.equal(m.keyboardVisible, true);
  const email = nodes.find((n) => n.id === 'com.example:id/email')!;
  assert.equal(email.role, 'textfield');
  assert.equal(email.name, 'Email');
  assert.equal(email.value, 'a@b.c');
  assert.equal(email.state.focused, true);
  assert.equal(nodes.find((n) => n.id === 'com.example:id/password')!.role, 'securefield');
  const btn = nodes.find((n) => n.name === 'Sign & go')!;
  assert.equal(btn.role, 'button');
  assert.equal(btn.state.enabled, false);
  assert.deepEqual(btn.bounds, { x: 48, y: 800, w: 984, h: 140 });
  assert.ok(!nodes.some((n) => n.bounds.w === 0));
});

test('adb input text escaping', () => {
  assert.equal(adbText('hello world'), 'hello%sworld');
  assert.equal(adbText('a&b "c"'), 'a\\&b%s\\"c\\"');
});

test('android: visible text is the name, identifier-like content-desc becomes the id', () => {
  const xml = `<?xml version='1.0'?><hierarchy><node text="Subtotal: $20.00" resource-id="" class="android.widget.TextView" package="p" content-desc="qa_cart_subtotal" clickable="false" enabled="true" focused="false" scrollable="false" password="false" selected="false" checked="false" bounds="[0,0][100,50]" /><node text="" resource-id="" class="android.widget.ImageButton" package="p" content-desc="Open cart" clickable="true" enabled="true" focused="false" scrollable="false" password="false" selected="false" checked="false" bounds="[0,60][100,110]" /></hierarchy>`;
  const nodes = flat(mapUiautomator(xml, { w: 100, h: 200 }).root);
  const sub = nodes.find((n) => n.id === 'qa_cart_subtotal')!;
  assert.equal(sub.name, 'Subtotal: $20.00');
  const btn = nodes.find((n) => n.role === 'button')!;
  assert.equal(btn.name, 'Open cart');
  assert.equal(btn.id, undefined);
});

import { roleOf } from '../src/adapters/axe/tree.js';
test('axe: a picker wheel (adjustable, row index value, tall) is a picker; a slider stays a slider', () => {
  assert.equal(
    roleOf({ type: 'Slider', AXValue: 1, frame: { x: 16, y: 78, width: 370, height: 120 } }),
    'picker',
  );
  assert.equal(
    roleOf({ type: 'Slider', AXValue: '50%', frame: { x: 16, y: 200, width: 300, height: 31 } }),
    'slider',
  );
});
