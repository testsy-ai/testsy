import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { CONSISTENCY_PROMPT, reviewFinalConsistency } from '../src/evidence/consistency.js';
import type { Check } from '../src/evidence/evidence.js';

const scenario = 'Keep the same item after changing quantity. Do not check out.';
const plan = {
  obligations: [
    {
      id: 'item',
      kind: 'comparison',
      requirement: 'Keep the same item after changing quantity',
      sourceQuote: 'Keep the same item after changing quantity',
      phase: 'checkpoint',
      dependsOn: [],
    },
    {
      id: 'restriction',
      kind: 'constraint',
      requirement: 'Do not check out',
      sourceQuote: 'Do not check out',
      phase: 'throughout',
      dependsOn: [],
    },
  ],
};
const checks: Check[] = [
  {
    id: 'item',
    status: 'verified',
    reason: 'The same selected Alpha is retained at the requested checkpoint, with quantity two',
    sources: ['c0', 'c1'],
  },
  {
    id: 'restriction',
    status: 'verified',
    reason: 'The recorded execution contains no checkout action',
    sources: ['a1', 'a2'],
  },
];
const args: any = {
  scenario,
  plan,
  captures: [{ id: 'c0', value: 'A stale capture reading' }],
  trace: [{ id: 'a1', caption: 'A historical browser action' }],
  consistencyIssues: [],
};
const clear = { issues: [], uncoveredRequirements: [] };
const issue = (overrides: Record<string, unknown> = {}) => ({
  requirementId: 'item',
  reason: 'The verified status conflicts with the current conclusion',
  sourceQuote: 'Keep the same item',
  conclusionEvidence: [{ checkId: 'item', quote: 'The same selected Alpha is retained' }],
  ...overrides,
});

test('saved Decathlon final audit retains the entire contract and accepted conclusions, never stale capture interpretation', async () => {
  const fixture = JSON.parse(
    await readFile(
      new URL('./fixtures/shared-decathlon-final-contract.json', import.meta.url),
      'utf8',
    ),
  );
  assert.equal(fixture.staleCapture.id, 'c1');
  assert.match(fixture.staleCapture.uncertainty, /inferred/);
  assert.match(
    fixture.conclusions.find((c: Check) => c.id === 'O4').reason,
    /matching the selected beige variant/,
  );
  const saved: any = {
    scenario: fixture.originalRequest,
    plan: fixture.plan,
    captures: [fixture.staleCapture],
    trace: [fixture.historicalAction],
    consistencyIssues: [],
    views: [{ id: 's25' }],
    current: { id: 's90' },
    sourceRecheck: { oldValue: 'Beige inferred' },
    previousIssues: fixture.previousIssues,
  };
  const before = JSON.stringify(saved),
    beforeChecks = JSON.stringify(fixture.conclusions);
  let calls = 0;
  const result = await reviewFinalConsistency(
    saved,
    fixture.conclusions,
    async (prompt, input, purpose, images) => {
      calls++;
      assert.equal(purpose, 'final-consistency');
      assert.equal(images, undefined);
      assert.equal(prompt, CONSISTENCY_PROMPT);
      assert.deepEqual(
        Object.keys(input).sort(),
        [
          'conclusions',
          'originalRequest',
          'plan',
          'previousUncoveredRequirements',
          'responseSchema',
        ].sort(),
      );
      assert.equal(input.originalRequest, fixture.originalRequest);
      assert.deepEqual(input.plan, fixture.plan);
      assert.deepEqual(input.conclusions, fixture.conclusions);
      assert.match(
        input.originalRequest,
        /Do not check out, create an account or enter personal details/,
      );
      assert.match(
        input.originalRequest,
        /do not silently select a different product after adding it/,
      );
      assert.equal(input.plan.obligations.length, 10);
      assert.deepEqual(input.previousUncoveredRequirements, []);
      assert.deepEqual(
        input.responseSchema.properties.issues.items.properties.requirementId.enum,
        fixture.plan.obligations.map((o: any) => o.id),
      );
      const checkIdSchema =
        input.responseSchema.properties.issues.items.properties.conclusionEvidence.items.properties
          .checkId;
      const checkIdDefinition = checkIdSchema.$ref
        ? checkIdSchema.$ref
            .slice(2)
            .split('/')
            .reduce((node: any, key: string) => node[key], input.responseSchema)
        : checkIdSchema;
      assert.deepEqual(
        checkIdDefinition.enum,
        fixture.plan.obligations.map((o: any) => o.id),
      );
      const encoded = JSON.stringify(input);
      assert.ok(!encoded.includes(fixture.staleCapture.uncertainty));
      assert.equal(input.captures, undefined);
      assert.equal(input.actions, undefined);
      assert.equal(input.previousIssues, undefined);
      assert.equal(input.sourceRecheck, undefined);
      assert.equal(input.responseSchema.properties.resolutions, undefined);
      return clear;
    },
  );
  assert.equal(calls, 1);
  assert.deepEqual(result.issues, []);
  assert.equal(JSON.stringify(saved), before);
  assert.equal(JSON.stringify(fixture.conclusions), beforeChecks);
  // This mocked result qualifies the handoff and isolation, not the model's semantic judgement.
});

test('every original obligation needs exactly one verified source-backed conclusion before final audit', async () => {
  const variants: Check[][] = [
    [],
    [checks[0]],
    [checks[0], checks[0]],
    [checks[0], { ...checks[1], id: 'unknown' }],
    [...checks, checks[0]],
    [checks[0], { ...checks[1], sources: [] }],
    ...(['missing', 'mismatch', 'agent_error'] as const).map((status) => [
      checks[0],
      { ...checks[1], status },
    ]),
  ];
  for (const invalid of variants) {
    let calls = 0;
    await assert.rejects(
      () =>
        reviewFinalConsistency(args, invalid, async () => {
          calls++;
          return clear;
        }),
      /source-verified conclusion/,
    );
    assert.equal(calls, 0);
  }
});

test('unresolved source questions cannot be settled by final audit even when earlier statuses say verified', async () => {
  let calls = 0;
  await assert.rejects(
    () =>
      reviewFinalConsistency(
        {
          ...args,
          consistencyIssues: [
            { requirementId: 'item', reason: 'Check whether Alpha or Beta was actually selected' },
          ],
        },
        checks,
        async () => {
          calls++;
          return clear;
        },
      ),
    /Unresolved source questions/,
  );
  assert.equal(calls, 0);
});

test('a final contradiction must cite the exact current reason and original requested condition', async () => {
  const controls = [
    { value: issue({ requirementId: 'unknown' }), pattern: /Invalid enum value/ },
    {
      value: issue({ sourceQuote: 'An invented condition' }),
      pattern: /exact original-request quote/,
    },
    {
      value: issue({ conclusionEvidence: [{ checkId: 'unknown', quote: 'Alpha' }] }),
      pattern: /Invalid enum value/,
    },
    {
      value: issue({
        conclusionEvidence: [{ checkId: 'item', quote: 'Alpha was replaced by Beta' }],
      }),
      pattern: /current source-verifier conclusion/,
    },
    {
      value: issue({ conclusionEvidence: [{ checkId: 'item', quote: 'A stale capture reading' }] }),
      pattern: /current source-verifier conclusion/,
    },
    { value: issue({ conclusionEvidence: [] }), pattern: /at least 1/ },
    {
      value: issue({
        conclusionEvidence: Array.from({ length: 5 }, () => ({ checkId: 'item', quote: 'Alpha' })),
      }),
      pattern: /at most 4/,
    },
  ];
  for (const control of controls)
    await assert.rejects(
      () =>
        reviewFinalConsistency(args, checks, async () => ({
          issues: [control.value],
          uncoveredRequirements: [],
        })),
      control.pattern,
    );
  await assert.rejects(
    () =>
      reviewFinalConsistency(args, checks, async () => ({
        ...clear,
        resolutions: [{ requirementId: 'item', reason: 'An old objection disappeared' }],
      })),
    /Unrecognized key/,
  );
});

test('a verified status whose current reason says a requested value is wrong remains an explicit contradiction', async () => {
  const request = 'Verify the displayed total is $16.';
  const contradictory: Check = {
    id: 'r',
    status: 'verified',
    reason: 'The displayed total is $8, which does not satisfy the required $16',
    sources: ['c0'],
  };
  const actualIssue = {
    requirementId: 'r',
    reason: 'The verified status conflicts with the explicitly unmet total',
    sourceQuote: request,
    conclusionEvidence: [{ checkId: 'r', quote: 'does not satisfy the required $16' }],
  };
  const result = await reviewFinalConsistency(
    { scenario: request, plan: { obligations: [{ id: 'r', requirement: request }] } } as any,
    [contradictory],
    async () => ({ issues: [actualIssue], uncoveredRequirements: [] }),
  );
  assert.deepEqual(result.issues, [actualIssue]);
  assert.equal(
    contradictory.reason,
    'The displayed total is $8, which does not satisfy the required $16',
  );
});

test('explicit wrong-entity and prohibited-action conclusions cannot disappear as a clear final contract', async () => {
  const changed: Check[] = [
    { ...checks[0], reason: 'The originally selected Alpha was replaced by Beta after adding it' },
    { ...checks[1], reason: 'Checkout was completed in the recorded execution' },
  ];
  const issues = [
    issue({
      reason: 'The current reason explicitly reports a different selected item',
      conclusionEvidence: [{ checkId: 'item', quote: 'Alpha was replaced by Beta' }],
    }),
    {
      requirementId: 'restriction',
      reason: 'Checkout occurred despite the explicit prohibition',
      sourceQuote: 'Do not check out',
      conclusionEvidence: [{ checkId: 'restriction', quote: 'Checkout was completed' }],
    },
  ];
  const result = await reviewFinalConsistency(args, changed, async (_prompt, input) => {
    assert.deepEqual(input.conclusions, changed);
    return { issues, uncoveredRequirements: [] };
  });
  assert.deepEqual(result.issues, issues);
  assert.match(
    CONSISTENCY_PROMPT,
    /All original restrictions, order and identity requirements remain binding/,
  );
});

test('current conclusions retain checkpoint distinctions and source-established label relationships', async () => {
  const request = 'Verify quantity two, then reduce quantity to one and verify the same item.';
  const current: Check[] = [
    {
      id: 'two',
      status: 'verified',
      reason: 'At the quantity-two checkpoint, Alpha Beige has quantity 2 and total $16',
      sources: ['c1'],
    },
    {
      id: 'one',
      status: 'verified',
      reason:
        'At the later quantity-one checkpoint, the same Alpha is labelled ash beige, corresponding to selected Beige; quantity 1 and total $8',
      sources: ['c2'],
    },
  ];
  await reviewFinalConsistency(
    {
      scenario: request,
      plan: { obligations: current.map((c) => ({ id: c.id, requirement: request })) },
    } as any,
    current,
    async (prompt, input) => {
      assert.deepEqual(input.conclusions, current);
      assert.match(prompt, /Intended changes across different checkpoints are not contradictions/);
      assert.match(
        prompt,
        /Do not equate different labels with different identities when the source verifier has established their relationship/,
      );
      return clear;
    },
  );
});

test('unrepresented original work and prior coverage objections remain explicit without invented browser evidence', async () => {
  const extended = { ...args, scenario: scenario + ' Download the receipt.' };
  const uncovered = 'Download the receipt.';
  const result = await reviewFinalConsistency(extended, checks, async (_prompt, input) => {
    assert.equal(input.originalRequest, extended.scenario);
    return { issues: [], uncoveredRequirements: [uncovered] };
  });
  assert.deepEqual(result.uncoveredRequirements, [uncovered]);
  await assert.rejects(
    () =>
      reviewFinalConsistency(
        extended,
        checks,
        async () => ({ ...clear, uncoveredResolutions: [] }),
        [uncovered],
      ),
    /retain or resolve/,
  );
  await assert.rejects(
    () =>
      reviewFinalConsistency(
        extended,
        checks,
        async () => ({
          ...clear,
          uncoveredResolutions: [
            { requirement: 'Invented prior work', reason: 'Invented resolution' },
          ],
        }),
        [uncovered],
      ),
    /unknown prior requirement/,
  );
  await assert.rejects(
    () =>
      reviewFinalConsistency(
        extended,
        checks,
        async () => ({
          issues: [],
          uncoveredRequirements: [uncovered],
          uncoveredResolutions: [
            { requirement: uncovered, reason: 'Simultaneously open and closed' },
          ],
        }),
        [uncovered],
      ),
    /retain or resolve/,
  );
});

test('a review that rewords an open uncovered requirement instead of repeating or resolving it is asked once more, with the slip named', async () => {
  const open = 'Record the heading of the result page.';
  let calls = 0;
  const inputs: any[] = [];
  const result = await reviewFinalConsistency(
    args,
    checks,
    async (_prompt, input) => {
      calls++;
      inputs.push(input);
      if (calls === 1)
        return {
          issues: [],
          uncoveredRequirements: ['Record the heading of the tourism result page.'],
          uncoveredResolutions: [],
        }; // reworded: neither retained nor resolved
      return {
        issues: [],
        uncoveredRequirements: [],
        uncoveredResolutions: [
          { requirement: open, reason: 'The heading is recorded in check item' },
        ],
      };
    },
    [open],
  );
  assert.equal(calls, 2);
  assert.equal(inputs[0].protocolError, undefined);
  assert.match(inputs[1].protocolError, /retain or resolve/);
  assert.match(inputs[1].protocolNote, /EXACTLY/);
  assert.deepEqual(result.uncoveredResolutions, [
    { requirement: open, reason: 'The heading is recorded in check item' },
  ]);
  // A second slip is the engine failure it always was.
  let n = 0;
  await assert.rejects(
    () =>
      reviewFinalConsistency(
        args,
        checks,
        async () => {
          n++;
          return {
            issues: [],
            uncoveredRequirements: ['reworded again'],
            uncoveredResolutions: [],
          };
        },
        [open],
      ),
    /retain or resolve/,
  );
  assert.equal(n, 2);
});
