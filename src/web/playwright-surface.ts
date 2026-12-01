/** The browser on Playwright: the one implementation of WebSurface (src/engine/surface.ts). */
import type { WebSurface } from '../engine/surface.js';
import {
  type RunBasics,
  type ModelCalls,
  type RunEnvironment,
  type SiteLog,
  type RunFiles,
  type Observation,
  type Evidence,
  type Verdicts,
  type Actors,
  type LoopState,
} from '../engine/context.js';
import { type BrowserSession } from './browser-state.js';
import { describeRef, findElements, resolveRef } from './browser/observe.js';
import { observe } from './observe.js';
import { executeAction } from './execute.js';
import { runExtract, runProbe } from './probe.js';
import { addCaptures, captureVisualDomFirst } from './captures.js';
import { locateHost, uncover } from './locate.js';
import { switchActor } from './actor-tabs.js';
import { botChallengeOn, openAllowed } from './session.js';

export const playwrightSurface = (
  run: RunBasics &
    ModelCalls &
    RunEnvironment &
    SiteLog &
    RunFiles &
    Observation &
    Evidence &
    Verdicts &
    Actors &
    LoopState &
    BrowserSession,
): WebSurface => ({
  url: () => run.page!.url(),
  tabCount: () => run.pages.length,
  viewport: () => run.page!.viewportSize(),
  scrollPosition: () =>
    run.page!.evaluate('({x:scrollX,y:scrollY})') as Promise<{ x: number; y: number }>,
  wait: (ms) => run.page!.waitForTimeout(ms),
  screenshot: async (options) => {
    if (run.clock) run.clock.capturing = true;
    try {
      await run.page!.screenshot(options);
    } finally {
      if (run.clock) run.clock.capturing = false;
    }
  },
  liveStats: () => run.live?.stats ?? null,
  readiness: () => run.readiness.get(run.page!)!,
  canOpen: (url) => openAllowed(run, url),
  observe: () => observe(run),
  find: (query, limit) => findElements(run.page!, query, limit),
  describe: (ref) => describeRef(run.page!, ref),
  elementBox: async (ref) => {
    const h = await resolveRef(run.page!, ref).catch(() => null);
    if (!h) return null;
    await h.scrollIntoViewIfNeeded({ timeout: 2000 }).catch(() => {});
    const box = await h.boundingBox().catch(() => null);
    await h.dispose().catch(() => {});
    return box;
  },
  probe: (op, view) => runProbe(run, op, view),
  extract: (op) => runExtract(run, op),
  capture: (specs, view) => addCaptures(run, specs, view),
  captureVisual: (specs, view, replay) => captureVisualDomFirst(run, specs, view, replay),
  botChallenge: () =>
    run.page ? botChallengeOn(run.page).catch(() => null) : Promise.resolve(null),
  locateHost: (host) => locateHost(run, host),
  uncover: (el, target) => uncover(run, el, target),
  act: (op, view) => executeAction(run, op, view),
  switchActor: (to, why, carry) => switchActor(run, to, why, carry),
});
