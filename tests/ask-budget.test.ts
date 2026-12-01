import { test } from 'node:test';
import assert from 'node:assert/strict';
import { v8OutputBudget } from '../src/model/ask.js';
test('only planning and plan repair receive expanded output', () => {
  for (const purpose of ['plan', 'plan-repair']) assert.equal(v8OutputBudget(purpose), 8192);
  for (const purpose of ['navigate', 'capture', 'verify', 'warm-compile', 'unknown'])
    assert.equal(v8OutputBudget(purpose), 4096);
});
