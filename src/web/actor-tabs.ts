/** Runs with several actors: handing the browser from one actor to another (each actor has its own tab). */
import {
  type RunBasics,
  type ModelCalls,
  type RunEnvironment,
  type SiteLog,
  type Observation,
  type Evidence,
  type Actors,
  type LoopState,
} from '../engine/context.js';
import { type BrowserSession } from './browser-state.js';
import { type Page, chromium } from 'playwright';
import { mkdtemp } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { timeoutFactor } from './browser/screenshot.js';
import { observe } from './observe.js';

// actors: switch the run to another actor — its own tab (opened on first use at its start URL, else the request URL)
// and its own controller journal; the blackboard carries shared facts. Captures and checks stay run-wide.
export const switchActor = async (
  run: RunBasics &
    ModelCalls &
    RunEnvironment &
    SiteLog &
    Observation &
    Evidence &
    Actors &
    LoopState &
    BrowserSession,
  to: number,
  why: string,
  carry: Record<string, string> = {},
) => {
  const from = run.actors[run.active];
  from.page = run.page ?? null;
  from.journal = run.controllerTurns;
  Object.assign(run.blackboard, carry);
  const next = run.actors[to];
  run.active = to;
  run.controllerTurns = next.journal;
  if (!next.page || next.page.isClosed()) {
    // isolation 'context': the actor gets its own browser profile (own cookies, storage, sessions) launched with the run's
    // options; 'tab': a tab in the run's context. First use only; the actor's page is kept across switches.
    let np: Page;
    if (next.isolation === 'context') {
      if (!next.context) {
        const dir = await mkdtemp(join(tmpdir(), 'v12-actor-' + next.name + '-'));
        run.actorProfileDirs.push(dir);
        next.context = await chromium.launchPersistentContext(dir, run.launchOptions);
        next.context.setDefaultTimeout(Math.round(8000 * timeoutFactor()));
        next.context.setDefaultNavigationTimeout(Math.round(15000 * timeoutFactor()));
        next.context.on('page', run.attach);
        next.context.pages().forEach(run.attach);
      }
      np = next.context.pages()[0] ?? (await next.context.newPage());
    } else np = await run.context!.newPage();
    next.page = np;
    run.page = np;
    await run.page.bringToFront();
    await run.clock?.ready(run.page).catch(() => {});
    run.clock?.activate(run.page);
    run.live?.activate(run.page);
    const url = next.startUrl ?? run.request.url;
    run.visited.add(url);
    await run.page
      .goto(url, {
        waitUntil: 'domcontentloaded',
        timeout: Math.round(15000 * timeoutFactor()),
      })
      .catch((e) => {
        run.recoveries.push({
          at: new Date().toISOString(),
          reason: 'actor-start-failed',
          actor: next.name,
          detail: String(e).slice(0, 200),
        });
      });
  } else {
    run.page = next.page;
    await run.page.bringToFront();
    run.clock?.activate(run.page);
    run.live?.activate(run.page);
  }
  run.actorSwitches.push({
    at: new Date().toISOString(),
    from: from.name,
    to: next.name,
    why,
    carry: Object.keys(carry),
    step: run.trace.length,
  });
  await run.save('actors.json', {
    actors: run.actors.map((a) => ({
      name: a.name,
      role: a.role,
      startUrl: a.startUrl,
      isolation: a.isolation,
      obligations: a.obligations,
      turns: a.journal.length,
    })),
    blackboard: run.blackboard,
    switches: run.actorSwitches,
  });
  run.feedback = {
    operation: 'actor-switch',
    youAreNow: next.name,
    role: next.role,
    from: from.name,
    why,
    ...(Object.keys(carry).length ? { carried: carry } : {}),
    instruction:
      'You now act as ' +
      next.name +
      ' (' +
      next.role +
      ") in its own tab; the checklist below is this actor's. Use blackboard values where the request refers to what another actor did.",
  };
  ({ view: run.view, observation: run.observation } = await observe(run));
};
