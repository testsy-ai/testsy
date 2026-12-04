import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { concatList, joinSegments } from '../src/device/android.js';

test('one recording segment becomes the run video', async () => {
  const d = mkdtempSync(path.join(os.tmpdir(), 'vj-'));
  writeFileSync(path.join(d, 'run-0.mp4'), 'seg0');
  assert.equal(await joinSegments([path.join(d, 'run-0.mp4')], path.join(d, 'run.mp4')), true);
  assert.equal(readFileSync(path.join(d, 'run.mp4'), 'utf8'), 'seg0');
  assert.equal(existsSync(path.join(d, 'run-0.mp4')), false);
});

test('segments ffmpeg cannot join: the first becomes the run video, the rest stay', async () => {
  const d = mkdtempSync(path.join(os.tmpdir(), 'vj-'));
  const parts = [0, 1].map((i) => {
    const f = path.join(d, `run-${i}.mp4`);
    writeFileSync(f, `not a video ${i}`);
    return f;
  });
  assert.equal(await joinSegments(parts, path.join(d, 'run.mp4')), false);
  assert.equal(readFileSync(path.join(d, 'run.mp4'), 'utf8'), 'not a video 0');
  assert.equal(existsSync(parts[1]!), true);
  assert.equal(existsSync(path.join(d, 'run-parts.txt')), false);
});

test('no segments: nothing to join', async () => {
  assert.equal(await joinSegments([], '/nonexistent/run.mp4'), false);
});

test('concat list quotes paths', () => {
  assert.equal(
    concatList(['/a/run-0.mp4', "/b/it's/run-1.mp4"]),
    "file '/a/run-0.mp4'\nfile '/b/it'\\''s/run-1.mp4'\n",
  );
});
