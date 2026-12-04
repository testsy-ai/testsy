import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseResumedTask } from '../src/device/android.js';

const dump = (top: string) => `
  * Task{6b12674 #10 type=standard A=10207:com.example.qalab.android U=0 visible=true visibleRequested=true mode=fullscreen translucent=false sz=2}
    topResumedActivity=ActivityRecord{7c4e47 u0 ${top} t10}
  * Task{ecf8755 #1 type=home U=0 visible=false visibleRequested=false mode=fullscreen translucent=true sz=1}
`;

test('a Custom Tab inside the app task: another package, the app as affinity', () => {
  assert.deepEqual(
    parseResumedTask(
      dump('com.android.chrome/org.chromium.chrome.browser.customtabs.CustomTabActivity'),
    ),
    { pkg: 'com.android.chrome', affinity: 'com.example.qalab.android' },
  );
});
test('the app itself on top', () => {
  assert.deepEqual(parseResumedTask(dump('com.example.qalab.android/.MainActivity')), {
    pkg: 'com.example.qalab.android',
    affinity: 'com.example.qalab.android',
  });
});
test('nothing resumed', () => {
  assert.deepEqual(parseResumedTask('no activities'), {});
});
