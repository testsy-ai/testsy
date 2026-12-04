// A step of a test file (agent.act on a device): the lean answer the controller gives each turn, and the proof that ends
// the step without a verifier call. Each turn answers a short note and the next move instead of the full decision
// (state, target, expected effect, requirement ids): a third of the output tokens. A finish quotes the text on the
// screen that shows the goal done; when every quote is on the current screen and the last one was not on the screen the
// step started from, the goal counts as shown there. Otherwise the verifier judges it from the screenshots.
import { z } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';
import type { Observation, UiNode } from '../surface.js';
import { modelActionSchema, type Decision } from './schemas.js';

// The common actions in short forms that carry only their own fields: the full action lists 21 fields, every unused
// one null, and those nulls were ~110 of the ~130 output tokens of a turn (about a second of every model call). The
// full form stays for everything else.
const ref = z.string().nullable();
const short = (shape: z.ZodRawShape) =>
  z.object({ type: z.literal('act'), action: z.object(shape).strict() }).strict();
const SHORT_ACTS = [
  short({
    kind: z.enum([
      'tap',
      'longPress',
      'doubleTap',
      'tripleTap',
      'twoFingerTap',
      'clear',
      'back',
      'home',
      'launch',
      'terminate',
    ]),
    ref,
  }),
  short({
    kind: z.literal('type'),
    ref,
    text: z.string().max(500),
    submit: z.boolean().nullable(),
  }),
  short({
    kind: z.literal('typeCredential'),
    ref,
    credential: z.string().max(80),
    field: z.enum(['username', 'password']),
  }),
  short({
    kind: z.enum(['swipe', 'scrollTo']),
    ref,
    direction: z.enum(['up', 'down', 'left', 'right']).nullable(),
    text: z.string().max(200).nullable(),
  }),
  short({
    kind: z.literal('tapBox'),
    box: z.object({ x1: z.number(), y1: z.number(), x2: z.number(), y2: z.number() }).strict(),
    text: z.string().max(40).nullable(),
  }),
  short({ kind: z.literal('wait'), ms: z.number().int().min(100).max(60_000) }),
] as const;
const NULLS = Object.fromEntries(Object.keys(modelActionSchema.shape).map((k) => [k, null]));
/** A short-form action with the fields it does not carry as null: the engine's full action. */
export const fullAction = (a: Record<string, unknown>): z.infer<typeof modelActionSchema> =>
  modelActionSchema.parse({ ...NULLS, ...a });

export const actDecisionSchema = z
  .object({
    note: z.string().max(240).describe('a few words: the screen, and what you do next'),
    next: z.union([
      ...SHORT_ACTS,
      z
        .object({
          type: z.literal('act'),
          action: modelActionSchema.describe(
            'the full form: only for an action no short form above covers',
          ),
        })
        .strict(),
      z.object({ type: z.literal('look'), reason: z.string().min(1).max(300) }).strict(),
      z
        .object({
          type: z.literal('finish'),
          shown: z
            .array(z.string().max(200))
            .max(6)
            .describe(
              'the exact texts on the current screen, word for word, that show the goal done',
            ),
        })
        .strict(),
      z.object({ type: z.literal('stop'), reason: z.string().min(1).max(700) }).strict(),
    ]),
  })
  .strict();
export type ActDecision = z.infer<typeof actDecisionSchema>;
export const actDecisionJsonSchema = () => zodToJsonSchema(actDecisionSchema);

/** Added to the controller's instructions for a step of a test file (the system prompt stays the same every turn). */
export const ACT_STEP_NOTE = `

THIS RUN IS ONE STEP OF A TEST FILE (agent.act): it starts on the screen the test brought the app to, and its only checklist item, "goal", is the request. Answer {note, next} (responseSchema), not the decision described above: note = a few words (at most 12: the screen, and your move); next = act (one action, as described above; in its short form when one fits — only the fields that action needs), look (ask for the screenshot), finish (shown = the exact texts on the current screen, word for word, that show the goal done - a confirmation, the new value, the screen it lands on), or stop (the goal cannot be reached; why). To fill a field, type with the field's ref: that one action focuses it and types (no tap first). There are no captures, checkpoints, verify steps or requirement ids in this answer. Finish as soon as the screen shows the goal done; nothing more.`;

/** The lean answer as the engine's Decision (the fields it does not carry take neutral values). */
export function fromActDecision(d: ActDecision): Decision {
  const state = {
    screen: d.note.slice(0, 160),
    phase: 'act step',
    previousActionEffect: 'not-applicable' as const,
    effectEvidence: '',
  };
  const n = d.next;
  if (n.type === 'act')
    return {
      state,
      next: {
        type: 'act',
        action: fullAction(n.action),
        target: d.note.slice(0, 200),
        expectedEffect: '',
        requirements: ['goal'],
        checkpoint: false,
      },
    };
  if (n.type === 'finish') return { state, next: { type: 'finish' } };
  return { state, next: n };
}

const norm = (s: string) =>
  s
    .normalize('NFKC')
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
const texts = (o: Observation) => {
  const out: string[] = [];
  const walk = (n: UiNode) => {
    if (n.name) out.push(norm(n.name));
    if (n.value) out.push(norm(n.value));
    n.children?.forEach(walk);
  };
  walk(o.tree);
  return out;
};

/** The goal shown on the screen: every quote (3+ characters) is in the current screen's text, and the last one was not
 *  on the first screen of the step (the screen changed to show it). The reason, or null. */
export function shownProof(
  shown: string[],
  now: Observation,
  first: Observation | null,
): string | null {
  const quotes = shown.map(norm).filter((q) => q.length >= 3);
  if (!quotes.length) return null;
  const here = texts(now),
    before = first ? texts(first) : [];
  if (!quotes.every((q) => here.some((t) => t.includes(q)))) return null;
  const last = quotes[quotes.length - 1]!;
  if (before.some((t) => t.includes(last))) return null;
  return `shown on the screen: ${shown.map((q) => `"${q}"`).join(', ')}`;
}
