/**
 * agent.act's own decision format (act mode). A test step needs no evidence trail: no captures, no compare, no verifier,
 * and the test's own expects judge the outcome. So the controller answers with what it does next and one short note,
 * instead of the full decision (page state, goal progress, intention record) a proof run keeps for its verifier. The
 * engine fills the rest in from the note, the observation and the step's goal, and runs the step the same way.
 * Measured on e2e's web benchmark (2026-12-03): the full decision averaged ~1,000 characters of output and 2.7 s a turn,
 * and its schema alone was 22 KB of every turn's input.
 */
import { z } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';
import {
  findOperationSchema,
  probeOperationSchema,
  extractOperationSchema,
} from '../protocol/controller.js';
import { v12ActOperationSchema } from '../protocol/decision.js';

const leanAct = v12ActOperationSchema
  .omit({ requirements: true, fact: true, checkpoint: true, sourceCaptureIds: true })
  .extend({ expect: z.string().max(200) })
  .strict();

export const actDecisionSchema = z
  .object({
    note: z.string().max(300),
    next: z.discriminatedUnion('type', [
      leanAct,
      z
        .object({
          type: z.literal('batch'),
          operations: z
            .array(
              z.discriminatedUnion('type', [
                leanAct,
                findOperationSchema,
                probeOperationSchema,
                extractOperationSchema,
              ]),
            )
            .min(1)
            .max(8),
        })
        .strict(),
      findOperationSchema,
      probeOperationSchema,
      extractOperationSchema,
      z.object({ type: z.literal('screenshot'), reason: z.string().min(1).max(300) }).strict(),
      z
        .object({
          type: z.literal('finish'),
          // The goal's parts in order, each with the text on the page now that shows it done, word for word.
          parts: z
            .array(z.object({ part: z.string().max(200), shown: z.string().max(200) }).strict())
            .min(1)
            .max(8)
            .optional(),
        })
        .strict(),
      z
        .object({
          type: z.literal('stop'),
          reason: z.string().min(1).max(700),
          blocker: z
            .enum([
              'human-verification',
              'sign-in-wall',
              'site-error',
              'access-denied',
              'tester-limitation',
            ])
            .nullable()
            .optional(),
        })
        .strict(),
    ]),
  })
  .strict();
export type ActDecision = z.infer<typeof actDecisionSchema>;
export const actDecisionResponseSchema = zodToJsonSchema(actDecisionSchema);

/** Appended to the controller prompt in act mode; the sections an act run cannot use are left out (v12ControlPrompt). */
export const ACT_MODE_PROMPT = `
act mode: this run is one step of a test (agent.act). originalRequest is the step's goal; the test's own code checks the outcome afterwards, so take the shortest route that reaches the goal on this page and do nothing more. There are no captures, no compare and no verifier. Reply {note, next}: note is one or two short sentences: what the page shows now, any value read here that a later step needs (a code, a name, a total: word for word, since earlier pages are not shown again), and why this step; an act carries expect (a short phrase: what the page should show after it) instead of requirements, fact and checkpoint. Acting on a listed ref brings it into view first, offscreen or not: never scroll just to reach an element that is listed. Return finish as soon as the page shows the goal reached, with parts: the goal split into its parts in order, each with shown, the text on the page now that shows that part done, copied word for word (a confirmation, the new value, the item in the list). Finding something the goal then asks you to use is not using it. The engine finds each quote on the page; when a quote is not there, or was already on the page before the step began, it takes one look itself and, if the page does not show the goal yet, tells you what is missing. Return stop with the reason when the goal cannot be reached here. Keep every text short.`;

/** The full decision the engine runs, from the lean one. */
export function expandActDecision(
  d: ActDecision,
  run: {
    request: { scenario: string };
    observation: { title?: string; elements?: { ref: string; name?: string; text?: string }[] };
  },
) {
  const named = (ref: unknown) => {
    const e = run.observation.elements?.find((x) => x.ref === ref);
    return String(e?.name ?? e?.text ?? ref ?? '').slice(0, 250);
  };
  const act = (op: any) => {
    const { expect, ...rest } = op;
    return {
      ...rest,
      requirements: ['goal'],
      fact: {
        description: (d.note || op.browser.type).slice(0, 180),
        target: named(op.browser.ref),
        value: op.browser.text ?? op.browser.value ?? op.browser.key ?? null,
        expectedEffect: String(expect ?? '').slice(0, 400),
      },
      checkpoint: false,
    };
  };
  const next: any =
    d.next.type === 'act'
      ? act(d.next)
      : d.next.type === 'batch'
        ? {
            type: 'batch',
            operations: d.next.operations.map((o: any) => (o.type === 'act' ? act(o) : o)),
          }
        : d.next.type === 'finish'
          ? { type: 'finish' }
          : d.next;
  return {
    state: {
      page: String(run.observation.title ?? '').slice(0, 250),
      subject: '',
      phase: '',
      previousActionEffect: 'not-applicable' as const,
      effectEvidence: d.note.slice(0, 500),
    },
    goal: {
      requirementIds: ['goal'],
      goal: run.request.scenario.slice(0, 250),
      progress: d.next.type === 'finish' ? ('complete' as const) : ('unknown' as const),
      evidence: d.note.slice(0, 400),
    },
    next,
  };
}
