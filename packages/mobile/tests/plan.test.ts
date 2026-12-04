import { test } from 'node:test';
import assert from 'node:assert/strict';
import { quoteNorm, validatePlan } from '../src/brain/plan.js';

const scenario =
  'On the Device tab: tap Sign in. Verify that the user then receives a welcome notification ("Welcome to Gesture Lab"). Then tap Submit order — verify an "Order shipped" notification arrives.';
const ob = (id: string, sourceQuote: string) => ({
  id,
  kind: 'action',
  requirement: id,
  sourceQuote,
  phase: 'checkpoint',
  dependsOn: [],
});

test('quote grounding tolerates curly quotes, dashes and whitespace, not different words', () => {
  assert.equal(quoteNorm('a “Welcome to Gesture Lab” —  b'), 'a "welcome to gesture lab" - b');
  const ok = validatePlan(
    {
      obligations: [
        ob('welcome', 'welcome notification (“Welcome to Gesture Lab”)'),
        ob('shipped', 'tap Submit order – verify an “Order shipped” notification'),
      ],
    },
    scenario,
  );
  assert.equal(ok.obligations.length, 2);
  assert.throws(
    () => validatePlan({ obligations: [ob('x', 'a goodbye notification')] }, scenario),
    /quote is not in the original request: x/,
  );
});

test('a clause quoted with a sentence-ending period still grounds; other words still do not', () => {
  // gate-1029a compose-android-device-lifecycle: "Shake the phone once." from "Shake the phone once and, unless …"
  const s =
    'Open Device. Shake the phone once and, unless the Shakes line says unavailable, verify Shakes: 1.';
  assert.equal(
    validatePlan({ obligations: [ob('shake_once', 'Shake the phone once.')] }, s).obligations
      .length,
    1,
  );
  assert.throws(
    () => validatePlan({ obligations: [ob('x', 'Shake the phone twice.')] }, s),
    /quote is not in the original request: x/,
  );
});
