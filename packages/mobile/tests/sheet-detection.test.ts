import { test } from 'node:test';
import assert from 'node:assert/strict';
import { APP_HELPER_PROCESS } from '../src/adapters/axe/surface.js';

test('a WebKit content/networking/GPU process or an app extension at the centre is the app, not a system sheet', () => {
  for (const p of [
    'com.apple.WebKit.WebContent',
    'com.apple.WebKit.Networking',
    'com.apple.WebKit.GPU',
    'GestureLabPhotoEdit.appex',
  ])
    assert.ok(APP_HELPER_PROCESS.test(p), p);
});
test('system sheet hosts stay sheets', () => {
  for (const p of [
    'EventKitUIService',
    'ShareSheet',
    'MailCompositionService',
    'ContactsUI',
    'PhotosUIService',
    'SpringBoard',
    'Wikipedia',
  ])
    assert.equal(APP_HELPER_PROCESS.test(p), false, p);
});
