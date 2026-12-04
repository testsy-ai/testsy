// The shape of the engine, kept by a test so it does not quietly grow back (AGENTS.md):
// - every file under src/ is at most 500 lines and opens with a comment saying what it is for;
// - the core (everything except src/web/, src/project/, src/run.ts, src/cli/ and the entries src/index.ts and
//   src/engine-kit.ts) imports nothing from the browser side, not even a type, and never Playwright: it plans, decides
//   and judges, and reaches the page only through WebSurface (src/engine/surface.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, normalize } from 'node:path';

const walk = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(join(dir, e.name)) : e.name.endsWith('.ts') ? [join(dir, e.name)] : [],
  );
const files = walk('src');
const text = (f: string) => readFileSync(f, 'utf8');
const lineCount = (f: string) => text(f).replace(/\n$/, '').split('\n').length;
const isBrowserSide = (f: string) =>
  f.startsWith('src/web/') ||
  f.startsWith('src/cli/') ||
  f.startsWith('src/project/') ||
  f === 'src/run.ts' ||
  f === 'src/index.ts' ||
  f === 'src/engine-kit.ts';

// Files still over the limit, at their current size: each may only shrink, and leaves this list once it is divided.
const OVERSIZED: Record<string, number> = {
  // One function evaluated inside the page, so it cannot import helpers; dividing it means a build step for it.
  'src/web/browser/box-reader.ts': 774,
};

test('shape: no file over 500 lines', () => {
  for (const f of files) {
    const lines = lineCount(f);
    const limit = OVERSIZED[f] ?? 500;
    assert.ok(
      lines <= limit,
      `${f} has ${lines} lines (limit ${limit}): divide it by what it does`,
    );
  }
  for (const [f, was] of Object.entries(OVERSIZED)) {
    const lines = lineCount(f);
    assert.ok(lines > 500, `${f} is down to ${lines} lines: remove it from OVERSIZED`);
    assert.ok(lines <= was);
  }
});

test('shape: every file says what it is for', () => {
  for (const f of files) {
    const t = text(f)
      .replace(/^#!.*\n/, '')
      .trimStart();
    assert.ok(t.startsWith('/**'), `${f} must open with a comment saying what it is for`);
  }
});

test('shape: the core imports nothing from the browser side', () => {
  for (const f of files.filter((f) => !isBrowserSide(f))) {
    for (const m of text(f).matchAll(/^(?:import|export)\s[^'";]*?from\s*'([^']+)'/gm)) {
      const spec = m[1];
      assert.notEqual(spec, 'playwright', `${f} imports Playwright: go through WebSurface`);
      if (!spec.startsWith('.')) continue;
      const to = normalize(join(dirname(f), spec.replace(/\.js$/, '.ts')));
      assert.ok(!isBrowserSide(to), `${f} imports ${to}: move what it needs into the core`);
    }
  }
});
