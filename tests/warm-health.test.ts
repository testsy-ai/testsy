import { test } from 'node:test';
import assert from 'node:assert/strict';
import { warmHealth, WARM_HANDOVER_STEPS } from '../src/run.js';

const base = {
  steps: 10,
  replayed: Array.from({ length: 8 }, (_, i) => ({ step: 'a' + i })),
  fallbacks: [] as any[],
  checkpointMisses: 0,
  fallbackDecisions: 0,
  handover: null,
};

test('warm health: a clean replay is healthy', () => {
  const h = warmHealth(base);
  assert.equal(h.stale, false);
  assert.equal(h.replayedSteps, 8);
  assert.deepEqual(h.divergedSteps, []);
});
test('warm health: resyncs and uncovered-then-replayed steps are not divergence; one repaired step refreshes the lock next run', () => {
  // a3: missing, the controller dismissed an overlay, the saved control replayed → not diverged. a4: repaired by the controller.
  const cheap = warmHealth({
    ...base,
    fallbacks: [
      { step: 'a2', reason: 'resync' },
      { step: 'a3', reason: 'missing' },
      { step: 'a3', reason: 'retry-replayed' },
      { step: 'a4', reason: 'missing' },
      { step: 'a4', reason: 'missing' },
    ],
    fallbackDecisions: 2,
  });
  assert.deepEqual(cheap.divergedSteps, ['a4']);
  assert.equal(cheap.stale, false, 'one cheap repair keeps the lock');
  const h = warmHealth({
    ...base,
    fallbacks: [{ step: 'a4', reason: 'checkpoint-mismatch' }],
    fallbackDecisions: 9,
  });
  assert.deepEqual(h.divergedSteps, ['a4']);
  assert.equal(h.stale, true);
  assert.match(h.staleReasons[0], /1 saved step repaired .*9 decisions.*refreshes on the next run/);
  const two = warmHealth({
    ...base,
    fallbacks: [
      { step: 'a4', reason: 'missing' },
      { step: 'c1', reason: 'capture-unresolved' },
    ],
    fallbackDecisions: 2,
  });
  assert.equal(two.stale, true);
  assert.match(two.staleReasons[0], /2 saved steps repaired/);
  const clean = warmHealth({
    ...base,
    fallbacks: [
      { step: 'a3', reason: 'missing' },
      { step: 'a3', reason: 'retry-replayed' },
    ],
    fallbackDecisions: 1,
  });
  assert.deepEqual(clean.divergedSteps, []);
  assert.equal(clean.stale, false);
});
test('warm health: an abandoned replay is stale with the drift reasons', () => {
  const h = warmHealth({
    ...base,
    abandoned: {
      atStep: 'a2',
      trigger: 'missing',
      drift: { reasons: ['the page is a different route now'] },
      at: '',
    },
  });
  assert.equal(h.stale, true);
  assert.match(h.staleReasons[0], /abandoned at a2: the page is a different route now/);
});
test('warm health: several diverged steps, checkpoint misses, many fallback decisions or a handover make the lock stale', () => {
  const div = warmHealth({
    ...base,
    fallbacks: ['a1', 'a2', 'c3'].map((step) => ({
      step,
      reason: step.startsWith('c') ? 'capture-unresolved' : 'checkpoint-mismatch',
    })),
  });
  assert.equal(WARM_HANDOVER_STEPS, 3);
  assert.equal(div.stale, true);
  assert.match(div.staleReasons.join(), /3 saved steps diverged/);
  assert.equal(warmHealth({ ...base, checkpointMisses: 2 }).stale, true);
  assert.equal(warmHealth({ ...base, fallbackDecisions: 10 }).stale, true);
  const ho = warmHealth({
    ...base,
    handover: { atStep: 'a5', cursor: 5, divergedSteps: ['a1', 'a3', 'a5'], at: '' },
  });
  assert.equal(ho.stale, true);
  assert.match(ho.staleReasons[0], /handed over at a5/);
});
test('warm health: a takeover caused by a page change makes the lock stale even when cheap', () => {
  const h = warmHealth({
    ...base,
    fallbacks: [{ step: 'a1', reason: 'missing' }],
    fallbackDecisions: 1,
    changes: [
      {
        kind: 'controller',
        step: 'a1',
        detail: { pageChange: ['the page is a different route now'] },
      },
    ],
  });
  assert.equal(h.stale, true);
  assert.match(h.staleReasons[0], /page changed at a1/);
  const cheap = warmHealth({
    ...base,
    fallbacks: [{ step: 'a1', reason: 'missing' }],
    fallbackDecisions: 1,
    changes: [{ kind: 'controller', step: 'a1', detail: { pageChange: [] } }],
  });
  assert.equal(cheap.stale, false);
});
