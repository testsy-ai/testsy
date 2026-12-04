import test from 'node:test';
import assert from 'node:assert/strict';
import { fitsOf, frameOf, onFrame, simPieces } from '../src/device/orient-video.js';

test('a simulator recording that turned: landscape stretches turned upright, the frame the longest shape', () => {
  const ps = simPieces('v.mp4', { w: 1000, h: 1440, dur: 90 }, [
    { t: 0, turned: false },
    { t: 70, turned: true },
    { t: 80, turned: false },
  ]);
  assert.deepEqual(
    ps.map((p) => [p.ss, p.dur, p.turn, p.w, p.h]),
    [
      [0, 70, undefined, 1000, 1440],
      [70, 10, 2, 1440, 1000],
      [80, undefined, undefined, 1000, 1440],
    ],
  );
  const sized = ps.map((p) => ({ ...p, dur: p.dur ?? 10 }));
  assert.deepEqual(frameOf(sized), { W: 1000, H: 1440 });
  const fits = fitsOf(sized, 1000, 1440);
  assert.equal(fits[1]!.w, 100);
  assert.ok(Math.abs(fits[1]!.h - 48.2253) < 1e-3);
  assert.ok(Math.abs(fits[1]!.y - 25.887) < 1e-3);
  // a touch in the middle of the landscape screen stays in the middle; at its top-left corner, the fitted piece's corner
  assert.deepEqual(onFrame(fits, 75, { x: 50, y: 50 }), { x: 50, y: 50 });
  const c = onFrame(fits, 75, { x: 0, y: 0 });
  assert.equal(c.x, 0);
  assert.ok(Math.abs(c.y - 25.887) < 1e-3);
  assert.deepEqual(onFrame(fits, 10, { x: 20, y: 30 }), { x: 20, y: 30 });
});

test('Android segments: a run mostly in landscape gets a landscape frame, capped at 1440 tall', () => {
  const ps = [
    { file: 'a', ss: 0, dur: 2, w: 1080, h: 2400 },
    { file: 'b', ss: 0, dur: 30, w: 2400, h: 1080 },
  ];
  assert.deepEqual(frameOf(ps), { W: 2400, H: 1080 });
  assert.deepEqual(frameOf([{ file: 'a', ss: 0, dur: 5, w: 1600, h: 2560 }]), { W: 900, H: 1440 });
  const f = fitsOf(ps, 2400, 1080);
  assert.equal(f[0]!.h, 100);
  assert.ok(Math.abs(f[0]!.w - 20.25) < 1e-9);
  assert.equal(f[1]!.from, 2);
  assert.deepEqual(onFrame(null, 3, { x: 1, y: 2 }), { x: 1, y: 2 });
});

test('TurnWatch: a starting state read off the device, then only changes of the flag are turns', async () => {
  const { TurnWatch } = await import('../src/device/orient-video.js');
  let flag = false;
  const turns: boolean[] = [];
  const w = new TurnWatch(
    () => flag,
    (t) => turns.push(t),
  );
  w.start(Date.now(), true); // started in landscape; the flag does not know yet
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  flag = true;
  await wait(400); // the first look catches up: no turn
  assert.deepEqual(turns, []);
  assert.equal(w.current, true);
  flag = false;
  await wait(400); // rotated to portrait
  w.stop();
  assert.deepEqual(turns, [false]);
  assert.deepEqual(
    w.marks.map((m) => m.turned),
    [true, false],
  );
  assert.ok(w.marks[1]!.t > 0.3);
});

test('composeUpright keeps the whole recording: the last stretch runs to the end, whatever length the file reports', async () => {
  const { run } = await import('../src/util/exec.js');
  const { composeUpright, videoSize } = await import('../src/device/orient-video.js');
  const ff = await run('ffmpeg', ['-version'], { timeoutMs: 5000 }).catch(() => null);
  if (!ff || ff.code !== 0) {
    console.log('ffmpeg not installed here: skipped');
    return;
  }
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'qa-upright-')),
    f = join(dir, 'run.mp4');
  // A portrait recording (like the simulator's), 6 s, landscape from 2 s to 4 s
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
          'testsrc=size=200x400:rate=10:duration=6',
          '-c:v',
          'libx264',
          '-preset',
          'ultrafast',
          f,
        ],
        { timeoutMs: 30000 },
      )
    ).code,
    0,
  );
  const fits = await composeUpright(
    [
      { file: f, ss: 0, dur: 2, w: 200, h: 400 },
      { file: f, ss: 2, dur: 2, turn: 2, w: 400, h: 200 },
      { file: f, ss: 4, w: 200, h: 400 },
    ],
    f,
    'ultrafast',
  );
  assert.ok(fits, 'composed');
  const s = await videoSize(f);
  assert.ok(s && Math.abs(s.dur - 6) < 0.3, `length kept: ${s?.dur}`);
  assert.equal(s!.w, 200);
  assert.equal(s!.h, 400); // the frame of the longest shape (portrait, 4 s of 6)
  assert.equal(fits![1]!.from, 2);
  assert.ok(fits![1]!.h < 50);
});
