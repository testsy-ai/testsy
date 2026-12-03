/** The `test` command's arguments: a URL and the words of the test, with flags in any order. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseTestArgs } from '../src/cli/commands.js';

const now = new Date('2026-12-01T10:00:00.000Z');

test('cli test: a URL and the words, no flags, writes to a timestamped run directory', () => {
  assert.deepEqual(parseTestArgs(['https://a.test', 'Add a todo and check it shows'], now), {
    url: 'https://a.test',
    scenario: 'Add a todo and check it shows',
    out: 'testsy-runs/2026-12-01T10-00-00-000Z',
    headed: false,
    video: true,
  });
});

test('cli test: flags and --out anywhere; unquoted words are joined', () => {
  assert.deepEqual(
    parseTestArgs(
      ['--no-video', 'https://a.test', 'Add', 'a', 'todo', '--out', 'runs/x', '--headed'],
      now,
    ),
    { url: 'https://a.test', scenario: 'Add a todo', out: 'runs/x', headed: true, video: false },
  );
});

test('cli test: a missing URL, missing words or a dangling --out is a usage error', () => {
  assert.equal(parseTestArgs([], now), null);
  assert.equal(parseTestArgs(['https://a.test'], now), null);
  assert.equal(parseTestArgs(['https://a.test', '--out', 'runs/x'], now), null);
  assert.equal(parseTestArgs(['https://a.test', 'words', '--out'], now), null);
  assert.equal(parseTestArgs(['https://a.test', 'words', '--model'], now), null);
  assert.deepEqual(
    parseTestArgs(['https://a.test', '--model', 'anthropic/claude-haiku-5-5', 'Add', 'a todo'], now)
      ?.model,
    'anthropic/claude-haiku-5-5',
  );
  assert.equal(
    parseTestArgs(['https://a.test', '--model', 'anthropic/claude-haiku-5-5', 'Add', 'a todo'], now)
      ?.scenario,
    'Add a todo',
  );
});
