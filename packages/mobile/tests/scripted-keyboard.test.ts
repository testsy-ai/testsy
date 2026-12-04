// A scripted step whose target is under the keyboard closes the keyboard first: hasFocusedField says when it is up.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hasFocusedField } from '../src/run/scripted.js';
import type { UiNode } from '../src/surface.js';

const node = (role: string, focused = false, children: UiNode[] = []): UiNode =>
  ({
    ref: 'r',
    role,
    state: { enabled: true, ...(focused ? { focused: true } : {}) },
    bounds: { x: 0, y: 0, w: 1, h: 1 },
    children,
  }) as UiNode;

test('hasFocusedField: a focused text field anywhere in the tree; a focused button is not one', () => {
  assert.equal(
    hasFocusedField(node('other', false, [node('scroll', false, [node('textfield', true)])])),
    true,
  );
  assert.equal(
    hasFocusedField(node('other', false, [node('textfield'), node('button', true)])),
    false,
  );
});
