/** The warm lock's schema: the steps a passed run took and the signatures of the elements they used. */
import { z } from 'zod';
import { planSchema } from '../protocol/controller.js';

/** warm lock: the ordered steps a passed cold run actually executed, each
 * bound to the semantic signature of the element it used. No coordinates, no
 * site rules, no historical values as expectations. Assertions always come from
 * the current run's captures through the unchanged verifier.
 */
export const elementSignatureSchema = z
  .object({
    tag: z.string(),
    role: z.string().nullable(),
    name: z.string(),
    text: z.string(),
    href: z.string().optional(),
    landmark: z.string().optional(),
    frame: z.string().optional(),
    sig: z
      .object({
        id: z.string().optional(),
        classes: z.array(z.string()).optional(),
        testid: z.string().optional(),
        attrName: z.string().optional(),
        type: z.string().optional(),
      })
      .default({}),
    ordinal: z.number().int().nonnegative().default(0),
    structureKey: z.string(),
    anchor: z
      .object({ key: z.string(), index: z.number().int().nonnegative() })
      .strict()
      .optional(),
    generated: z.boolean().optional(),
  })
  .strict();

export type StepSignature = z.infer<typeof elementSignatureSchema>;

export const boxS = z
  .object({ x: z.number(), y: z.number(), width: z.number(), height: z.number() })
  .strict();

export const relS = z.object({ fx: z.number(), fy: z.number() }).strict();

/** Element hosting a coordinate step's point (canvas, map, iframe or the element itself) plus the point relative to it. */
export const hostAnchorSchema = z
  .object({
    tag: z.string(),
    id: z.string().optional(),
    cls: z.array(z.string()),
    index: z.number().int(),
    src: z.string().optional(),
    box: boxS,
  })
  .strict();

export const pointAnchorSchema = z
  .object({
    host: hostAnchorSchema,
    from: relS,
    to: relS.optional(),
    via: z.array(relS).max(16).optional(),
  })
  .strict();

export const actStepSchema = z
  .object({
    id: z.string(),
    kind: z.literal('act'),
    anchor: pointAnchorSchema.optional(),
    action: z.record(z.any()),
    intent: z.record(z.any()),
    requirements: z.array(z.string()),
    checkpoint: z.boolean(),
    target: elementSignatureSchema.nullable(),
    selection: z.enum(['identity', 'position', 'choice', 'not-applicable']),
    optional: z.boolean(),
    reason: z.string(),
    visual: z
      .object({
        path: z.string(),
        box: z
          .object({ x: z.number(), y: z.number(), width: z.number(), height: z.number() })
          .strict(),
        cropped: z.boolean(),
        viewportBox: z
          .object({ x: z.number(), y: z.number(), width: z.number(), height: z.number() })
          .strict()
          .optional(),
      })
      .strict()
      .optional(),
    expect: z
      .object({
        navigated: z.boolean(),
        urlAfterPath: z.string().nullable(),
        params: z.record(z.string()).optional(),
        state: z
          .object({
            checked: z.boolean().optional(),
            selected: z.boolean().optional(),
            pressed: z.boolean().optional(),
            value: z.string().optional(),
          })
          .strict()
          .optional(),
        outcome: z.string().optional(),
      })
      .strict(),
  })
  .strict();

export /** A screenshot-sourced reading (canvas/chart/map value): replayed by re-reading the same region of the same host afresh. */
const visualCaptureStepSchema = z
  .object({
    id: z.string(),
    kind: z.literal('vcapture'),
    name: z.string(),
    requirements: z.array(z.string()),
    captureKind: z.enum(['value', 'element']),
    subject: z.string(),
    property: z.string(),
    context: z.string(),
    anchor: z
      .object({
        host: hostAnchorSchema,
        rel: z.object({ fx: z.number(), fy: z.number(), fw: z.number(), fh: z.number() }).strict(),
      })
      .strict(),
  })
  .strict();

export const captureStepSchema = z
  .object({
    id: z.string(),
    kind: z.literal('capture'),
    name: z.string(),
    requirements: z.array(z.string()),
    captureKind: z.enum(['value', 'element']),
    subject: z.string(),
    property: z.string(),
    context: z.string(),
    targets: z.array(elementSignatureSchema).min(1).max(6),
    sourceCaptureIds: z.array(z.string()).optional(),
  })
  .strict();

export const warmLockSchema = z
  .object({
    version: z.literal('v11-warm-1'),
    id: z.string(),
    coldRunId: z.string(),
    coldOut: z.string(),
    request: z
      .object({ url: z.string(), scenario: z.string(), device: z.any().optional() })
      .strict(),
    contract: planSchema,
    integrity: z.object({ requestHash: z.string(), contractHash: z.string() }).strict(),
    steps: z
      .array(
        z.discriminatedUnion('kind', [actStepSchema, captureStepSchema, visualCaptureStepSchema]),
      )
      .min(1),
    compile: z
      .object({
        calls: z.number(),
        classifications: z.array(z.any()),
        skipped: z.array(z.object({ id: z.string(), reason: z.string() }).strict()).default([]),
      })
      .strict(),
    coldMs: z.number().optional(),
  })
  .strict();

export type WarmLock = z.infer<typeof warmLockSchema>;

export type ActStep = z.infer<typeof actStepSchema>;

export type CaptureStep = z.infer<typeof captureStepSchema>;

export type VisualCaptureStep = z.infer<typeof visualCaptureStepSchema>;

export type WarmMode = 'warm' | 'guided' | 'cold-only';
