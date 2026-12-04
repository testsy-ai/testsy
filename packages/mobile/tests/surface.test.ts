import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Action, Observation } from '../src/surface.js';

test('observation schema accepts a minimal tree', () => {
  const obs = Observation.parse({
    screenKey: 'com.example.app/Login#abc',
    app: { id: 'com.example.app', foreground: true, screen: 'Login' },
    viewport: { w: 393, h: 852, scale: 3 },
    keyboardVisible: false,
    tree: {
      ref: 'r0',
      role: 'other',
      state: { enabled: true },
      bounds: { x: 0, y: 0, w: 393, h: 852 },
      children: [
        {
          ref: 'r1',
          role: 'textfield',
          name: 'Email',
          id: 'email',
          state: { enabled: true, focused: true },
          bounds: { x: 16, y: 200, w: 361, h: 44 },
        },
        {
          ref: 'r2',
          role: 'button',
          name: 'Sign in',
          state: { enabled: false },
          bounds: { x: 16, y: 300, w: 361, h: 48 },
        },
      ],
    },
    capturedAt: new Date().toISOString(),
  });
  assert.equal(obs.tree.children?.length, 2);
});

test('action schema rejects unknown kinds and coordinate taps', () => {
  assert.throws(() => Action.parse({ kind: 'tapXY', x: 1, y: 2 }));
  assert.throws(() => Action.parse({ kind: 'tap', x: 1, y: 2 }));
  assert.deepEqual(Action.parse({ kind: 'back' }), { kind: 'back' });
});
