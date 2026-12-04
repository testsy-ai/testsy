// Device-test locators find elements as e2e's and Playwright's do: test ids with or without the Android package, roles
// by e2e's names, text and labels loose unless exact; a locator over a fake surface waits, taps and fills.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MobileScreen, idMatches, queryMatches, textMatches } from '../src/project/screen.js';
import { isDeviceId } from '../src/project/runner.js';
import type { Action, Observation, Surface, UiNode } from '../src/surface.js';

const node = (o: Partial<UiNode> & { ref: string; role: UiNode['role'] }): UiNode => ({
  state: { enabled: true },
  bounds: { x: 10, y: 10, w: 100, h: 40 },
  ...o,
});

test('ids, roles, text and labels match as in e2e and Playwright', () => {
  assert.ok(idMatches('dev.e2e.benchmark:id/login-button', 'login-button'));
  assert.ok(idMatches('login-button', 'login-button'));
  assert.ok(!idMatches('login-button-2', 'login-button'));
  assert.ok(textMatches('  Logged in   successfully ', 'logged in successfully'));
  assert.ok(!textMatches('Logged in', 'Logged in successfully'));
  assert.ok(!textMatches('Logged in!', 'Logged in', true));
  assert.ok(
    queryMatches({ by: 'role', role: 'textbox' }, node({ ref: 'r1', role: 'securefield' })),
  );
  assert.ok(
    queryMatches(
      { by: 'role', role: 'button', name: /^confirm$/i },
      node({ ref: 'r1', role: 'button', name: 'CONFIRM' }),
    ),
  );
  assert.ok(
    !queryMatches(
      { by: 'text', text: 'abc' },
      node({ ref: 'r1', role: 'textfield', value: 'abc' }),
    ),
    'getByText skips text fields',
  );
  assert.ok(
    queryMatches(
      { by: 'label', label: 'Login Form. ', exact: false },
      node({ ref: 'r1', role: 'button', name: 'Login Form. Fill credentials' }),
    ),
  );
});

test('device ids and names', () => {
  assert.ok(isDeviceId('emulator-5554'));
  assert.ok(isDeviceId('989DEAA4-C6DA-44BA-85F7-9A670EDEFD25'));
  assert.ok(isDeviceId('192.168.1.20:5555'));
  assert.ok(!isDeviceId('Medium_Phone_API_35'));
  assert.ok(!isDeviceId('iPhone 17 Pro'));
});

test('a locator waits for its element, refuses an ambiguous one, taps and fills', async () => {
  let screen = 0;
  const acts: Action[] = [];
  const trees: UiNode[][] = [
    [],
    [
      node({ ref: 'r1', role: 'textfield', id: 'email', value: 'old' }),
      node({ ref: 'r2', role: 'button', name: 'Go', id: 'go' }),
      node({ ref: 'r3', role: 'button', name: 'Go', id: 'go2' }),
    ],
  ];
  const surface = {
    observe: async (): Promise<Observation> => ({
      screenKey: 's',
      app: { id: 'a', foreground: true },
      viewport: { w: 400, h: 800, scale: 1 },
      keyboardVisible: false,
      capturedAt: '',
      tree: {
        ref: 'root',
        role: 'other',
        state: { enabled: true },
        bounds: { x: 0, y: 0, w: 400, h: 800 },
        children: trees[Math.min(screen++, 1)]!,
      },
    }),
    act: async (a: Action) => {
      acts.push(a);
      return { applied: true, error: null } as never;
    },
  } as unknown as Surface;
  const s = new MobileScreen({ surface: () => surface, actionTimeout: 2000, log: () => undefined });
  await s.getByTestId('email').fill('new@example.com');
  assert.deepEqual(
    acts.map((a) => a.kind),
    ['clear', 'type'],
  );
  await assert.rejects(s.getByRole('button', 'Go').tap(), /matches 2 elements/);
  await s.getByRole('button', 'Go').first().tap();
  assert.deepEqual(acts[acts.length - 1], { kind: 'tap', ref: 'r2' });
  assert.equal(await s.getByText('nothing here').isVisible(), false);
});
