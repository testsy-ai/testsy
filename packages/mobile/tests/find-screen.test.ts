// findScreen (navigate): a Settings page is found only by every word of the request (2026-10-28: "notification history"
// on Android 10, which has none, opened Notification vibration). Recipes pick their steps by the phone's version.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const dir = mkdtempSync(path.join(tmpdir(), 'qa-packs-'));
const screen = (title: string, labels: string[] = []) => ({
  title,
  path: [{ label: title }],
  targets: labels.map((label) => ({ label, kind: 'nav' })),
  done: true,
});
mkdirSync(path.join(dir, 'android-29-phone', 'ui-map'), { recursive: true });
mkdirSync(path.join(dir, 'android-35-phone', 'ui-map'), { recursive: true });
writeFileSync(
  path.join(dir, 'android-29-phone', 'ui-map', 'com.android.settings.json'),
  JSON.stringify({
    screens: {
      '/ › Accessibility › Vibration & haptic strength › Notification vibration':
        screen('Notification vibration'),
      '/ › Notifications': screen('Notifications', ['Notification history']),
    },
  }),
);
writeFileSync(
  path.join(dir, 'android-35-phone', 'ui-map', 'com.android.settings.json'),
  JSON.stringify({
    screens: { '/ › Notifications › Notification history': screen('Notification history') },
  }),
);
writeFileSync(
  path.join(dir, 'recipes.json'),
  JSON.stringify({
    recipes: [
      {
        id: 'x.ui',
        platform: 'android',
        intent: 'x',
        steps: [{ open: 'a' }],
        variants: [{ apis: [29, 30], steps: [{ open: 'b' }], labels: { "Don't allow": 'Deny' } }],
      },
    ],
  }),
);
process.env.QA_PACKS_DIR = dir;
const { findScreen, recipes, recipeFor } = await import('../src/device/recipes.js');

test("a page with only one of the request's words is not the page asked for", () => {
  assert.deepEqual(
    findScreen('notification history', 'android-35-phone', 'com.android.settings').map(
      (h) => h.key,
    ),
    ['/ › Notifications › Notification history'],
  );
  // Android 10 here: a row with both words counts (via), the page with one word does not
  const h = findScreen('notification history', 'android-29-phone', 'com.android.settings');
  assert.deepEqual(
    h.map((x) => [x.key, x.via]),
    [['/ › Notifications', 'Notification history']],
  );
  assert.equal(
    findScreen('vibration history', 'android-29-phone', 'com.android.settings').length,
    0,
  );
});

test("a recipe takes the steps and labels of the phone's version", () => {
  const r = recipes('android').find((x) => x.id === 'x.ui')!;
  assert.deepEqual(recipeFor(r, 29), { steps: [{ open: 'b' }], labels: { "Don't allow": 'Deny' } });
  assert.deepEqual(recipeFor(r, 35), { steps: [{ open: 'a' }], labels: {} });
  assert.deepEqual(recipeFor(r, null).steps, [{ open: 'a' }]);
});
