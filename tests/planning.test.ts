import { test } from 'node:test';
import assert from 'node:assert/strict';
import { zodToJsonSchema } from 'zod-to-json-schema';
import * as core from '../src/protocol/planning-core.js';
import {
  PLAN_PROMPT as V10_PLAN_PROMPT,
  COVERAGE_PROMPT as V10_COVERAGE_PROMPT,
  planSchema as v10PlanSchema,
  validatePlan as v10ValidatePlan,
} from '../src/protocol/plan.js';
import { snapQuotes as protocolSnapQuotes } from '../src/protocol/controller.js';

const scenario =
  '1. Search for "wireless headphones".\n2. Open the first result.\n\nCheck: The product page shows a price.';
const good = {
  obligations: [
    {
      id: 'r1',
      kind: 'action',
      requirement: 'Search for wireless headphones',
      sourceQuote: 'Search for "wireless headphones".',
      phase: 'checkpoint',
      dependsOn: [],
    },
    {
      id: 'r2',
      kind: 'action',
      requirement: 'Open the first result',
      sourceQuote: 'Open the first result.',
      phase: 'checkpoint',
      dependsOn: [],
      preconditions: ['r1'],
    },
    {
      id: 'r3',
      kind: 'observation',
      requirement: 'The product page shows a price',
      sourceQuote: 'The product page shows a price.',
      phase: 'final',
      dependsOn: [],
    },
  ],
};

test('planning core is a verbatim copy of the locked V10 planner pieces', () => {
  assert.equal(core.PLAN_PROMPT, V10_PLAN_PROMPT);
  assert.equal(core.COVERAGE_PROMPT, V10_COVERAGE_PROMPT);
  assert.deepEqual(zodToJsonSchema(core.planSchema), zodToJsonSchema(v10PlanSchema));
  assert.deepEqual(core.validatePlan(good, scenario), v10ValidatePlan(good, scenario));
  const bad = { obligations: [{ ...good.obligations[0], sourceQuote: 'search for headphones' }] };
  assert.throws(() => core.validatePlan(bad, scenario), /quote is not in the original request/);
  assert.throws(() => v10ValidatePlan(bad, scenario), /quote is not in the original request/);
  assert.equal(protocolSnapQuotes, core.snapQuotes, 'v11-protocol re-exports the core snapper');
});

test('acceptRequestContract: an approved contract that validates is used; one that does not is rejected with the reason; none → null', () => {
  const ok = core.acceptRequestContract(
    { source: 'approved', obligations: good.obligations as any },
    scenario,
  );
  assert.ok(ok && 'plan' in ok && ok.source === 'approved' && ok.plan.obligations.length === 3);
  const stale = core.acceptRequestContract(
    { source: 'approved', obligations: good.obligations as any },
    scenario.replace('first result', 'second result'),
  );
  assert.ok(stale && 'rejected' in stale);
  assert.match(stale.rejected.reason, /r2/);
  assert.equal(stale.rejected.source, 'approved');
  assert.equal(core.acceptRequestContract(undefined, scenario), null);
});

test('sameContract compares what the verifier judges, not quotes or order', () => {
  const reordered = {
    obligations: [...good.obligations].reverse().map((o) => ({ ...o, sourceQuote: 'x' })),
  };
  assert.equal(core.sameContract(good, reordered), true);
  assert.equal(
    core.sameContract(good, {
      obligations: good.obligations.map((o) =>
        o.id === 'r3'
          ? { ...o, requirement: 'The product page shows a price and a cart button' }
          : o,
      ),
    }),
    false,
  );
  assert.equal(core.sameContract(good, null), false);
});

test('planWithCoverage: plans, reviews, repairs once on a gap, records the rounds; fatal errors propagate', async () => {
  const calls: string[] = [];
  const gapOnce = { done: false };
  const ask: core.Ask = async (_p, input, purpose) => {
    calls.push(purpose);
    if (purpose === 'plan') return good;
    if (purpose === 'plan-coverage') {
      if (!gapOnce.done) {
        gapOnce.done = true;
        return { gaps: ['The price check lost its page'] };
      }
      return { gaps: [] };
    }
    if (purpose === 'plan-repair') {
      assert.deepEqual(input.coverageGaps, ['The price check lost its page']);
      return good;
    }
    throw Error('unexpected ' + purpose);
  };
  const seen: any[] = [];
  const r = await core.planWithCoverage(ask, scenario, {
    onCoverage: (c) => {
      seen.push(JSON.parse(JSON.stringify(c)));
    },
  });
  assert.deepEqual(calls, ['plan', 'plan-coverage', 'plan-repair', 'plan-coverage']);
  assert.equal(r.plan.obligations.length, 3);
  assert.equal(r.coverage.rounds.length, 2);
  assert.equal(r.coverage.repairs, 1);
  assert.equal(r.coverage.rebuilt, false);
  assert.equal(seen.length, 2);
  await assert.rejects(
    core.planWithCoverage(async () => {
      throw Error('budget exhausted');
    }, scenario),
    /budget/,
  );
});
