import { test } from 'node:test';
import assert from 'node:assert/strict';
import { motionStory, type VideoFrame } from '../src/report/motion-review.js';
const frames: VideoFrame[] = Array.from({ length: 45 }, (_, i) => ({
  video: 'video/native.mp4',
  frame: i,
  fps: 15,
  atMs: i * 100,
  targetId: i < 20 ? 'tab-a' : 'tab-b',
  capture: i === 12 || i === 13,
  normalViewport: i !== 14,
  width: 1280,
  height: 800,
  sourceWidth: i === 14 ? 200 : 1280,
  sourceHeight: 800,
}));
const events: any[] = [
  {
    id: 0,
    atMs: 800,
    url: 'https://test/a',
    screenshot: '0.png',
    targetId: 'tab-a',
    label: 'initial-page',
  },
  {
    id: 1,
    atMs: 900,
    targetId: 'tab-a',
    label: { before: { click: { index: 2 } } },
    target: [{ text: 'Open record' }],
    reviewTarget: { x: 75, y: 175, width: 50, height: 50 },
  },
  {
    id: 2,
    atMs: 2900,
    targetId: 'tab-b',
    beforeEvent: 1,
    label: { after: { click: { index: 2 } } },
    motion: { startMs: 1000, endMs: 2800, sourceTargetId: 'tab-a', targetId: 'tab-b' },
    result: { metadata: { click_x: 100, click_y: 200 } },
  },
];
const result = {
  status: 'failed',
  verification: {
    checks: [
      {
        id: 'name',
        kind: 'comparison',
        requirement: 'Verify name matches the selected record',
        status: 'mismatch',
        actual: 'Wrong record',
        evidence: [{ event: 2 }],
      },
    ],
  },
};
test('Motion story keeps action movement, safe tab boundaries and actual failed outcomes', () => {
  const story = motionStory(frames, events, result);
  assert.ok(story.motionSegments > 0);
  assert.equal(story.excludedFrames, 3);
  for (const s of story.segments) {
    const selected = frames.filter(
      (f) => f.frame >= Math.round(s.from * 15) && f.frame < Math.round(s.to * 15),
    );
    assert.ok(selected.length);
    assert.ok(selected.every((f) => !f.capture && f.normalViewport && f.targetId === s.targetId));
  }
  const click = story.segments.find((s) => s.point);
  assert.equal(click?.targetId, 'tab-a');
  assert.deepEqual(click?.point, { x: 100, y: 200 });
  assert.ok(story.segments.some((s) => s.targetId === 'tab-b' && !s.hold));
  assert.ok(story.segments.some((s) => s.caption.includes('did not match (failed)')));
  assert.match(story.segments.at(-1)!.caption, /Test failed/);
  assert.ok(
    story.segments
      .filter((s) => s.caption === 'Click “Open record”')
      .reduce((n, s) => n + s.duration, 0) >= 2.2,
  );
});
test('Fast warm action is held readably without altering browser execution', () => {
  const e = structuredClone(events);
  e[2].motion.endMs = 1100;
  e[2].motion.targetId = 'tab-a';
  e[2].targetId = 'tab-a';
  const story = motionStory(frames, e, { status: 'passed' });
  assert.ok(
    story.segments
      .filter((s) => s.caption.startsWith('Click'))
      .reduce((n, s) => n + s.duration, 0) >= 2.2,
  );
  assert.match(story.segments.at(-1)!.caption, /Test passed/);
});
test('Missing timing and abnormal-only footage never masquerade as a motion review', () => {
  assert.throws(() => motionStory([], events, result), /clock unavailable/);
  assert.throws(
    () =>
      motionStory(
        frames.map((f) => ({ ...f, normalViewport: false })),
        events,
        result,
      ),
    /No safe motion/,
  );
  assert.throws(
    () =>
      motionStory(
        frames.map((f) => ({ ...f, video: '../private.mp4' })),
        events,
        result,
      ),
    /Invalid native/,
  );
});
test('Customer captions omit compiler clarifications and merge identical summaries', () => {
  const check = {
    kind: 'observation',
    requirement: 'Find the displayed details; no specific details are specified.',
    status: 'verified',
    evidence: [{ event: 2 }],
  };
  const story = motionStory(frames, events, {
    status: 'passed',
    verification: {
      checks: [
        { ...check, id: 'one' },
        { ...check, id: 'two' },
      ],
    },
  });
  assert.equal(
    story.segments.filter((s) => s.caption === 'Found the displayed details — verified').length,
    1,
  );
  assert.ok(story.segments.every((s) => !s.caption.includes('no specific')));
});
test('Auto-scroll and missing pre-action geometry never place a marker on the wrong viewport', () => {
  const e = structuredClone(events);
  e[1].reviewTarget.y = 1200;
  assert.ok(motionStory(frames, e, result).segments.every((s) => !s.point));
  delete e[1].reviewTarget;
  assert.ok(motionStory(frames, e, result).segments.every((s) => !s.point));
});

test('Automatic overlay dismissal receives a customer-facing motion caption', () => {
  const recovery = events.map((e) => ({
    ...e,
    label:
      e.id === 1
        ? { before: { dismiss_overlay: { name: 'Close panel' } } }
        : e.id === 2
          ? { after: { dismiss_overlay: { name: 'Close panel' } } }
          : e.label,
  }));
  const story = motionStory(frames, recovery, { status: 'passed', verification: { checks: [] } });
  assert.ok(story.segments.some((s) => s.caption === 'Close the blocking panel'));
});
