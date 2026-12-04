// The engine's host lookups work where there is no POSIX shell and no Mac: Windows paths and PATH search.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, chmodSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { androidHome } from '../src/util/platform.js';
import { which } from '../src/util/exec.js';

test("android SDK: the Windows default is Android Studio's, under %LOCALAPPDATA%", () => {
  assert.equal(
    androidHome({ LOCALAPPDATA: 'C:\\Users\\j\\AppData\\Local' }, 'win32', 'C:\\Users\\j'),
    'C:\\Users\\j\\AppData\\Local\\Android\\Sdk',
  );
  assert.equal(
    androidHome({ USERPROFILE: 'C:\\Users\\j' }, 'win32', 'C:\\Users\\j'),
    'C:\\Users\\j\\AppData\\Local\\Android\\Sdk',
  );
  assert.equal(androidHome({ ANDROID_HOME: 'D:\\sdk' }, 'win32', 'C:\\Users\\j'), 'D:\\sdk');
});

test('which: a PATH search in Node (PATHEXT on Windows, executables only on POSIX)', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'which-'));
  const bin = path.join(dir, 'bin');
  mkdirSync(bin);
  if (process.platform === 'win32') {
    writeFileSync(path.join(bin, 'adb.exe'), 'x');
    // (PATHEXT's own case: Windows file names are not case-sensitive)
    assert.equal(
      (
        await which('adb', { PATH: `C:\\nowhere;${bin}`, PATHEXT: '.COM;.EXE' }, 'win32')
      )?.toLowerCase(),
      path.join(bin, 'adb.exe').toLowerCase(),
    );
    assert.equal(await which('missing', { PATH: bin, PATHEXT: '.EXE' }, 'win32'), null);
    return;
  }
  writeFileSync(path.join(bin, 'adb'), '#!/bin/sh\n');
  chmodSync(path.join(bin, 'adb'), 0o755);
  writeFileSync(path.join(bin, 'notexec'), 'x');
  chmodSync(path.join(bin, 'notexec'), 0o644);
  assert.equal(await which('adb', { PATH: `/nowhere:${bin}` }, 'linux'), path.join(bin, 'adb'));
  assert.equal(await which('notexec', { PATH: bin }, 'linux'), null);
  assert.equal(await which('missing', { PATH: bin }, 'linux'), null);
});
