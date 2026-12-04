import { test } from 'node:test';
import assert from 'node:assert/strict';
import { offScreen } from '../src/brain/engine.js';
import { parseSimkit } from '../src/device/simkit.js';
import { notificationsPromptAllow } from '../src/device/hardware.js';

const vp = { w: 402, h: 874 };
test('a list row below the bottom edge is off the screen; a tab bar at the bottom is not', () => {
  assert.equal(offScreen({ x: 16, y: 1257, w: 370, h: 55 }, vp), true);
  assert.equal(offScreen({ x: 16, y: 821, w: 370, h: 55 }, vp), false);
  assert.equal(offScreen({ x: 0, y: 790, w: 402, h: 84 }, vp), false);
  assert.equal(offScreen({ x: 420, y: 300, w: 300, h: 200 }, vp), true);
  assert.equal(offScreen({ x: 0, y: 0, w: 0, h: 0 }, vp), false);
});

test('qa-simkit answers', () => {
  assert.deepEqual(
    parseSimkit('{"label":"QA LAB, now, LogCard","ok":true,"actions":["AXPress"],"tried":1}\n'),
    { label: 'QA LAB, now, LogCard', ok: true, actions: ['AXPress'], tried: 1 } as never,
  );
  assert.equal(parseSimkit('').ok, false);
  assert.equal(
    parseSimkit('{"ok":false,"error":"nothing at that point"}').error,
    'nothing at that point',
  );
});

test('the Allow button of the notifications prompt', () => {
  const els = [
    { type: 'StaticText', AXLabel: '“QA Lab” Would Like to Send You Notifications' },
    { type: 'Button', AXLabel: 'Don’t Allow', frame: { x: 60, y: 500, width: 140, height: 44 } },
    { type: 'Button', AXLabel: 'Allow', frame: { x: 200, y: 500, width: 140, height: 44 } },
  ];
  assert.deepEqual(notificationsPromptAllow(els as never), { x: 270, y: 522 });
  assert.equal(
    notificationsPromptAllow([
      { type: 'Button', AXLabel: 'Allow', frame: { x: 0, y: 0, width: 10, height: 10 } },
    ] as never),
    null,
  );
});

test('model and ledger refusals are limits; device errors that say "capture" or "File Provider" are not', async () => {
  const { MODEL_LIMIT } = await import('../src/brain/engine.js');
  for (const m of [
    'Run model-call limit reached',
    'Run budget would be exceeded',
    'Invalid ledger; refusing paid calls.',
    'Unknown model pricing; paid calls paused',
    'Model returned invalid JSON; no action executed',
    'OpenAI 429: rate limited',
  ])
    assert.match(m, MODEL_LIMIT, m);
  for (const m of [
    'screencap failed: device offline',
    'capture failed',
    'File Provider storage not found',
    'content provider query failed',
    'TransformModel crashed',
  ])
    assert.doesNotMatch(m, MODEL_LIMIT, m);
});
