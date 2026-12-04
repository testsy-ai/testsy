import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pickVerifyImages } from '../src/brain/verify-images.js';

test("a final check of many ids keeps the early obligation's own screens, including the screen before its save", () => {
  // bench gate-1028b-again rn calendar-browser: add_event was saved at step-04 from a prefilled sheet (o4).
  const steps = [
    { id: 'step-04', tree: 'o4', after: true, requirements: ['add_event'] },
    ...Array.from({ length: 12 }, (_, i) => ({
      id: `step-${10 + i}`,
      tree: `o${10 + i}`,
      after: true,
      requirements: [`r${i % 9}`],
    })),
  ];
  const ids = ['add_event', ...Array.from({ length: 9 }, (_, i) => `r${i}`)];
  const got = pickVerifyImages({ ids, current: 'o40', base: 12, captures: [], steps });
  assert.equal(got[0], 'o40');
  assert.ok(got.includes('step-04-after') && got.includes('o4'), got.join(','));
  assert.equal(got.length, 22);
});

test('a check of one id keeps the base cap and fills it with the other captures', () => {
  const got = pickVerifyImages({
    ids: ['a'],
    current: 'o9',
    base: 12,
    captures: [
      { observation: 'o2', requirementIds: ['b'] },
      { observation: 'o5', requirementIds: ['a'] },
    ],
    steps: [{ id: 'step-03', tree: 'o3', after: true, requirements: ['a'] }],
  });
  assert.deepEqual(got, ['o9', 'o5', 'step-03-after', 'o3', 'o2']);
});
