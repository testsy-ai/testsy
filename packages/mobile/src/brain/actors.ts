// Actors in the mobile brain (owner, 2026-10-19): several controllers with compact, role-specific prompts instead of one
// controller with one big prompt. On one simulator the actors share the device (isolation "device"): `app` drives the
// application under test, `system` works the surfaces outside it (notification shade, permission prompts, Settings,
// Calendar, incoming call/SMS). Isolation "instance" (a second simulator per actor) is planned for later: the planner
// may ask for it, the engine records it and runs on the one device it has.
import { z } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';
import type { Ask } from './model.js';
import { MOBILE_CONTROL_PROMPT, controlPromptFor, recipePrompt } from './prompts.js';
import {
  MOBILE_CONTROL_PROMPT_V2,
  PHONE_BLOCK_SOURCE_V2,
  controlPromptV2For,
  recipePromptV2,
  render,
  type DeviceForm,
} from './prompts-v2.js';

/** The prompt edition for this run: the second edition (prompts-v2.ts) since bench prompts-1024 (2026-10-24: pass rate held, calls −2 %, tokens −13 %, cost −5 % paired over 34 requests); QA_PROMPT_SET=v1 keeps the first for comparison. */
export const promptSet = (env: NodeJS.ProcessEnv = process.env): 'v1' | 'v2' =>
  env.QA_PROMPT_SET === 'v1' ? 'v1' : 'v2';
import type { Plan } from './plan.js';

export type ActorRole = 'app' | 'system' | 'user';
export const actorsPlanSchema = z
  .object({
    actors: z
      .array(
        z
          .object({
            name: z.string().regex(/^[a-z][a-z0-9_-]{0,39}$/),
            role: z.string().min(1).max(300),
            kind: z.enum(['app', 'system', 'user']),
            isolation: z.enum(['device', 'instance']),
          })
          .strict(),
      )
      .min(1)
      .max(4),
    assignments: z
      .array(z.object({ obligation: z.string().min(1), actor: z.string().min(1) }).strict())
      .max(40),
  })
  .strict();
export type ActorsPlan = z.infer<typeof actorsPlanSchema>;

export const MOBILE_ACTORS_PROMPT = `A mobile QA request may need more than one actor on the phone. From originalRequest and the checklist, decide the actors and assign every checklist item to exactly one actor by its id (assignments[].obligation is the item's id, never its text). Actor kinds: "app" drives the application under test (its screens, forms, buttons); "system" works outside the app on the same phone — the notification shade and the notifications that arrive, permission prompts, Settings, the Calendar app, incoming calls or SMS — and hands back; "user" is a second person with their own instance of the app on another phone (isolation "instance"). Rules: use a single actor "app" (kind app) when everything happens inside the app and no notification, permission prompt, system app or second person is involved; items that read or act outside the app ("verify a notification arrives", "allow the permission prompt", "check the phone's calendar", "change the setting") belong to a "system" actor — EXCEPT opening a notification that an in-app action sends: one device operation, tapNotification, taps the button that sends it and opens the notification (from its banner, or from Notification Center once the banner has gone), so "open the notification and verify what the app shows" belongs to the "app" actor; every actor must own at least one item; isolation is "device" for app and system (same phone), "instance" only for a second person. Return responseSchema.`;

/** Role blocks appended to the controller prompt: what this actor may and may not do. */
export const ROLE_BLOCKS: Record<ActorRole, string> = {
  app: `
role — app: you drive the application under test. Do your checklist items inside the app and capture what they show. When an item of yours makes something happen outside the app (a notification is sent, a permission prompt appears, an event is written to the calendar), do the in-app part and then finish: the engine hands the outside part to the system actor and brings you back when there is work for you. Opening a notification your action sends is yours: device op tapNotification with ref = the button that sends it (the notification is opened as soon as it arrives; the app then shows the result). Do not open the notification shade, Settings or other apps yourself unless no system actor exists, and do not repeat an in-app action just to give the system actor another chance: if its item failed, that is the finding.`,
  system: `
role — system: you act outside the application under test, on the same phone. Your tools are the device operations and ordinary taps on whatever system surface is open. Notifications: device op "notifications" opens the notification list (deviceFact then lists what is there; capture from it); device op "tapNotification" with text = part of the notification's title or text opens that notification (the phone switches to the app — that is expected and ends your work on it: capture the device fact and finish; the app actor verifies what the app shows). Do not tap around inside Notification Center looking for the notification; if "tapNotification" says it is not there, say so in a capture and finish. Quick Settings: device op "quickSettings" with text = the tile's name (e.g. Airplane mode) opens Quick Settings on the page that shows that tile, and text \"tap <tile>\" (e.g. tap Airplane mode) also taps it once to toggle it — the tiles are paged, and swiping the panel or tapping its page dots does not turn the page reliably (a stray tap toggles another tile). Permission prompts: answer as the request says (allow what the journey needs, deny tracking, never sign in). Calendar: device op "calendar" reads the entry. The phone itself: device ops set what a test needs directly, without tapping through the system — permission (grant/revoke/reset), addPhoto, addContact, contacts (read), addEvent, openSettings (a Settings screen directly), airplane, battery, cameraImage, contrast, reduceMotion, locationRoute, clipboardRead, memoryPressure, doze, standby, screenReader, liveActivities, appState, addFile, deviceLogs, pressKey, hideKeyboard, clearKeychain, navMode, quickSettings, listSms, appFiles, permissions, perf, locationServices, signal, displayCutout, sensor, powerDoublePress, intent, switchApp, activate (the app back to the front with its state kept), reboot, uninstallApp, installApp, bluetooth, splitScreen, backPeek, screenLock, erase, accessibilityAudit, safariPrefs, stylus, statusBar, brightness, network, location, appearance, textSize, locale; use a device op whenever one does the job, and the system UI only when none does. When the scenario is about the user doing it themselves in Settings (it should be seen on the video), use device op recipe (the same change by tapping through the phone's screens) or navigate (a Settings screen by name), not the silent op. Settings: only the one setting named. Capture what you saw, then finish so the engine hands back to the app actor. Never change device settings the request did not ask for, never operate the app's own screens, and never ask the app actor to redo something to give you another chance — report what you found.`,
  user: `
role — user: you are a second person using their own copy of the app. Act only for your items; what the other person did is in blackboard and must be matched exactly, not recreated.`,
};

export const ACTOR_PROMPT = `
actors: this test has several actors on the phone (actor says who you are now and who the others are). Your checklist holds this actor's items (plus constraints that apply throughout); blackboard holds facts the actors share (a notification title, an order id, a code). When your items are done, return finish: the engine verifies them and switches to the next actor by itself. Return next = {type:'handoff', to, note, requirements} only when another actor must act before you can continue; the engine switches and brings the run back when there is work for you again. Act only for the items in your checklist now: originalRequest is context, and its other steps are another actor's or yours later (checklist.yoursLater), when the engine brings them — doing them early breaks the order the request asks for. Work your items in checklist order. An item with waitingFor comes after other actors' items that are not verified yet (the request's order): do not do it now — return finish (or handoff) and the engine brings you back after them. The one exception: what the item is about is already on the screen (the permission prompt your item answers is showing).`;

export const SERVICE_PROMPT = `
services: this run can reach external service-agents listed in serviceTools (service.action with what it does) and serviceIdentities (the mailbox address, phone number or other identity this run owns — type these into the app's forms where the journey needs an email address or phone number, never an invented one). To use one, return next = {type:'service', service, action, prompt, requirements, timeoutMs: null | ms, params: null | [{name, value}]}: prompt is a plain-language question or instruction for that service-agent with the identity and the specifics it needs (e.g. "activation email sent to <address> for the account just registered: give me the activation link or code", "the 6-digit verification code just sent by SMS to <number>"). The engine forwards it and returns feedback {operation:'service', ok, answer, extracted:{links, codes, fields}, evidence}: answer is the agent's reply; extracted values are deterministic, so take a code from extracted.codes and a link from extracted.links rather than from the prose. Then act on it in the app: type a code into the field that asks for it; open a link with openUrl (a link the app handles opens in the app; a plain web link opens the phone's browser — outside the app). A service call is one turn by itself, never with an act; call a service once the app has sent the message (after the form is submitted), and do not call the same service again once its answer gave you what the step needed unless another message is expected. serviceCalls lists what you already asked and got.`;

/** For one controller whose request reaches outside the app (notifications, prompts, Settings, the phone's own records). */
export const PHONE_BLOCK = `
the phone: parts of this request happen outside the app, on the same phone — do them yourself, with the device ops (notifications, tapNotification, calendar, contacts, permission, recipe, navigate …) and taps on whatever system surface is open; what the phone reports is captured with ref "device". Leave a system screen (shade, Settings, Quick Settings) as soon as its part is captured: device op activate (the app back with its state kept) or back/home.`;

/** The controller prompt for one turn: the mobile control prompt, the services addendum when the run has services, the actor addendum and the role block when the run has actors. */
export function mobileControlPrompt(o: {
  actors: boolean;
  role: ActorRole;
  services?: boolean;
  platform?: 'ios' | 'android';
  phone?: boolean;
  scenario?: string;
  osVersion?: number;
  form?: DeviceForm;
}) {
  // The recipes go to whoever acts on the phone itself: the system actor, or the single controller of a one-actor run.
  // (with the request known: the recipes only when it reaches the phone's own screens, and the device-op list cut to it and the platform)
  const v2 = promptSet() === 'v2';
  const rec =
    o.platform &&
    (!o.actors || o.role === 'system') &&
    (o.scenario === undefined || o.phone || o.role === 'system')
      ? v2
        ? recipePromptV2(o.platform, o.osVersion, o.form)
        : recipePrompt(o.platform)
      : '';
  const extra =
    o.phone || o.role === 'system'
      ? ['permission', 'openSettings', 'recipe', 'navigate', 'quickSettings', 'statusBar']
      : [];
  const base = v2
    ? o.scenario === undefined
      ? MOBILE_CONTROL_PROMPT_V2
      : controlPromptV2For(o.scenario, extra, o.platform, o.osVersion, o.form)
    : o.scenario === undefined
      ? MOBILE_CONTROL_PROMPT
      : controlPromptFor(o.scenario, extra, o.platform);
  const phone = v2
    ? render(PHONE_BLOCK_SOURCE_V2, { platform: o.platform, osVersion: o.osVersion, form: o.form })
    : PHONE_BLOCK;
  return (
    base +
    (o.services ? SERVICE_PROMPT : '') +
    (o.actors ? ACTOR_PROMPT + ROLE_BLOCKS[o.role] : o.phone ? phone : '') +
    rec +
    (o.scenario !== undefined
      ? `\nToday on the ${v2 && o.form === 'tablet' ? 'tablet' : 'phone'}: ${phoneToday()}.`
      : '')
  );
}
/** The device's form for the prompts: what the run asked for, else the device itself — an iPad, or a screen whose smallest
 *  side is 600 points (iOS) / 600 dp (Android) and up, the rule the device manager and the packs use. */
export const deviceFormOf = (
  d: {
    platform: 'ios' | 'android';
    name: string;
    viewport: { w: number; h: number; scale: number };
  } | null,
  asked?: string,
): DeviceForm =>
  asked === 'tablet' ||
  /\biPad\b|· tablet/.test(d?.name ?? '') ||
  (d
    ? Math.min(d.viewport.w, d.viewport.h) /
        (d.platform === 'android' ? d.viewport.scale || 1 : 1) >=
      600
    : false)
    ? 'tablet'
    : 'phone';
/** The device's major OS version from its name ("iPad Air · iOS-18-5", "Pixel · API 35"), for the version-tagged prompt text. */
export const osVersionOf = (name = ''): number | undefined => {
  const m = /iOS-(\d+)|API (\d+)/.exec(name);
  return m ? Number(m[1] ?? m[2]) : undefined;
};
/** The phone's date — simulators and emulators run on the host's clock and time zone. Requests say "tomorrow" or "next
 *  Monday"; without it the controller guessed (bench qalab-1026: an event two days out for "tomorrow"). */
export const phoneToday = (
  now = new Date(),
  tz = Intl.DateTimeFormat().resolvedOptions().timeZone,
) =>
  `${now.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: tz })} (${tz})`;
/** Requests with a second person or a second phone: the ones that need actors (one controller handles one phone). */
export const looksTwoParty = (scenario: string) =>
  /\b(another (phone|device|user|person)|second (phone|device|user|person)|other user|two (people|users|phones|devices|accounts)|own phone|own device|separate (phone|device)|user [ab]\b|phone [ab]\b)/i.test(
    scenario,
  );
/** Requests that reach outside the app on the same phone (notifications, permission prompts, Settings, the phone's records): the
 *  controller gets PHONE_BLOCK, the recipes and the Settings ops. A bare "prompt" ("dismiss any sign-in prompts") is in-app. */
export const reachesPhone = (scenario: string) =>
  /\b(notifications?|permissions?|(location|camera|microphone|photos?|contacts?|calendar|tracking|bluetooth) (prompt|access|request)|system prompt|settings|quick settings|control cent(er|re)|home screen|widgets?|lock screen|wallpaper|calendar|contacts|share sheet|incoming call|sms|text messages?)\b/i.test(
    scenario,
  ) || looksTwoParty(scenario);

export type ActorState = {
  name: string;
  role: string;
  kind: ActorRole;
  isolation: 'device' | 'instance';
  obligations: string[];
  journal: string[];
  turns: unknown[];
  /** isolation 'instance': this actor's own simulator and surface, set up on first use by the engine. */ device?: unknown;
  surface?: unknown;
};

/** One planning call → actors with their items; null when the planner keeps a single actor or the answer is unusable (one retry). */
export async function planActors(
  ask: Ask,
  scenario: string,
  plan: Plan,
  log: (m: string) => void,
): Promise<ActorState[] | null> {
  let issue: string | null = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const raw = await ask(
      MOBILE_ACTORS_PROMPT,
      {
        originalRequest: scenario,
        checklist: plan.obligations.map((o) => ({
          id: o.id,
          kind: o.kind,
          requirement: o.requirement,
          dependsOn: o.dependsOn,
        })),
        ...(issue ? { previousAttemptRejected: issue } : {}),
        responseSchema: zodToJsonSchema(actorsPlanSchema),
      },
      'plan-actors',
    );
    const parsed = actorsPlanSchema.safeParse(raw);
    if (!parsed.success) {
      issue = parsed.error.issues
        .slice(0, 3)
        .map((i) => i.path.join('.') + ': ' + i.message)
        .join('; ');
      log(`actor plan rejected: ${issue}`);
      continue;
    }
    if (parsed.data.actors.length < 2) {
      log('actor plan: single actor');
      return null;
    }
    const names = new Set(parsed.data.actors.map((a) => a.name));
    const norm = (t: string) => t.toLowerCase().replace(/\s+/g, ' ').trim();
    const actors: ActorState[] = parsed.data.actors.map((a) => ({
      name: a.name,
      role: a.role,
      kind: a.kind,
      isolation: a.isolation,
      obligations: [],
      journal: [],
      turns: [],
    }));
    for (const o of plan.obligations) {
      const to =
        parsed.data.assignments.find(
          (x) =>
            names.has(x.actor) &&
            (x.obligation === o.id ||
              norm(x.obligation) === norm(o.requirement) ||
              norm(o.requirement).startsWith(norm(x.obligation).slice(0, 60))),
        )?.actor ??
        actors.find((a) => a.kind === 'app')?.name ??
        actors[0]!.name;
      actors.find((a) => a.name === to)!.obligations.push(o.id);
    }
    const idle = actors.filter(
      (a) =>
        !a.obligations.some(
          (id) => plan.obligations.find((o) => o.id === id)?.kind !== 'constraint',
        ),
    );
    if (idle.length) {
      issue = `actor(s) ${idle.map((a) => a.name).join(', ')} carry no checklist item: every actor must own at least one action/observation/comparison item; items about notifications, prompts, settings or the calendar belong to the system actor`;
      log(`actor plan: ${issue}`);
      continue;
    }
    if (!actors.some((a) => a.kind === 'app')) {
      issue = 'one actor of kind app must drive the application';
      log(`actor plan: ${issue}`);
      continue;
    }
    return actors;
  }
  return null;
}
