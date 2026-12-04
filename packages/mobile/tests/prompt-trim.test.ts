// The device-op list in the control prompt, cut to the request (2026-10-22).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MOBILE_CONTROL_PROMPT, controlPromptFor } from '../src/brain/prompts.js';

test('controlPromptFor: an in-app request gets the core ops only; words bring their ops in', () => {
  const app = controlPromptFor(
    'On the Gestures tab, double tap the card and verify the counter says 2.',
  );
  assert.ok(
    app.length < MOBILE_CONTROL_PROMPT.length - 3000,
    `trimmed by ${MOBILE_CONTROL_PROMPT.length - app.length}`,
  );
  assert.match(app, /background \(home/);
  assert.match(app, /tapNotification \(/);
  assert.match(app, /activate \(/);
  assert.doesNotMatch(app, /stylus \(/);
  assert.doesNotMatch(app, /brightness \(/);
  assert.doesNotMatch(app, /appFiles \(/);
  assert.match(app, /more ops exist for other needs/);
  assert.match(app, /; terminate kills the app/);
  const qs = controlPromptFor(
    'Pull down Quick Settings and turn on Airplane mode, then check the battery level',
  );
  assert.match(qs, /airplane \(/);
  assert.match(qs, /quickSettings \(/);
  assert.match(qs, /battery \(/);
  assert.match(qs, /recipe \(/);
});

test('controlPromptFor: whole words only — "open" is not a pen, "pinch" is not a PIN, a drag is not a split screen', () => {
  const p = controlPromptFor(
    'Open the article, pinch the photo to zoom, then drag the green square between the two grey areas; dismiss any sign-in prompts and check the dialog',
  );
  assert.doesNotMatch(p, /stylus \(/);
  assert.doesNotMatch(p, /screenLock \(/);
  assert.doesNotMatch(p, /splitScreen \(/);
  assert.doesNotMatch(p, /switchApp \(/);
  assert.doesNotMatch(p, /deviceLogs \(/);
  assert.match(p, /addPhoto \(/);
  const words = controlPromptFor(
    'Write with the pen, unlock the phone with the PIN code, then open the device logs and the exported PDF file',
  );
  assert.match(words, /stylus \(/);
  assert.match(words, /screenLock \(/);
  assert.match(words, /deviceLogs \(/);
  assert.match(words, /addFile \(/);
  assert.match(words, /appFiles \(/);
});

test('controlPromptFor: ops the platform cannot do are left out', () => {
  const s =
    'Turn Airplane mode on, go offline, read the clipboard, erase the phone and press volume up';
  const ios = controlPromptFor(s, [], 'ios'),
    android = controlPromptFor(s, [], 'android'),
    any = controlPromptFor(s);
  assert.doesNotMatch(ios, /airplane \(/);
  assert.doesNotMatch(ios, /network \(/);
  assert.match(ios, /volumeUp/);
  assert.match(ios, /clipboardRead \(/);
  assert.match(ios, /erase \(/); // (iOS presses volume through SimulatorKit: qa-simkit)
  assert.match(android, /airplane \(/);
  assert.match(android, /network \(/);
  assert.match(android, /volumeUp/);
  assert.match(android, /clipboardRead \(/);
  assert.doesNotMatch(android, /erase \(/);
  assert.match(any, /airplane \(/);
  assert.match(any, /clipboardRead \(/);
  assert.doesNotMatch(ios, /split screen, stylus/); // the "more ops" examples name only what this phone can do
});
