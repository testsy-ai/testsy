// The shape of the mobile package, kept by a test so it does not quietly grow (the web engine's tests/shape.test.ts):
// - every file under src/ is at most 500 lines (OVERSIZED: the files still over, each under its ceiling) and opens with
//   a comment saying what it is for;
// - only src/kit.ts imports the web package: everything shared with the web engine goes through it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const walk = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(join(dir, e.name)) : e.name.endsWith('.ts') ? [join(dir, e.name)] : [],
  );
const files = walk('src').map((f) => f.split('\\').join('/'));
const text = (f: string) => readFileSync(f, 'utf8');
const lineCount = (f: string) => text(f).replace(/\n$/, '').split('\n').length;

// Files over the limit and their ceilings: a file does not grow past its ceiling, it is divided instead (a ceiling is
// raised only for a fix that cannot wait, and the commit says so). Each leaves the list once divided.
const OVERSIZED: Record<string, number> = {
  'src/device/hardware.ts': 4126,
  'src/brain/engine.ts': 4081,
  'src/adapters/axe/surface.ts': 1971,
  'src/adapters/maestro/surface.ts': 1132,
  'src/device/system-ui.ts': 1070,
  'src/brain/warm.ts': 940,
  'src/device/recipes.ts': 863,
  'src/surface.ts': 755,
  'src/device/wda.ts': 690,
  'src/device/manager.ts': 677,
  'src/device/android.ts': 666,
  'src/brain/schemas.ts': 603,
  'src/device/app-errors.ts': 550,
  'src/adapters/adb/surface.ts': 527,
  'src/run/scripted.ts': 542,
};

test('shape: no file over 500 lines, and the oversized ones only shrink', () => {
  for (const f of files) {
    const lines = lineCount(f);
    const limit = OVERSIZED[f] ?? 500;
    assert.ok(
      lines <= limit,
      `${f} has ${lines} lines (limit ${limit}): divide it by what it does`,
    );
  }
  for (const f of Object.keys(OVERSIZED)) {
    assert.ok(files.includes(f), `${f} is gone: remove it from OVERSIZED`);
    assert.ok(
      lineCount(f) > 500,
      `${f} is down to ${lineCount(f)} lines: remove it from OVERSIZED`,
    );
  }
});

test('shape: every file says what it is for', () => {
  for (const f of files) {
    const t = text(f)
      .replace(/^#!.*\r?\n/, '')
      .trimStart();
    assert.ok(
      t.startsWith('//') || t.startsWith('/*'),
      `${f} must open with a comment saying what it is for`,
    );
  }
});

test('shape: only src/kit.ts imports the web package', () => {
  for (const f of files.filter((f) => f !== 'src/kit.ts'))
    assert.ok(
      !/from\s+'@testsy-ai\/testsy/.test(text(f)),
      `${f} imports the web package: go through src/kit.ts`,
    );
});
