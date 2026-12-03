/**
 * `agent.act(goal)`: the model drives the page one action at a time until it says the goal is done, choosing elements
 * by ref from the aria snapshot. What it did is recorded as role/name targets; a recorded step is replayed with no model
 * call, and if the page no longer matches, the live agent takes over from where the replay stopped (healing).
 */
import { z } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';
import type { Page } from 'playwright';
import type { Ask } from '../model/ask.js';
import { instantiate, type RecordedAction } from './cache.js';
import { locate, snapshot, targetOf } from './snapshot.js';

export const MAX_ACT_STEPS = 20;
const actionTypes = [
  'click',
  'fill',
  'press',
  'select',
  'check',
  'uncheck',
  'hover',
  'scroll',
  'goto',
  'wait',
  'done',
  'fail',
] as const;
const decision = z.object({
  reasoning: z.string(),
  action: z.object({
    type: z.enum(actionTypes),
    ref: z.string().nullable(),
    text: z.string().nullable(),
    key: z.string().nullable(),
    url: z.string().nullable(),
  }),
});
const PROMPT = `You operate a web page to reach one goal. Each turn you see the page as an aria snapshot, where elements carry
[ref=eN], and the actions taken so far. Choose ONE next action:
click/hover/check/uncheck (ref), fill (ref, text), select (ref, text = the option's label), press (key, ref optional),
scroll (down a screen), goto (url), wait (a second, for loading). Use only refs in the current snapshot.
Say done when the page shows the goal is reached, and fail (text = why) when it cannot be reached on this page.
Do not check things the goal does not ask for. Never type a password: the test fills credentials itself.
When params are given, type their values exactly where the goal names them.`;

export class ActError extends Error {
  constructor(
    message: string,
    readonly actions: RecordedAction[],
  ) {
    super(message);
    this.name = 'ActError';
  }
}

async function settle(page: Page) {
  await page.waitForLoadState('domcontentloaded', { timeout: 10000 }).catch(() => {});
  await page.waitForTimeout(200);
}

/** Perform one recorded action. Throws when its element is gone. */
export async function perform(page: Page, a: RecordedAction, timeout = 5000) {
  const el = () => {
    if (!a.target) throw Error(`${a.type} needs an element`);
    return locate(page, a.target);
  };
  switch (a.type) {
    case 'click':
      await el().click({ timeout });
      break;
    case 'hover':
      await el().hover({ timeout });
      break;
    case 'check':
      await el().check({ timeout });
      break;
    case 'uncheck':
      await el().uncheck({ timeout });
      break;
    case 'fill':
      await el().fill(a.text ?? '', { timeout });
      break;
    case 'select':
      await el().selectOption({ label: a.text ?? '' }, { timeout });
      break;
    case 'press':
      if (a.target) await el().press(a.key ?? 'Enter', { timeout });
      else await page.keyboard.press(a.key ?? 'Enter');
      break;
    case 'scroll':
      await page.mouse.wheel(0, 600);
      break;
    case 'goto':
      await page.goto(new URL(a.url ?? '/', page.url()).toString());
      break;
    case 'wait':
      await page.waitForTimeout(1000);
      break;
  }
  await settle(page);
}

/** Replay a recorded step. Returns how many actions ran before one failed (all of them when it succeeded). */
/** Why a replay stopped, named so a reader (or an agent) knows what changed on the page. */
export type ReplayStop =
  | 'target-not-found'
  | 'target-ambiguous'
  | 'target-not-actionable'
  | 'param-missing'
  | 'action-failed';
export function stopReason(e: unknown): ReplayStop {
  const s = String(e);
  if (/param-missing/.test(s)) return 'param-missing';
  if (/strict mode violation/.test(s)) return 'target-ambiguous';
  if (
    /not visible|not enabled|intercepts pointer|not stable|not editable|outside of the viewport|detached/.test(
      s,
    )
  )
    return 'target-not-actionable';
  if (/Timeout \d+ms exceeded|waiting for/.test(s)) return 'target-not-found';
  return 'action-failed';
}

/** Replay a recorded step with this run's params. Returns how many actions ran before one failed, and why it failed. */
export async function replay(
  page: Page,
  actions: RecordedAction[],
  params: Record<string, string> = {},
): Promise<{ ran: number; reason?: ReplayStop; error?: string }> {
  for (let i = 0; i < actions.length; i++) {
    try {
      await perform(page, withParams(actions[i], params), 3000);
    } catch (e) {
      const reason = stopReason(e);
      return {
        ran: i,
        reason,
        error: `${reason} at action ${i + 1} of ${actions.length} (${describe(actions[i])}): ${String(e).split('\n')[0].slice(0, 200)}`,
      };
    }
  }
  return { ran: actions.length };
}

const withParams = (a: RecordedAction, params: Record<string, string>): RecordedAction => ({
  ...a,
  ...(a.text !== undefined ? { text: instantiate(a.text, params) } : {}),
  ...(a.url !== undefined ? { url: instantiate(a.url, params) } : {}),
});

/** The live agent: ask, act, repeat. Returns the actions it took. */
export async function actLive(
  page: Page,
  ask: Ask,
  goal: string,
  done: RecordedAction[] = [],
  note?: string,
  params: Record<string, string> = {},
  maxSteps = MAX_ACT_STEPS,
): Promise<RecordedAction[]> {
  const taken: RecordedAction[] = [];
  const history: string[] = done.map((a) => 'replayed: ' + describe(a));
  if (note) history.push(note);
  const schema = zodToJsonSchema(decision);
  for (let turn = 0; turn < maxSteps; turn++) {
    const snap = await snapshot(page);
    const answer = decision.parse(
      await ask(
        PROMPT,
        {
          goal,
          ...(Object.keys(params).length ? { params } : {}),
          url: page.url(),
          title: await page.title(),
          snapshot: snap,
          history,
          responseSchema: schema,
        },
        'agent-act',
      ),
    );
    const { type, ref, text, key, url } = answer.action;
    if (type === 'done') return taken;
    if (type === 'fail')
      throw new ActError(`agent.act could not reach "${goal}": ${text ?? answer.reasoning}`, taken);
    const target = ref ? targetOf(snap, ref) : null;
    if (ref && !target) {
      history.push(`ref ${ref} is not in the snapshot; nothing was done`);
      continue;
    }
    const a: RecordedAction = {
      type,
      ...(target ? { target } : {}),
      ...(text !== null && (type === 'fill' || type === 'select') ? { text } : {}),
      ...(key !== null && type === 'press' ? { key } : {}),
      ...(url !== null && type === 'goto' ? { url } : {}),
    };
    try {
      if (ref && type !== 'press' && type !== 'goto') {
        // Act through the live ref (exact element the model saw), record the role/name target for replay.
        const live = page.locator('aria-ref=' + ref);
        if (type === 'click') await live.click({ timeout: 5000 });
        else if (type === 'hover') await live.hover({ timeout: 5000 });
        else if (type === 'check') await live.check({ timeout: 5000 });
        else if (type === 'uncheck') await live.uncheck({ timeout: 5000 });
        else if (type === 'fill') await live.fill(text ?? '', { timeout: 5000 });
        else if (type === 'select')
          await live.selectOption({ label: text ?? '' }, { timeout: 5000 });
        await settle(page);
      } else await perform(page, a);
      taken.push(a);
      history.push('done: ' + describe(a));
    } catch (e) {
      history.push(`failed: ${describe(a)}: ${String(e).split('\n')[0].slice(0, 200)}`);
    }
  }
  throw new ActError(`agent.act gave up on "${goal}" after ${maxSteps} actions`, taken);
}

export function describe(a: RecordedAction): string {
  const t = a.target
    ? ` ${a.target.role} "${a.target.name}"${a.target.nth ? ' #' + (a.target.nth + 1) : ''}`
    : '';
  return (
    a.type +
    t +
    (a.text !== undefined ? ` "${a.text}"` : '') +
    (a.key ? ' ' + a.key : '') +
    (a.url ? ' ' + a.url : '')
  );
}
