/** How a visual review's answer is checked: the check and audit schemas, and the validation that rejects an answer its evidence does not support. */
import { z } from 'zod';
import { correctionSchema } from './capture-corrections.js';
import { zodToJsonSchema } from 'zod-to-json-schema';

export const checkSchema = z
  .object({
    id: z.string(),
    status: z.enum(['verified', 'mismatch', 'missing', 'agent_error']),
    reason: z.string().min(1).max(1200),
    sources: z.array(z.string()),
  })
  .strict();

export type Check = z.infer<typeof checkSchema>;

export const auditSchema = z
  .object({
    checks: z.array(checkSchema),
    corrections: z.array(correctionSchema).max(12).optional(),
  })
  .strict();

export type ReviewIssue = {
  id: string;
  code: string;
  detail: string;
  previous: unknown;
  rejectedSources?: string[];
};

export type ReviewResult = {
  checks: Check[];
  issues: ReviewIssue[];
  ignoredIds: string[];
  corrections?: z.infer<typeof correctionSchema>[];
  sourceReadbacks?: z.infer<typeof correctionSchema>[];
  correctionDiagnostics?: { captureId: string; reason: string }[];
};

export class ReviewValidationError extends Error {
  constructor(readonly result: ReviewResult) {
    super('Invalid verification: ' + result.issues.map((i) => i.id + ': ' + i.detail).join('; '));
  }
}

/** Validate record structure and source existence; evidence sufficiency belongs to Luna. */
export function validateReviewResponse(
  input: {
    assigned: { id: string }[];
    captures: { id: string }[];
    sourceScreenshots: { id: string }[];
    trace: { id: string }[];
    files?: { id: string }[];
  },
  raw: unknown,
): ReviewResult {
  const ids = input.assigned.map((o) => o.id),
    sources = new Set(
      [...input.captures, ...input.sourceScreenshots, ...input.trace, ...(input.files ?? [])].map(
        (s) => s.id,
      ),
    );
  const rows = Array.isArray((raw as any)?.checks) ? ((raw as any).checks as unknown[]) : [];
  const result: ReviewResult = {
    checks: [],
    issues: [],
    ignoredIds: rows
      .map((c: any) => c?.id)
      .filter((id: any) => typeof id === 'string' && !ids.includes(id)),
  };
  for (const id of ids) {
    const matches = rows.filter((c: any) => c?.id === id);
    const issue = (code: string, detail: string, previous: unknown, rejectedSources?: string[]) =>
      result.issues.push({
        id,
        code,
        detail,
        previous,
        ...(rejectedSources ? { rejectedSources } : {}),
      });
    if (matches.length !== 1) {
      issue(
        matches.length ? 'duplicate_check' : 'missing_check',
        'Return exactly one check for ' + id,
        matches,
      );
      continue;
    }
    const parsed = checkSchema.safeParse(matches[0]);
    if (!parsed.success) {
      issue(
        'malformed_check',
        parsed.error.issues.map((i) => i.path.join('.') + ': ' + i.message).join('; '),
        matches[0],
      );
      continue;
    }
    const c = parsed.data,
      unknown = c.sources.filter((s) => !sources.has(s));
    if (unknown.length) {
      issue('unknown_source', 'Citations were not supplied: ' + unknown.join(', '), c, unknown);
      continue;
    }
    if (c.status !== 'missing' && !c.sources.length) {
      issue(
        'missing_sources',
        'A conclusion needs citations to supplied evidence. If evidence is insufficient, return missing with the exact gap.',
        c,
      );
      continue;
    }
    result.checks.push(c);
  }
  return result;
}

/** Disputed verdicts must reread original evidence without anchoring on model transcriptions. */
export function sourceOnlyReviewInput(input: any) {
  const { previousConclusion, consistencyIssues, repairIssues, ...rest } = input;
  return {
    ...rest,
    reviewBasis:
      'Return a corrections array containing your independently read complete values for the supplied captures used in your conclusions (captureId, sourceId, value, reason). You cannot see the old values; do not try to decide whether they changed. The engine compares and records changes. Omit unreadable captures and name the evidence gap in checks. Independent source reading: earlier model values and diagnoses are deliberately withheld. Each consistencyIssues.reviewQuestion is an untrusted disputed hypothesis, not a fact or requested answer: address that specific question from original pixels and the unchanged original request, and preserve unsupported or contrary evidence. State exact observed values in the reason. Preserve actual differences; do not assume a previous review was right or wrong.',
    responseSchema: zodToJsonSchema(
      auditSchema.extend({ corrections: z.array(correctionSchema).max(12) }),
    ),
    captures: input.captures.map((c: any) => ({
      id: c.id,
      requirements: c.requirements,
      kind: c.kind,
      property: c.property,
      bbox: c.bbox,
      contextBox: c.contextBox,
      observation: c.observation,
      revision: c.revision,
      tab: c.tab,
      url: c.url,
      source: c.source,
      originActionId: c.originActionId,
      sourceCaptureIds: c.sourceCaptureIds,
    })),
    trace: input.trace.map((t: any) => ({
      id: t.id,
      requirements: t.requirements,
      action: t.action,
      op: t.op,
      before: t.before,
      after: t.after,
      tab: t.tab,
      url: t.url,
      status: t.status,
      actual: t.actual,
      error: t.error,
    })),
    uiWarnings: input.uiWarnings.map((w: any) => ({
      id: w.id,
      observation: w.observation,
      screenshot: w.screenshot,
    })),
    ...(previousConclusion
      ? {
          previousConclusion: {
            id: previousConclusion.id,
            status: previousConclusion.status,
            sources: previousConclusion.sources,
          },
        }
      : {}),
    ...(consistencyIssues?.length
      ? {
          consistencyIssues: consistencyIssues.map((i: any) => ({
            requirementId: i.requirementId,
            sourceQuote: i.sourceQuote,
            reviewQuestion: i.reason,
          })),
        }
      : {}),
    ...(repairIssues
      ? { repairIssues: repairIssues.map(({ previous, ...issue }: any) => issue) }
      : {}),
  };
}
