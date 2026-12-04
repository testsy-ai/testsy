// The Android screen's accessibility tree through QaTree (android-tree/QaTree.java), a tiny dex run as the shell
// user through app_process: the same XML as `uiautomator dump`, in ~0.3 s instead of ~2 s, and it never fails with
// "could not get idle state" on a screen that keeps animating (it waits briefly for quiet, then reads it as it is).
// AdbSurface uses it first and falls back to uiautomator; QA_ANDROID_TREE=uiautomator turns it off.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import * as android from './android.js';
import { QA_TREE_DEX, QA_TREE_DEX_SHA } from './qa-tree-dex.js';

const REMOTE = `/data/local/tmp/qa-tree-${QA_TREE_DEX_SHA}.dex`;
const pushed = new Set<string>();
export const treeHelperOn = () => process.env.QA_ANDROID_TREE !== 'uiautomator';

async function ensureDex(serial: string) {
  if (pushed.has(serial)) return;
  // (its size, not only that it is there: a push cut off by the device stopping left an empty file, and every read fell
  // back to uiautomator — 2.3 s each, 2 min on a page that keeps animating; android-34-tablet, 2026-10-31. Pushed beside
  // and renamed into place, so a cut-off push never leaves a file under the real name.)
  const size = Buffer.from(QA_TREE_DEX, 'base64').length;
  const has = await android.adb(
    serial,
    ['shell', `[ "$(stat -c %s ${REMOTE} 2>/dev/null)" = "${size}" ] && echo yes`],
    15_000,
  );
  if (!/yes/.test(has.stdout)) {
    const dir = mkdtempSync(path.join(tmpdir(), 'qa-tree-')),
      local = path.join(dir, 'qa-tree.dex');
    try {
      writeFileSync(local, Buffer.from(QA_TREE_DEX, 'base64'));
      const r = await android.adb(serial, ['push', local, `${REMOTE}.part`], 30_000);
      if (r.code !== 0)
        throw new Error(`push tree helper: ${(r.stderr || r.stdout).trim().slice(0, 200)}`);
      const mv = await android.adb(serial, ['shell', `mv -f ${REMOTE}.part ${REMOTE}`], 15_000);
      if (mv.code !== 0)
        throw new Error(`tree helper into place: ${(mv.stderr || mv.stdout).trim().slice(0, 200)}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  pushed.add(serial);
}

/** The tree XML (uiautomator's format), or null when the helper could not read it (the caller falls back). */
export async function readTree(
  serial: string,
  opts: { windows?: boolean } = {},
): Promise<string | null> {
  await ensureDex(serial);
  const r = await android.adb(
    serial,
    [
      'exec-out',
      `CLASSPATH=${REMOTE}`,
      'app_process',
      '/',
      'QaTree',
      ...(opts.windows ? ['--windows'] : []),
    ],
    15_000,
  );
  const i = r.stdout.indexOf('<?xml');
  if (r.code !== 0 || i < 0 || !r.stdout.includes('<node')) return null;
  return r.stdout.slice(i).trim();
}
