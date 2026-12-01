import { test } from 'node:test';
import assert from 'node:assert/strict';
import { afterStage, firstStage, newPolicy, withCompiledMode } from '../src/cli/auto-policy.js';

test('auto: a warm run abandoned for a stale lock completes cold, drops the lock, and the cold run compiles a new one', () => {
  const p = withCompiledMode(newPolicy(), '/locks/old.json', {
    mode: 'warm',
    reason: 'r',
    stats: {},
  });
  const step = afterStage(
    'warm',
    {
      status: 'failed',
      category: 'lock_stale',
      error: '[lock-stale] the page is a different route now',
    },
    p,
  );
  assert.equal(step.next, 'cold');
  assert.equal(step.compileLock, false);
  assert.equal(step.policy.lock, undefined);
  assert.equal(
    step.policy.consecutiveReplayFailures,
    0,
    'not a replay failure: no demotion towards cold-only',
  );
  assert.equal(firstStage(step.policy), 'cold');
  const cold = afterStage('cold', { status: 'passed', category: 'accepted' }, step.policy);
  assert.equal(cold.next, null);
  assert.equal(cold.compileLock, true, 'the cold run that follows compiles the fresh lock');
});
