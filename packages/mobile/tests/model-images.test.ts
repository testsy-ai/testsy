// Screenshots sent to the model are shrunk to a readable height (brain/model.ts, 2026-10-23): the cap, its override, and
// the copy ffmpeg makes when it is available (the evidence file itself is never touched).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  MAX_PATCHES,
  MODEL_IMAGE_HEIGHT_DEFAULT,
  modelImageHeight,
  modelImageScale,
  modelImages,
} from '../src/brain/model.js';
import { run } from '../src/util/exec.js';

test('modelImageHeight: the default cap, a numeric override, 0 = as captured, junk = default', () => {
  assert.equal(modelImageHeight({}), MODEL_IMAGE_HEIGHT_DEFAULT);
  assert.equal(modelImageHeight({ QA_MODEL_IMAGE_HEIGHT: '' }), MODEL_IMAGE_HEIGHT_DEFAULT);
  assert.equal(modelImageHeight({ QA_MODEL_IMAGE_HEIGHT: '1000' }), 1000);
  assert.equal(modelImageHeight({ QA_MODEL_IMAGE_HEIGHT: '0' }), 0);
  assert.equal(modelImageHeight({ QA_MODEL_IMAGE_HEIGHT: 'big' }), MODEL_IMAGE_HEIGHT_DEFAULT);
  assert.ok(
    MODEL_IMAGE_HEIGHT_DEFAULT >= 1312,
    'the grid close-up (a 2× crop of a quarter of the screen, 1311 px on an iPhone) must stay under the cap',
  );
});

test('modelImages: a phone screenshot is copied at the cap, the original is untouched; 0 sends the original', async () => {
  const ff = await run('ffmpeg', ['-version'], { timeoutMs: 5000 }).catch(() => null);
  if (!ff || ff.code !== 0) {
    console.log('ffmpeg not installed here: copy test skipped');
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), 'qa-model-img-')),
    shot = join(dir, 'o1.png');
  const made = await run(
    'ffmpeg',
    ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'color=c=white:s=1206x2622', '-frames:v', '1', shot],
    { timeoutMs: 15000 },
  );
  assert.equal(made.code, 0, made.stderr);
  const before = statSync(shot).size;
  const [small] = await modelImages([{ id: 'o1', path: shot }], 1400);
  assert.notEqual(small!.path, shot, 'a copy, not the evidence file');
  assert.ok(existsSync(small!.path));
  const probe = await run(
    'ffprobe',
    [
      '-v',
      'error',
      '-select_streams',
      'v:0',
      '-show_entries',
      'stream=width,height',
      '-of',
      'csv=p=0',
      small!.path,
    ],
    { timeoutMs: 10000 },
  );
  assert.equal(probe.stdout.trim(), '644,1400');
  assert.equal(statSync(shot).size, before, 'the original is not rewritten');
  const [same] = await modelImages([{ id: 'o1', path: shot }], 0);
  assert.equal(same!.path, shot, 'cap 0 = as captured');
  // A landscape tablet (2560 × 1600): its longest side is capped, not its height.
  const tab = join(dir, 't1.png');
  assert.equal(
    (
      await run(
        'ffmpeg',
        [
          '-y',
          '-v',
          'error',
          '-f',
          'lavfi',
          '-i',
          'color=c=white:s=2560x1600',
          '-frames:v',
          '1',
          tab,
        ],
        { timeoutMs: 15000 },
      )
    ).code,
    0,
  );
  const [ts] = await modelImages([{ id: 't1', path: tab }], 1400);
  const tp = await run(
    'ffprobe',
    [
      '-v',
      'error',
      '-select_streams',
      'v:0',
      '-show_entries',
      'stream=width,height',
      '-of',
      'csv=p=0',
      ts!.path,
    ],
    { timeoutMs: 10000 },
  );
  assert.equal(tp.stdout.trim(), '1400,875');
  // With the device's pixels per dp (2): a tablet goes at 1.5 px per dp (1920 × 1200), above the cap's 1400 × 875.
  const [tn] = await modelImages([{ id: 't1', path: tab }], 1400, 2);
  const tnp = await run(
    'ffprobe',
    [
      '-v',
      'error',
      '-select_streams',
      'v:0',
      '-show_entries',
      'stream=width,height',
      '-of',
      'csv=p=0',
      tn!.path,
    ],
    { timeoutMs: 10000 },
  );
  assert.equal(tnp.stdout.trim(), '1920,1200');
});

test('modelImageScale: the long-side cap in either orientation, never under 2 px per point (a tablet: 1.5), never enlarged, within the patch budget', () => {
  const size = (w: number, h: number, ps?: number) => {
    const k = modelImageScale(w, h, 1400, ps);
    return `${Math.round(w * k)}x${Math.round(h * k)}`;
  };
  // iPhone 17 (3 px/pt): 2 px/pt = 0.667 of the capture, above the 1,400 cap's 0.534; the same either way round
  assert.equal(size(1206, 2622, 3), '804x1748');
  assert.equal(size(2622, 1206, 3), '1748x804');
  // Android phone (2.625 px/dp): 0.762
  assert.equal(size(1080, 2400, 2.625), '823x1829');
  assert.equal(size(2400, 1080, 2.625), '1829x823');
  // iPad and Android tablet (2 px per point/dp, 600 points or more across): 1.5 px per point, portrait or landscape
  assert.equal(size(1640, 2360, 2), '1230x1770');
  assert.equal(size(2360, 1640, 2), '1770x1230');
  assert.equal(size(2560, 1600, 2), '1920x1200');
  // A close-up of part of a tablet screen is under 600 points across: 2 px per point, as before
  assert.equal(size(1640, 1180, 2), '1640x1180');
  // A low-density screen (1 px/dp) is never enlarged; no scale known: the cap as before
  assert.equal(size(800, 1280, 1), '800x1280');
  assert.equal(size(1206, 2622), '644x1400');
  // A huge capture stays within the patch budget (the API would shrink it again)
  const k = modelImageScale(6000, 6000, 1400, 1);
  assert.ok(Math.ceil((6000 * k) / 32) ** 2 <= MAX_PATCHES + 400);
  assert.equal(modelImageScale(1000, 1000, 0, 3), 1);
});
