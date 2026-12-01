import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PLAN_PROMPT, COVERAGE_PROMPT, validatePlan } from '../src/protocol/plan.js';

test('planning separates automatic evidence mechanics from requested QA outcomes', () => {
  assert.match(
    PLAN_PROMPT,
    /omit automatic recording notes from QA requirement text unless the user requests recording itself as an outcome/,
  );
  assert.match(
    COVERAGE_PROMPT,
    /automatic screenshots or logs is evidence mechanics, not an added success condition/,
  );
  assert.match(COVERAGE_PROMPT, /do not flag it merely because the user did not request recording/);
  assert.match(
    COVERAGE_PROMPT,
    /Reject a separate recording assertion or gate only when it adds an unrequested outcome or restriction/,
  );
});

test('ordinary workflow checkpoints may precede mutations without inventing independent-check gates', () => {
  for (const prompt of [PLAN_PROMPT, COVERAGE_PROMPT]) {
    assert.match(prompt, /natural execution sequence within one requested workflow is allowed/i);
    assert.match(prompt, /before a dependent mutation, removal, or navigation would change/);
    assert.match(prompt, /independent checks/);
    assert.match(prompt, /sentence order/);
  }
  assert.match(PLAN_PROMPT, /does not require the user to say before or then/);
  assert.match(
    COVERAGE_PROMPT,
    /Do not flag such a sequence merely because its dependency is not stated literally/,
  );
  assert.match(PLAN_PROMPT, /must not block read-only exploration needed to establish it/);
  assert.match(
    COVERAGE_PROMPT,
    /preserve every explicitly requested source, order and restriction/,
  );
  assert.match(COVERAGE_PROMPT, /A verbatim sourceQuote does not justify a stronger requirement/);
});

test('workflow clarification preserves structural planning guards and original source quotes', () => {
  const request =
    'Start on the homepage. Open the selected report and verify its total is 18. Change grouping and verify the updated total. Do not publish.';
  const plan = {
    obligations: [
      {
        id: 'home',
        kind: 'action',
        requirement: 'Start on the homepage; its screenshot is recorded automatically.',
        sourceQuote: 'Start on the homepage',
        phase: 'checkpoint',
        dependsOn: [],
        preconditions: [],
      },
      {
        id: 'baseline',
        kind: 'observation',
        requirement: 'Open the selected report and verify its total is 18',
        sourceQuote: 'Open the selected report and verify its total is 18',
        phase: 'checkpoint',
        dependsOn: [],
        preconditions: ['home'],
      },
      {
        id: 'mutate',
        kind: 'action',
        requirement: 'Change grouping',
        sourceQuote: 'Change grouping',
        phase: 'checkpoint',
        dependsOn: [],
        preconditions: ['baseline'],
      },
      {
        id: 'updated',
        kind: 'observation',
        requirement: 'Verify the updated total',
        sourceQuote: 'verify the updated total',
        phase: 'checkpoint',
        dependsOn: [],
        preconditions: ['mutate'],
      },
      {
        id: 'no-publish',
        kind: 'constraint',
        requirement: 'Do not publish',
        sourceQuote: 'Do not publish',
        phase: 'throughout',
        dependsOn: [],
        preconditions: [],
      },
    ],
  };
  assert.deepEqual(validatePlan(plan, request), plan);
  const invalid = structuredClone(plan);
  invalid.obligations[2].preconditions = ['baseline if correct'];
  assert.throws(() => validatePlan(invalid, request), /Invalid dependency/);
  const cycle = structuredClone(plan);
  cycle.obligations[0].preconditions = ['mutate'];
  assert.throws(() => validatePlan(cycle, request), /Cyclic dependencies/);
  const unrelatedQuote = structuredClone(plan);
  unrelatedQuote.obligations[1].sourceQuote = 'Verify its total is 20';
  assert.throws(
    () => validatePlan(unrelatedQuote, request),
    /Requirement quote is not in the original request/,
  );
  assert.throws(
    () => validatePlan({ obligations: [{ ...plan.obligations[0], x: 100, y: 200 }] }, request),
    /Unrecognized key/,
  );
  assert.equal(
    plan.obligations[1].requirement,
    'Open the selected report and verify its total is 18',
  );
  assert.equal(plan.obligations[4].requirement, 'Do not publish');
});
