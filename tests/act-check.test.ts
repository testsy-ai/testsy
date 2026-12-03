/** The goal check of an act step (src/engine/act-check.ts): its verdict follows the goal's parts, and it reads the steps taken. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { actGoalCheck, stepsTaken } from '../src/engine/act-check.js';

const run = (reply: unknown, seen: any[] = []) => ({
  ask: (async (_p: string, i: unknown) => {
    seen.push(i);
    return reply;
  }) as any,
  contract: {
    obligations: [{ requirement: 'find Redeem voucher under Account and redeem the voucher' }],
  },
  request: { scenario: 'redeem' },
  trace: [
    {
      op: 'act',
      action: { type: 'hover' },
      intent: { target: 'Account' },
      actual: { dispatched: true },
      status: 'passed',
    },
    { op: 'observe' },
    {
      op: 'act',
      action: { type: 'click' },
      intent: { target: 'Redeem' },
      actual: { dispatched: false },
      status: 'failed',
    },
  ],
  observation: {},
});

test('act check: a "reached" with a part left undone is not reached', async () => {
  const r = await actGoalCheck(
    run({
      parts: [
        { part: 'find Redeem voucher under Account', done: true },
        { part: 'redeem the voucher', done: false },
      ],
      reached: true,
      reason: 'Redeem voucher is visible',
    }),
  );
  assert.deepEqual(r, { reached: false, reason: 'not done yet: redeem the voucher' });
});

test('act check: every part done passes, and the check reads the steps with whether each was carried out', async () => {
  const seen: any[] = [];
  const r = await actGoalCheck(
    run(
      {
        parts: [{ part: 'redeem the voucher', done: true }],
        reached: true,
        reason: 'Voucher redeemed',
      },
      seen,
    ),
  );
  assert.deepEqual(r, { reached: true, reason: 'Voucher redeemed' });
  assert.deepEqual(seen[0].steps, [
    { action: 'hover', target: 'Account', done: true },
    { action: 'click', target: 'Redeem', done: false },
  ]);
  assert.equal(stepsTaken([{ op: 'observe' }]).length, 0);
});
