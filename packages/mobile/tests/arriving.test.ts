import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ARRIVING_MS, holdVerdictMs, stillArriving } from '../src/brain/arriving.js';
import type { UiNode } from '../src/surface.js';

const n = (role: string, name?: string, extra: Partial<UiNode> = {}): UiNode =>
  ({
    ref: `r${Math.random()}`,
    role: role as UiNode['role'],
    name,
    state: { enabled: true },
    bounds: { x: 0, y: 0, w: 10, h: 10 },
    ...extra,
  }) as UiNode;
const root = (...children: UiNode[]): UiNode => ({ ...n('other'), ref: 'root', children });

test('a verdict is held on a loading screen for up to 30 s after the last action, never on a full screen', () => {
  const spinnerOnly = root(n('button', 'DEV')); // the sign-in spinner the tree cannot see (j_mwct42nl2f43350664)
  const progress = root(
    n('text', 'Orders'),
    n('text', 'Today'),
    n('text', 'Totals'),
    n('other', undefined, { id: 'com.app:id/progress_bar' }),
  );
  const full = root(
    n('text', 'Welcome back'),
    n('button', 'Bid'),
    n('button', 'Sell'),
    n('text', 'tempbuyy'),
  );
  // As Android lists it (j_mwd0adopeb5a585bdd): the status bar's clock, signal and battery in the same tree, and the
  // development build's floating DEV button as a button holding a text - passed "signed in" on this screen.
  const bar = (name: string, i: number) =>
    n('text', name, {
      id: 'com.android.systemui:id/x',
      bounds: { x: i * 100, y: 10, w: 90, h: 60 },
    });
  const dev = {
    ...n('button', 'DEV', { bounds: { x: 60, y: 1990, w: 120, h: 60 } }),
    children: [n('text', 'DEV', { bounds: { x: 65, y: 1994, w: 106, h: 51 } })],
  } as UiNode;
  const android = {
    ...root(
      {
        ...n('other', undefined, { id: 'com.android.systemui:id/status_bar' }),
        children: [
          bar('10:48', 0),
          bar('T-Mobile, one bar.', 1),
          bar('Battery charging, 100 percent.', 2),
          bar('5G', 3),
        ],
      } as UiNode,
      dev,
    ),
    bounds: { x: 0, y: 0, w: 1080, h: 2400 },
  } as UiNode;
  assert.equal(stillArriving(android), true);
  assert.equal(stillArriving(spinnerOnly), true);
  assert.equal(stillArriving(progress), true);
  assert.equal(stillArriving(full), false);
  assert.equal(holdVerdictMs(spinnerOnly, 7_000), 4_000);
  assert.equal(holdVerdictMs(spinnerOnly, ARRIVING_MS - 1_000), 1_000);
  assert.equal(
    holdVerdictMs(spinnerOnly, ARRIVING_MS),
    0,
    'after 30 s the verdict is taken as asked: a screen that stays empty is a finding',
  );
  assert.equal(holdVerdictMs(spinnerOnly, 11_000, 1), 8_000);
  assert.equal(holdVerdictMs(spinnerOnly, 19_000, 2), 11_000);
  assert.equal(holdVerdictMs(spinnerOnly, 20_000, 3), 0, 'three holds at most');
  assert.equal(holdVerdictMs(full, 2_000), 0);
  assert.equal(holdVerdictMs(spinnerOnly, Infinity), 0, 'no action yet');
});

test("waiting stage: the controller's own reading, content still coming in, and an early negative reading each hold the verdict", async () => {
  const { waitingReason, EARLY_NEGATIVE_MS } = await import('../src/brain/arriving.js');
  // A full screen with a spinner inside the pressed button: nothing in the tree says so (j_mwct42nl2f43350664 step-05-after).
  const form = root(
    n('text', 'Login with your account'),
    n('textfield', 'Email', { value: 'tempbuyy' }),
    n('textfield', 'Password'),
    n('button', undefined),
    n('text', 'Create Account Now!'),
  );
  assert.equal(waitingReason(form, 3_000, 0), null);
  assert.match(
    waitingReason(form, 3_000, 0, { effect: 'loading' })!,
    /you read it as still loading/,
  );
  assert.match(
    waitingReason(form, 12_000, 1, { changedSinceLastLook: true })!,
    /content is still coming in/,
  );
  assert.match(waitingReason(form, 3_000, 0, { effect: 'unexpected' })!, /slow is not failed/);
  assert.equal(
    waitingReason(form, 3_000, 1, { effect: 'unexpected' }),
    null,
    'one more look, once',
  );
  assert.equal(waitingReason(form, EARLY_NEGATIVE_MS, 0, { effect: 'not-observed' }), null);
  assert.equal(
    waitingReason(form, 3_000, 0, { effect: 'confirmed' }),
    null,
    'a result that is there is taken at once',
  );
  assert.equal(
    waitingReason(form, ARRIVING_MS, 0, { effect: 'loading' }),
    null,
    'never later than 30 s after the action',
  );
  assert.equal(holdVerdictMs(form, 3_000, 0, { effect: 'loading' }), 4_000);
});
