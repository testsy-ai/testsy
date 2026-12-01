import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyDrift, routeKey } from '../src/warm/core.js';

// A lock of the IKEA shape: home → search (navigates) → product (navigates) → details tabs → returns policy (navigates).
const sig = (name: string) => ({
  tag: 'button',
  role: 'button',
  name,
  text: name,
  sig: {},
  ordinal: 0,
  structureKey: 'k',
});
const act = (
  id: string,
  name: string,
  navigated: boolean,
  urlAfterPath: string | null,
  selection: 'identity' | 'position' | 'choice' | 'not-applicable' = 'identity',
) => ({
  id,
  kind: 'act' as const,
  action: { type: 'click' },
  intent: {},
  requirements: [],
  checkpoint: false,
  target: sig(name),
  selection,
  optional: false,
  reason: '',
  expect: { navigated, urlAfterPath },
});
const lock = {
  request: { url: 'https://www.ikea.com/au/en/', scenario: 'x' },
  coldMs: 147_000,
  steps: [
    act('a1', 'Search', false, null),
    act('a2', 'Submit search', true, '/au/en/search/'),
    act('a3', 'LAGKAPTEN desk', true, '/au/en/p/lagkapten-alex-desk-white-s79431983/', 'position'),
    act('a4', 'Product details', false, null),
    act('a5', 'Measurements', false, null),
    act('a6', 'Returns policy', true, '/au/en/customer-service/returns-claims/return-policy/'),
  ],
} as any;
const present = (names: string[]) => (t: any) => ({
  status: names.includes(t.name) ? 'unique' : 'missing',
});

test('routeKey: ids and numbers generalise, different paths do not', () => {
  assert.equal(
    routeKey('https://www.ikea.com/au/en/p/lagkapten-alex-desk-white-s79431983/'),
    routeKey('https://www.ikea.com/au/en/p/alex-desk-s49220495/?x=1'),
  );
  assert.notEqual(
    routeKey('https://www.ikea.com/au/en/'),
    routeKey('https://www.ikea.com/au/en/region-select/'),
  );
  assert.equal(routeKey(null), null);
});
test('drift: one missing control on an otherwise intact page is subtle (overlay / renamed label → repair)', () => {
  // a4 missing on the product page; a5 (same page) still there, route unchanged, first divergence, well under cold time.
  const d = classifyDrift(
    lock,
    3,
    'https://www.ikea.com/au/en/p/alex-desk-s49220495/',
    present(['Measurements', 'Returns policy']),
    ['a4'],
    30_000,
  );
  assert.equal(d.big, false);
  assert.equal(d.routeChanged, false);
  assert.deepEqual(d.neighbours, { total: 2, missing: 0, ids: [] });
});
test('drift: the page is a different route now → big', () => {
  // a1 (home search) missing and the browser is on a region chooser instead of the home page.
  const d = classifyDrift(
    lock,
    0,
    'https://www.ikea.com/au/en/region-select/',
    present([]),
    ['a1'],
    12_000,
  );
  assert.equal(d.big, true);
  assert.match(d.reasons[0], /different route/);
});
test('drift: most saved controls of the page gone → big; one gone → subtle', () => {
  const gone = classifyDrift(
    lock,
    3,
    'https://www.ikea.com/au/en/p/alex-desk-s49220495/',
    present([]),
    ['a4'],
    30_000,
  );
  assert.equal(gone.big, true);
  assert.match(gone.reasons[0], /2 of 2 other saved controls/);
  const one = classifyDrift(
    lock,
    3,
    'https://www.ikea.com/au/en/p/alex-desk-s49220495/',
    present(['Returns policy']),
    ['a4'],
    30_000,
  );
  assert.equal(one.big, false);
});
test('drift: a second diverged step, or a replay already slower than the cold run → big', () => {
  const second = classifyDrift(
    lock,
    4,
    'https://www.ikea.com/au/en/p/alex-desk-s49220495/',
    present(['Product details', 'Returns policy']),
    ['a2', 'a5'],
    40_000,
  );
  assert.equal(second.big, true);
  assert.match(second.reasons[0], /2 saved steps no longer match/);
  const slow = classifyDrift(
    lock,
    4,
    'https://www.ikea.com/au/en/p/alex-desk-s49220495/',
    present(['Product details', 'Returns policy']),
    ['a5'],
    150_000,
  );
  assert.equal(slow.big, true);
  assert.match(slow.reasons[0], /longer than the cold run/);
  const older = classifyDrift(
    { ...lock, coldMs: undefined },
    4,
    'https://www.ikea.com/au/en/p/alex-desk-s49220495/',
    present(['Product details', 'Returns policy']),
    ['a5'],
    140_000,
  );
  assert.equal(
    older.big,
    false,
    'no cold time recorded (older lock): a typical cold run (150 s) is the budget',
  );
  assert.equal(
    classifyDrift(
      { ...lock, coldMs: undefined },
      4,
      'https://www.ikea.com/au/en/p/alex-desk-s49220495/',
      present(['Product details', 'Returns policy']),
      ['a5'],
      160_000,
    ).big,
    true,
  );
});
test('drift: a checkpoint mismatch on the page the step navigated to is a repair, not a route change', () => {
  // a2 (submit search) navigated to the search route as in the passed run, but the query is wrong: same route, state problem.
  const d = classifyDrift(
    lock,
    1,
    'https://www.ikea.com/au/en/search/?q=sofa',
    present([]),
    ['a2'],
    20_000,
  );
  assert.equal(d.big, false);
  assert.equal(d.routeChanged, false);
  assert.equal(d.neighbours.total, 0);
});
