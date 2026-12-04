/** controller protocol: V11's protocol (locked, re-exported) plus the `service` operation. */
import { z } from 'zod';
export * from './controller.js';
import {
  decisionSchema,
  READ_ONLY_OPS,
  CONTROL_PROMPT,
  actOperationSchema,
  captureOperationSchema,
  visualCaptureOperationSchema,
  probeOperationSchema,
  extractOperationSchema,
  findOperationSchema,
} from './controller.js';
import { V10_SITE_CONVENTIONS } from './plan.js';

/** Value conventions V12 adds to the shared site conventions of every prompt that carries them (planner, coverage,
 * controller, verifier, final review): the engine extends the conventions text where it appears (see v12Conventions). */
export const V12_VALUE_CONVENTIONS =
  'The full stop that ends a sentence of the request is not part of a value it names ("verify Total: 30." wants Total: 30). A text the request says is shown is also met inside a longer message ("the error says Wrong password" is met by Error: Wrong password) unless the request itself asks for the exact or whole text.';
/** A prompt with the shared site conventions extended by V12_VALUE_CONVENTIONS (unchanged when it carries none). */
export const v12Conventions = (prompt: string) =>
  prompt.includes(V10_SITE_CONVENTIONS) && !prompt.includes(V12_VALUE_CONVENTIONS)
    ? prompt.split(V10_SITE_CONVENTIONS).join(V10_SITE_CONVENTIONS + ' ' + V12_VALUE_CONVENTIONS)
    : prompt;

/** Browser prompts the site raises (alert/confirm/prompt/beforeunload dialogs, permission requests) are answered as part
 * of the act that raises them: a dialog is dismissed and a permission blocked unless the act says otherwise. */
export const PERMISSION_NAMES = [
  'geolocation',
  'notifications',
  'camera',
  'microphone',
  'clipboard',
] as const;
export const dialogAnswerSchema = z
  .object({ accept: z.boolean(), text: z.string().max(500).nullable().optional() })
  .strict();
export const permissionAnswerSchema = z
  .object({ name: z.enum(PERMISSION_NAMES), allow: z.boolean() })
  .strict();
export const v12ActOperationSchema = actOperationSchema
  .extend({
    dialog: dialogAnswerSchema.nullable().optional(),
    permissions: z.array(permissionAnswerSchema).max(5).nullable().optional(),
  })
  .strict();
const v12BatchSchema = z
  .object({
    type: z.literal('batch'),
    operations: z
      .array(
        z.discriminatedUnion('type', [
          v12ActOperationSchema,
          captureOperationSchema,
          visualCaptureOperationSchema,
          probeOperationSchema,
          extractOperationSchema,
          findOperationSchema,
        ]),
      )
      .min(1)
      .max(8),
  })
  .strict();

/** Ask a service-agent (email, sms, call, http) a question in words; the answer and deterministic extractions come
 * back as feedback. Never part of a batch: a wait ends the turn like a checkpoint. */
export const serviceOperationSchema = z
  .object({
    type: z.literal('service'),
    service: z.string().min(1).max(40),
    action: z.string().min(1).max(40),
    prompt: z.string().min(1).max(1500),
    // A list of name/value pairs, not a free-form object: strict structured output needs fixed properties.
    params: z
      .array(z.object({ name: z.string().min(1).max(80), value: z.string().max(2000) }).strict())
      .max(20)
      .optional(),
    timeoutMs: z.number().int().min(1000).max(600000).optional(),
    requirements: z.array(z.string()).min(1),
    purpose: z.string().max(300).default(''),
  })
  .strict();
export type ServiceOperation = z.infer<typeof serviceOperationSchema>;

/** Hand the run to another actor: the engine switches to that actor's tab, carrying facts into the blackboard. */
export const handoffOperationSchema = z
  .object({
    type: z.literal('handoff'),
    to: z.string().min(1).max(40),
    note: z.string().min(1).max(400),
    carry: z
      .array(z.object({ name: z.string().min(1).max(80), value: z.string().max(2000) }).strict())
      .max(12)
      .optional(),
    requirements: z.array(z.string()).min(1),
  })
  .strict();
export type HandoffOperation = z.infer<typeof handoffOperationSchema>;

/** The actor plan: who the actors are and which checklist items each one carries out (one planning call). */
export const actorsPlanSchema = z
  .object({
    actors: z
      .array(
        z
          .object({
            name: z.string().regex(/^[a-z][a-z0-9_-]{0,39}$/, 'actor name'),
            role: z.string().min(1).max(300),
            startUrl: z.string().nullable(),
            isolation: z.enum(['tab', 'context']),
          })
          .strict(),
      )
      .min(1)
      .max(6),
    assignments: z
      .array(z.object({ obligation: z.string().min(1), actor: z.string().min(1) }).strict())
      .max(40),
  })
  .strict();
export type ActorsPlan = z.infer<typeof actorsPlanSchema>;
export const ACTORS_PROMPT = `A QA request may need more than one actor: separate sites, roles or sessions that the test moves between (an admin creating something in a dashboard and a visitor checking it on the public site; two users of a chat; a site and its email). From originalRequest, the checklist and requestUrls, decide the actors and assign every checklist item to exactly one actor by its id (assignments[].obligation is the item's id, e.g. "create_publish", never its text; constraints that apply throughout may be assigned to any). Rules: use a single actor named "main" when one person on one site does everything; every actor you name must carry at least one item, and an item that opens, reads or verifies an actor's own site (e.g. "open the public site", "verify the article is listed there") belongs to that actor, never to the one who produced the data; name actors by role (lower-case, e.g. dashboard, website, admin, visitor); startUrl is the URL that actor starts on, taken from requestUrls or clearly implied by the request, else null; isolation "tab" shares the browser session (default), "context" only when the request needs separate sign-ins or a logged-out visitor. Return responseSchema.`;
export const ACTOR_PROMPT = `
actors: this test has several actors (actor lists who you are now and the others). You act as the current actor only: your checklist holds this actor's items (plus constraints that apply throughout). blackboard holds facts the actors share: values another actor produced (a title, an id, a code) that you must use or verify; captures you save are shared the same way. When this actor's items are done, return finish — the engine verifies them and hands the run to the next actor by itself. Return next = {type:'handoff', to, note, requirements, carry?: [{name, value}]} only when another actor must act before you can continue (e.g. the public site must wait for the dashboard to publish): the engine switches to that actor's tab and brings the run back when there is work for you again. Never do another actor's work yourself, and never switch tabs to its site by hand.`;

const base = decisionSchema.innerType();
const nextOptions = (
  (base.shape.next as z.ZodDiscriminatedUnion<'type', any[]>).options as z.AnyZodObject[]
).map((o) =>
  o.shape.type.value === 'act'
    ? v12ActOperationSchema
    : o.shape.type.value === 'batch'
      ? v12BatchSchema
      : o,
);
export const v12DecisionSchema = base
  .extend({
    next: z.discriminatedUnion('type', [
      ...nextOptions,
      serviceOperationSchema,
      handoffOperationSchema,
    ] as any),
  })
  .strict()
  .superRefine((d: any, ctx) => {
    if (d.next.type !== 'batch') return;
    let acted = false;
    d.next.operations.forEach((op: any, i: number) => {
      if (op.type === 'act') acted = true;
      else if (acted && !READ_ONLY_OPS.has(op.type))
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['next', 'operations', i],
          message:
            'Captures must precede actions: a capture reads the page as currently observed. Observe again for post-action captures.',
        });
    });
  });
export type V12Decision = z.infer<typeof v12DecisionSchema>;

/** Appended to the V11 controller prompt only when the run has services. */
export const SERVICE_PROMPT = `
services: this run can reach external service-agents listed in serviceTools (service.action with what it does) and serviceIdentities (the mailbox address, phone number or other identity this run owns — type these into the site's forms where the journey needs an email address or phone number, never an invented one). To use one, return next = {type:'service', service, action, prompt, requirements, timeoutMs?, params?: [{name, value}]}: prompt is a plain-language question or instruction for that service-agent, written with the identity and the specifics it needs (e.g. "activation email sent to <address> for the account just registered: give me the activation link", "the 6-digit verification code just sent by SMS to <number>"). The engine forwards it and returns feedback {operation:'service', ok, answer, extracted:{links, codes, fields}, evidence}: answer is the agent's reply; extracted values are deterministic, so take a link from extracted.links and a code from extracted.codes rather than from the prose. Then act on it in the browser (open an activation link with open — it is on a site this run already uses — or fill a code). A service call is one turn by itself, never inside a batch; it waits up to timeoutMs (default 120 s) for the message to arrive, so call it only after the site has done the thing that sends the message. ok=false with error means nothing arrived or the service refused: do not loop on it — check the site for an error or a resend control, retry once at most, otherwise report the blocker. Every exchange is recorded as evidence s# that the verifier can cite.`;

/** per-turn controller prompt (owner, 2026-10-19: agents with compact, role-specific prompts rather than one big one).
 * V11's control prompt is kept verbatim but assembled per turn from its sections: the gestures section only for touch
 * devices or requests that mention gestures, the vision section only while vision is active, the services and actor
 * addenda only when the run has them, plus a short block for the actor's role. Single-actor desktop runs without
 * services get V11's prompt minus the sections that cannot apply. */
const CONTROL_SECTIONS = CONTROL_PROMPT.split('\n').filter((s) => s.trim());
const sectionIs = (s: string, prefix: string) => s.toLowerCase().startsWith(prefix);
export type ActorRole = 'tester' | 'visitor' | 'operator' | 'system';
/** The role an actor plays, from the planner's free-text role. */
export function roleOf(role: string | undefined, name = ''): ActorRole {
  const t = `${name} ${role ?? ''}`.toLowerCase();
  if (
    /\b(visitor|customer|shopper|reader|guest|public|end[- ]user|member|buyer|recipient|receiver)\b/.test(
      t,
    )
  )
    return 'visitor';
  if (
    /\b(admin|editor|dashboard|operator|author|publisher|manager|staff|owner|agent|moderator|sender)\b/.test(
      t,
    )
  )
    return 'operator';
  if (/\b(system|device|os|notifications?|settings)\b/.test(t)) return 'system';
  return 'tester';
}
export const ROLE_BLOCKS: Record<ActorRole, string> = {
  tester: '',
  visitor: `
role — visitor: you are the public side of this test. Read and verify what the site shows to an ordinary user; interact only where your checklist says so (search, open, filter, add to cart). Never sign in, register, publish or change data unless an item of your checklist requires it; what another actor produced is in blackboard and must be matched exactly, not recreated.`,
  operator: `
role — operator: you work the authoring or admin side (dashboard, editor, admin console). Do exactly the creating, editing and publishing your checklist asks, record the values you produced (titles, ids, codes) with captures so other actors can verify them, and stop when your items are done — the engine hands over to the next actor; do not go and check the public side yourself.`,
  system: `
role — system: you act outside the application under test (notification shade, permission prompts, settings, calendar). Open the surface your checklist names, read or act, then hand back; never change device settings the request did not ask for.`,
};
/** addendum to every controller prompt: answering the browser's own prompts, and tap wording on a desktop. */
export const BROWSER_PROMPTS_PROMPT = `
browser prompts: the site's dialogs (alert, confirm, prompt, leave page) and permission requests (location, notifications, camera, microphone, clipboard) are not in the observation; the engine answers them during the act that raises them: dismissed (Cancel) and blocked unless that act sets dialog {accept:true, text?} (OK; text fills a prompt) or permissions [{name, allow}] (kept for the run, as a browser remembers it). The receipt lists each dialog and its answer.
tap: on a device without touch (touch=false) a click is the tap a request asks for.`;
export function v12ControlPrompt(o: {
  touch: boolean;
  gestures: boolean;
  visionActive: boolean;
  services: boolean;
  actors: boolean;
  role: ActorRole;
  /** agent.act's lean format: no captures, compare or intention records (src/engine/act-decision.ts). */
  act?: string;
}) {
  const parts = CONTROL_SECTIONS.filter((s) => {
    if (sectionIs(s, 'gestures')) return o.touch || o.gestures;
    // act mode keeps one system prompt for the whole step, so the provider's cache holds it: the vision section stays in
    // and visionActive in each turn says whether its actions are accepted (src/engine/act-transcript.ts).
    if (sectionIs(s, 'vision mode')) return o.visionActive || !!o.act;
    if (
      o.act &&
      ['capture', 'compare', 'previousactioneffect', 'visual capture', 'visual_capture'].some((p) =>
        sectionIs(s, p),
      )
    )
      return false;
    return true;
  }).map((s) =>
    o.act
      ? s
          .replace(
            'OriginalRequest and the checklist define success.',
            'OriginalRequest is the goal.',
          )
          .replace(/ fact holds your intention:.*?checkpoint evidence\./, '')
      : s,
  );
  let prompt = v12Conventions(parts.join('\n')) + BROWSER_PROMPTS_PROMPT;
  if (o.act) prompt += o.act;
  if (o.services) prompt += SERVICE_PROMPT;
  if (o.actors) prompt += ACTOR_PROMPT + ROLE_BLOCKS[o.role];
  return prompt;
}
/** True when the request text needs the gesture section even on desktop. */
export const needsGestures = (scenario: string) =>
  /\b(drag|drop|swipe|slider|resize|reorder|pan|pinch|scrub|draw|sketch|sortable|knob|range input)\b/i.test(
    scenario,
  );
