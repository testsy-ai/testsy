// Where the Android keyboard starts, from the window manager's dump of the input method window (Android 15 emulator).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { keyboardTopOf } from '../src/adapters/adb/keyboard.js';

test('keyboardTopOf: the touchable region of a visible input method window; null when it is hidden', () => {
  const shown = `  Window #0 Window{e917576 u0 InputMethod}:\n    mViewVisibility=0x0 mHaveFrame=true mObscured=false\n    touchable region=SkRegion((0,1517,1080,2400))\n    isOnScreen=true\n    isVisible=true`;
  const hidden = `  Window #0 Window{e917576 u0 InputMethod}:\n    mViewVisibility=0x8 mHaveFrame=true mObscured=false\n    touchable region=SkRegion((0,1517,1080,2400))\n    isOnScreen=false\n    isVisible=false`;
  assert.equal(keyboardTopOf(shown), 1517);
  assert.equal(keyboardTopOf(hidden), null);
  assert.equal(keyboardTopOf(''), null);
});
