/**
 * `agent.act` on the engine's own actor: the same page reading, vision, gestures, dialogs, tabs and files as a
 * plain-words test, on the test's open page, in the engine's `act` mode (no plan call: the goal is the one checklist
 * item; no verifier: the test's own checks judge the outcome). A passed step is compiled into a warm lock, kept in
 * the replay cache, and replayed by the engine on later runs, asking the model only where the page differs.
 */
import { join } from 'node:path';
import { readFile } from 'node:fs/promises';
import type { Page } from 'playwright';
import { runV12 } from '../run.js';
import { compileWarmLockV12 } from '../warm/lock.js';
import type { Ask } from '../model/ask.js';
import { instantiate, templatize } from './cache.js';

export interface EngineActResult {
  passed: boolean;
  /** passed, or the engine's category (tester_limitation, blocked_by_site, engine_failure, ...). */
  category: string;
  error?: string;
  calls: number;
  costUsd: number | null;
  actions: string[];
  /** A replay that left the recording (the engine finished the step itself). */
  healed: boolean;
  runDir: string;
}

export interface EngineActInput {
  page: Page;
  ask: Ask;
  usage: () => Record<string, unknown>;
  out: string;
  goal: string;
  /** Extra words for the actor only (why a recording or written steps were left). */
  note?: string;
  maxSteps: number;
  capUsd: number;
  /** A recorded step to replay (the warm lock), with `{{name}}` where the test's params go. */
  lock?: unknown;
  params?: Record<string, string>;
  /** The params the lock names (CacheEntry.params); without it every `{{name}}` in the lock is one. */
  lockParams?: string[];
  /** The test's params the goal does not name: values the actor may type (an email, a search term). */
  values?: Record<string, string>;
  /** CI with --strict-cache: a replay that leaves the recording fails instead of finishing live. */
  strict?: boolean;
  /** A sign-in account for the step: the actor sees its name and username and types the password unseen. */
  credential?: { name: string; username: string; password: string };
  signal?: AbortSignal;
}

/** The checklist of an act step: the goal, as one action. */
export const actContract = (goal: string) => ({
  source: 'engine' as const,
  obligations: [
    {
      id: 'goal',
      kind: 'action' as const,
      requirement: goal,
      sourceQuote: goal,
      phase: 'checkpoint' as const,
      dependsOn: [],
    },
  ],
});

/** A lock with each param's value written as `{{name}}`, so it replays with the next run's values. */
export const templateLock = (lock: unknown, params: Record<string, string>) =>
  JSON.parse(templatize(JSON.stringify(lock), params));
export const instantiateLock = (lock: unknown, params: Record<string, string>, only?: string[]) =>
  JSON.parse(instantiate(JSON.stringify(lock), params, only));

export async function engineAct(i: EngineActInput): Promise<EngineActResult> {
  const url = i.page.url();
  const runDir = join(i.out, 'run');
  if (!/^https?:/.test(url))
    return {
      passed: false,
      category: 'no_page',
      error: `agent.act needs an open page (it is on ${url}): give the test a url option, or call page.goto first`,
      calls: 0,
      costUsd: 0,
      actions: [],
      healed: false,
      runDir,
    };
  const values = Object.entries(i.values ?? {});
  const scenario = [
    i.goal,
    values.length
      ? 'Values for this step: ' + values.map(([k, v]) => `${k} = ${JSON.stringify(v)}`).join('; ')
      : '',
    i.note ? `Note: ${i.note}` : '',
  ]
    .filter(Boolean)
    .join('\n\n');
  const request = {
    url,
    scenario,
    contract: actContract(i.goal),
    mode: 'act',
    recordVideo: false,
    uiInspection: 'off',
    trackers: 'allow',
    maxActions: Math.min(200, Math.max(30, i.maxSteps)),
    maxCostUsd: Math.min(5, Math.max(0.01, i.capUsd)),
    ...(i.credential
      ? { credentials: [{ name: i.credential.name, username: i.credential.username }] }
      : {}),
  };
  const lock = i.lock ? instantiateLock(i.lock, i.params ?? {}, i.lockParams) : undefined;
  const run = await runV12(request, {
    out: runDir,
    ask: i.ask,
    usage: i.usage,
    attach: { context: i.page.context(), page: i.page },
    ...(i.credential ? { secrets: [i.credential] } : {}),
    ...(lock ? { warm: lock, policy: i.strict ? 'strict' : 'adaptive' } : {}),
    ...(i.signal ? { signal: i.signal } : {}),
  });
  const r: any = run.result;
  const trace: any[] = JSON.parse(
    await readFile(join(runDir, 'trace.json'), 'utf8').catch(() => '[]'),
  );
  const actions = trace
    .filter((t) => t.op === 'act' && t.status !== 'failed')
    .map((t) => String(t.caption ?? t.intent?.description ?? 'act').slice(0, 160));
  // A replay that needed the model left the recording somewhere and was finished live.
  const healed = !!lock && (r.calls ?? 0) > 0;
  return {
    passed: r.status === 'passed',
    category: r.status === 'passed' ? 'passed' : String(r.category),
    ...(r.status === 'passed' ? {} : { error: String(r.error ?? r.category) }),
    calls: r.calls ?? 0,
    costUsd: r.usage?.knownCostUsd ?? null,
    actions,
    healed,
    runDir,
  };
}

/**
 * A test step's recording replays what the step did, as e2e's does: every element step is found again by identity, and
 * a page that differs on a later run is healed live from there. So the compile's classification (identity, position,
 * choice, optional), which a proof run's warm replay needs to re-decide inventory and skip incidental overlays, is not
 * asked of the model: on e2e's benchmark that was one call per recorded step (39 calls, 11 % of a cold run's cost).
 */
export const replayAsIs =
  (ask: Ask): Ask =>
  async (prompt, input: any, purpose, images) =>
    purpose === 'warm-compile'
      ? {
          steps: (input.steps as { id: string }[]).map((s) => ({
            id: s.id,
            selection: 'identity',
            optional: false,
            reason: 'a test step replays what it did; a page that differs is healed live',
          })),
        }
      : ask(prompt, input, purpose, images);

/** The warm lock of a passed act step, with the test's params written as `{{name}}`, and the names it uses. */
export async function recordAct(
  runDir: string,
  ask: Ask,
  params: Record<string, string>,
): Promise<{ lock: unknown; params: string[] }> {
  const lock = await compileWarmLockV12(runDir, replayAsIs(ask));
  const kept = JSON.parse(JSON.stringify(lock));
  kept.coldOut = '(recorded)';
  // Saved looks for visual self-heal are files in this run's results folder: not portable, so left out.
  for (const s of kept.steps ?? []) delete s.visual;
  const templated = templateLock(kept, params),
    text = JSON.stringify(templated);
  return { lock: templated, params: Object.keys(params).filter((k) => text.includes(`{{${k}}}`)) };
}
