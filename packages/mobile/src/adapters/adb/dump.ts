// The Android screen's tree as uiautomator's XML: the QaTree helper first (fast, no idle wait; off after three misses in
// a row), then `uiautomator dump`, streamed to /dev/tty or through a file on the sdcard, retried on "could not get idle
// state".
import * as android from '../../device/android.js';
import { readTree, treeHelperOn } from '../../device/tree-android.js';

export async function dumpScreen(
  deviceId: string,
  helper: { misses: number; off: boolean },
): Promise<string> {
  // QaTree first (fast, no idle wait); uiautomator when it cannot read the screen.
  if (treeHelperOn() && !helper.off) {
    const x = await readTree(deviceId, {
      windows: process.env.QA_ANDROID_TREE_WINDOWS === '1',
    }).catch(() => null);
    if (x) {
      helper.misses = 0;
      return x;
    }
    helper.misses++;
    if (helper.misses >= 3) helper.off = true;
  }
  let last = '';
  // (5 tries: an Android 11 App info page opened by its intent gave three empty dumps in a row once, 2026-10-28)
  for (let attempt = 0; attempt < 5; attempt++) {
    const r = await android.adb(deviceId, ['exec-out', 'uiautomator', 'dump', '/dev/tty'], 30_000);
    let i = r.stdout.indexOf('<?xml');
    if (r.code === 0 && i >= 0)
      return r.stdout.slice(i).replace(/UI hierchary dumped to: \/dev\/tty\s*$/, '');
    last = (r.stderr || r.stdout).trim().slice(0, 200);
    const f = await android.adb(
      deviceId,
      ['shell', 'uiautomator', 'dump', '/sdcard/qa-ui.xml'],
      30_000,
    );
    if (f.code === 0 && /dumped to/.test(f.stdout + f.stderr)) {
      const c = await android.adb(deviceId, ['exec-out', 'cat', '/sdcard/qa-ui.xml'], 30_000);
      i = c.stdout.indexOf('<?xml');
      if (c.code === 0 && i >= 0) return c.stdout.slice(i);
    }
    last = (f.stderr || f.stdout).trim().slice(0, 200) || last;
    await new Promise((res) => setTimeout(res, 500 + attempt * 300));
  }
  throw new Error(`uiautomator dump failed: ${last || 'no output'}`);
}
