#!/usr/bin/env node
/**
 * The testsy-mobile command. `doctor` checks this computer's tool chain; every other command is the engine's own
 * (cli.ts: run, report, render, compile-lock, conformance). adb is found on PATH, or in the Android SDK's platform-tools
 * when PATH does not have it (ANDROID_HOME, else the SDK's usual place on this OS).
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { which } from './util/exec.js';
import { androidHome } from './util/platform.js';

if (!(await which('adb'))) {
  const tools = path.join(androidHome(), 'platform-tools');
  if (existsSync(path.join(tools, process.platform === 'win32' ? 'adb.exe' : 'adb')))
    process.env.PATH = tools + path.delimiter + (process.env.PATH ?? '');
}
if (process.argv[2] === 'doctor') await import('./doctor.js');
else await import('./cli.js');
