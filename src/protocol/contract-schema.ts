/** The schemas of a contract (its checks and what proves them) and of an audit, and the types they define. */
import { z } from 'zod';

export const obligationSchema = z.object({
  id: z.string().min(1),
  requirement: z.string().min(1),
  kind: z.enum(['action', 'observation', 'comparison', 'constraint']),
  phase: z
    .enum(['precondition', 'checkpoint', 'final', 'throughout'])
    .describe(
      'When the original request requires this check; preconditions are checked BEFORE the action that changes them, not again as final outcomes.',
    ),
  sourceQuote: z
    .string()
    .min(1)
    .optional()
    .describe(
      'Exact verbatim clause from the ORIGINAL user request supporting this check. Do not add location/order restrictions absent from that clause.',
    ),
  dependsOn: z
    .array(z.string())
    .optional()
    .describe(
      'Earlier required checks whose state must be established before this action changes or removes it; use only dependencies required by the original request.',
    ),
  field: z.enum(['text', 'number', 'identity', 'state', 'boolean', 'predicate']),
  operator: z.enum(['equals', 'not_equals', 'contains', 'not_contains', 'gt', 'gte', 'lt', 'lte']),
  expected: z
    .string()
    .nullable()
    .describe(
      'Only an explicit literal from the ORIGINAL user requirement; never copy a current page value here. Null means compare with an earlier fresh observation.',
    ),
  multiplier: z.number().finite().positive(),
  crossPage: z.boolean(),
});

export const contractSchema = z.object({ obligations: z.array(obligationSchema).min(1).max(40) });

export const liveContractSchema = z.object({
  obligations: z
    .array(
      obligationSchema.extend({ sourceQuote: z.string().min(1), dependsOn: z.array(z.string()) }),
    )
    .min(1)
    .max(40),
});

export type Contract = z.infer<typeof contractSchema>;

export const refSchema = z.object({
  event: z
    .number()
    .int()
    .nonnegative()
    .describe(
      'Event for a raw pointer. A captured fact ID already encodes its authoritative event.',
    ),
  pointer: z
    .string()
    .describe(
      'Prefer a captured fact ID (#e13f42) copied from the catalogue. Alternatively an exact JSON pointer into this event data. Never guess indices.',
    ),
  quote: z
    .string()
    .nullable()
    .describe(
      'Exact observed textual substring, or null for the full scalar. Always null for numbers, booleans and identity URLs. Never paraphrase.',
    ),
});

export type FactRef = z.infer<typeof refSchema>;

export const auditSchema = z.object({
  coverageComplete: z.boolean(),
  omissions: z.array(z.string()),
  checks: z.array(
    z.object({
      id: z.string(),
      status: z.enum(['verified', 'missing', 'mismatch']),
      reason: z.string(),
      evidence: z.array(refSchema),
      comparison: z.object({ left: refSchema, right: refSchema.nullable() }).nullable(),
    }),
  ),
});

export type Audit = z.infer<typeof auditSchema>;

export interface Evidence {
  beforeEvent?: number;
  id: number;
  atMs: number;
  url?: string;
  label: unknown;
  data?: any;
  screenshot?: string;
  result?: any;
  captureError?: string;
}
