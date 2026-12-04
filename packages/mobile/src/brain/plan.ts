// Checklist (plan) contract. Copied from src/protocol/plan.ts planSchema/validatePlan (2026-10-09) so the mobile
// package does not import the web engine's browser schemas; semantics unchanged: every obligation quotes the request.
import { z } from 'zod';
import type { Ask } from './model.js';

export const planSchema = z
  .object({
    obligations: z
      .array(
        z
          .object({
            id: z.string().min(1),
            kind: z.enum(['action', 'observation', 'comparison', 'constraint']),
            requirement: z.string().min(1),
            sourceQuote: z.string().min(1),
            phase: z.enum(['checkpoint', 'final', 'throughout']),
            dependsOn: z.array(z.string()),
            preconditions: z.array(z.string()).optional(),
          })
          .strict(),
      )
      .min(1)
      .max(40),
  })
  .strict();
export type Plan = z.infer<typeof planSchema>;

/** Quote grounding tolerates what a model changes when it copies text: curly vs straight quotes and apostrophes, dashes,
 * ellipses, runs of whitespace and case — never the words themselves (b3: a plan was refused three times because the
 * model wrote “Welcome to Gesture Lab” with curly quotes). */
export const quoteNorm = (t: string) =>
  t
    .replace(/[\u201c\u201d\u201e\u00ab\u00bb]/g, '"')
    .replace(/[\u2018\u2019\u201a]/g, "'")
    .replace(/[\u2013\u2014\u2212]/g, '-')
    .replace(/\u2026/g, '...')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();

export function validatePlan(raw: unknown, scenario: string): Plan {
  const plan = planSchema.parse(raw),
    ids = new Set(plan.obligations.map((o) => o.id));
  if (ids.size !== plan.obligations.length) throw Error('Duplicate requirement ID');
  const issues: string[] = [];
  for (const o of plan.obligations) {
    // (a clause quoted as a sentence ends with a period the request does not have there: "Shake the phone once." from
    // "Shake the phone once and, …" — three plans refused, an engine error, gate-1029a compose-android-device-lifecycle)
    const q = quoteNorm(o.sourceQuote).replace(/[\s.,;:!?]+$/, '');
    if (!scenario.includes(o.sourceQuote) && !(q && quoteNorm(scenario).includes(q)))
      issues.push('Requirement quote is not in the original request: ' + o.id);
    for (const field of ['dependsOn', 'preconditions'] as const)
      for (const d of o[field] ?? [])
        if (!ids.has(d) || d === o.id)
          issues.push(
            'Invalid dependency: ' +
              o.id +
              '.' +
              field +
              ' contains ' +
              JSON.stringify(d) +
              '; use an exact other obligation ID, not explanatory text',
          );
  }
  if (issues.length) throw Error(issues.join('; '));
  const visit = (id: string, p: string[]) => {
    if (p.includes(id)) throw Error('Cyclic dependencies');
    const o = plan.obligations.find((x) => x.id === id)!;
    for (const d of [...o.dependsOn, ...(o.preconditions ?? [])]) visit(d, [...p, id]);
  };
  for (const id of ids) visit(id, []);
  return plan;
}

/** Ask for a plan; on validation failure ask once more with the errors (never relaxes source grounding). */
export async function requestValidPlan(
  ask: Ask,
  prompt: string,
  originalRequest: string,
  input: Record<string, unknown>,
): Promise<Plan> {
  let candidate = await ask(prompt, input, 'plan');
  for (let attempt = 0; ; attempt++) {
    try {
      return validatePlan(candidate, originalRequest);
    } catch (error) {
      if (attempt >= 2) throw error;
      candidate = await ask(
        prompt,
        {
          ...input,
          originalRequest,
          previous: candidate,
          validationError: String(error),
          instruction:
            'Correct every listed validation error together. dependsOn and preconditions contain exact other obligation IDs only. Copy sourceQuote exactly from originalRequest, including case and punctuation. Preserve all original requirements, values and constraints.',
        },
        'plan-validation-repair',
      );
    }
  }
}
