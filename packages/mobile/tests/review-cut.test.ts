import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planCuts, mapTime, parseFreezes, savedSeconds, HOLD } from '../src/report/review-cut.js';

test('review cuts: still stretches shrunk by the margin, split around actions, short pieces kept as recorded', () => {
  // Still 10–30 s with a tap at 20 s (a still screen around a tap: e.g. a tap that changed nothing visible).
  const cuts = planCuts(
    [
      { start: 10, end: 30 },
      { start: 40, end: 41.5 },
    ],
    [20, 31, 45, 52],
    60,
  ).filter((c) => c.out === undefined);
  assert.deepEqual(
    cuts.map((c) => [c.start, c.end]),
    [
      [10.3, 19.5],
      [21.2, 29.7],
    ],
  );
  assert.equal(planCuts([{ start: 0, end: 60 }], [], 60)[0].start, 0.3); // never from the very first frame
  assert.deepEqual(planCuts([{ start: 5, end: 7 }], [6.5, 8, 10], 12), []); // 1.4 s after margins: too short
  assert.ok(Math.abs(savedSeconds(cuts) - (9.2 - HOLD + (8.5 - HOLD))) < 1e-9);
});

test('review cuts: recording time → review time (before, inside, after a cut)', () => {
  const cuts = [
    { start: 10, end: 20 },
    { start: 30, end: 40 },
  ];
  assert.equal(mapTime(5, cuts), 5);
  assert.ok(Math.abs(mapTime(15, cuts) - (10 + HOLD / 2)) < 1e-9);
  assert.ok(Math.abs(mapTime(25, cuts) - (25 - (10 - HOLD))) < 1e-9);
  assert.ok(Math.abs(mapTime(50, cuts) - (50 - 2 * (10 - HOLD))) < 1e-9);
});

test('review cuts: ffmpeg freezedetect log', () => {
  const log =
    '[freezedetect @ 0x1] lavfi.freezedetect.freeze_start: 3.5\n[freezedetect @ 0x1] lavfi.freezedetect.freeze_duration: 4\n[freezedetect @ 0x1] lavfi.freezedetect.freeze_end: 7.5\nlavfi.freezedetect.freeze_start: 12';
  assert.deepEqual(parseFreezes(log), [{ start: 3.5, end: 7.5 }]); // an open freeze at the end (no freeze_end) is ignored
});

test('review cuts: a long stretch with no action that is not still plays 8× faster', () => {
  // Actions at 2 and 30; nothing still; the 30 s before the end and the gap between the actions are sped up.
  const cuts = planCuts([], [2, 30], 60);
  assert.deepEqual(
    cuts.map((c) => [c.start, c.end, c.out]),
    [
      [3.2, 29.5, (29.5 - 3.2) / 8],
      [31.2, 59.7, (59.7 - 31.2) / 8],
    ],
  );
  assert.ok(Math.abs(mapTime(59.7, cuts) - (59.7 - (26.3 - 26.3 / 8) - (28.5 - 28.5 / 8))) < 1e-9);
  assert.deepEqual(planCuts([], [2, 6], 7.5), []); // gaps under 6 s stay as recorded
});

import { touchTime } from '../src/report/tap-overlay.js';
test('touch rings: at the first screen change around the send, else send + 0.35 s', () => {
  assert.equal(touchTime(10, 16, [9.0, 15.3, 15.4]), 15.3 - 0.15); // a Maestro flow touched 5 s after the send
  assert.ok(Math.abs(touchTime(10, 10.2, [10.6]) - 10.45) < 1e-9); // a quick tap: the reaction just after
  assert.equal(touchTime(10, 10.2, [11.2]), 10.35); // nothing changed in time: send + 0.35 s
  assert.ok(Math.abs(touchTime(8.17, 9.85, [7.9, 8.2]) - 7.87) < 1e-9); // the recorder ran ahead: the change just before the send (never more than 0.3 s before it)
  assert.ok(Math.abs(touchTime(28.85, 34.2, [30.43], -Infinity, 0.65) - 29.78) < 1e-9); // a long press fires after its hold
  assert.ok(Math.abs(touchTime(8.17, 9.85, [7.2, 8.2], 7.0) - 8.05) < 1e-9); // …but not the previous action's animation (it settled at 7.0 + 0.3)
});

import { pathExpr, touchFilter } from '../src/report/tap-overlay.js';
test('moving finger: a piecewise-linear position over time, held at both ends', () => {
  const e = pathExpr([
    { t: 1, v: 100 },
    { t: 2, v: 300 },
  ]);
  const at = (t: number) =>
    Function(
      't',
      `const lt=(a,b)=>a<b; const iff=(c,a,b)=>c?a:b; return ${e.replace(/if\(/g, 'iff(')};`,
    )(t) as number;
  assert.equal(at(0.5), 100);
  assert.equal(at(1.5), 200);
  assert.equal(at(3), 300);
  assert.equal(pathExpr([{ t: 1, v: 50 }]), '50.0');
  const f = touchFilter(
    [
      [{ t: 1, x: 10, y: 10 }],
      [
        { t: 2, x: 10, y: 50 },
        { t: 2.6, x: 80, y: 50 },
      ],
    ],
    1000,
    2000,
    60,
    110,
    76,
  );
  assert.match(f, /\[3:v\]split=1\[d0\]/);
  assert.match(f, /overlay=x='if\(lt\(t,2\.000\)/);
  assert.match(f, /eval=frame/);
});
