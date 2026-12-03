/**
 * agent.assert's judge: a claim about the page now, decided from its screenshot and aria snapshot. A claim is often
 * several conditions at once (a value, an order, a range, a count): judged as one sentence, a model can fail a true
 * claim on a slip of arithmetic or pass a false one on its first half. So the judge writes each condition with what the
 * page shows for it, works out counts, sums, orders and ranges explicitly, and the verdict follows those lines.
 */
import { z } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';
import type { Ask } from '../model/ask.js';

const verdict = z.object({
  conditions: z
    .array(
      z.object({
        condition: z.string(),
        observed: z.string(),
        holds: z.boolean(),
      }),
    )
    .min(1)
    .max(12),
  verdict: z.enum(['passed', 'failed', 'blocked']),
  // The page shows a loading state (spinner, skeleton, "Loading…") where the claim's content belongs.
  loading: z.boolean(),
  reason: z.string(),
  evidence: z.string(),
});
const ASSERT = `You check ONE claim about the current state of a web page, from its screenshot and its aria snapshot.
First split the claim into the conditions it states (each value, relation, count, order or range it asserts). For each,
write what the page shows for it and whether it holds. Work out counts, sums, orders and ranges explicitly from the
values on the page; do not judge a condition by its wording alone. Words that say what the test did earlier ("the time
zone that was just saved", "the name entered above", "after submitting") only identify the value: they are not
conditions, since the page has no reason to show its own history.
passed: every condition holds. failed: at least one does not (reason names it and what the page shows instead).
loading=true when the page shows a loading state (a spinner, a skeleton, "Loading…") where the claim's content belongs;
the step looks again until it settles, and content that never arrives fails the claim. blocked: the page cannot show it
for a reason outside the product (a sign-in wall, a browser error page). Judge only what is visible now; never assume. evidence: quote the visible text or describe the region your verdict rests on.`;

/** The verdict on a claim: the condition lines decide (a verdict that contradicts its own lines takes theirs; blocked
 * stays blocked). */
export async function judgeClaim(
  ask: Ask,
  claim: string,
  input: Record<string, unknown>,
  image: { id: string; path: string },
) {
  const r = verdict.parse(
    await ask(
      ASSERT,
      { claim, ...input, responseSchema: zodToJsonSchema(verdict) },
      'agent-assert',
      [image],
    ),
  );
  const holds = r.conditions.every((c) => c.holds);
  const decided = r.verdict === 'blocked' ? 'blocked' : holds ? 'passed' : 'failed';
  const failing = r.conditions.find((c) => !c.holds);
  return {
    ...r,
    verdict: decided as typeof r.verdict,
    reason:
      decided === 'failed' && r.verdict === 'passed' && failing
        ? `${failing.condition}: the page shows ${failing.observed}`
        : r.reason,
  };
}
