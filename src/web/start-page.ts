/** The first navigation of a run: opening the start page, waiting for it to settle, and recording how that went. */
import { type Plan } from '../protocol/controller.js';
import { type Page } from 'playwright';
import { navEnd } from './session.js';
import { firstLoadWaits, PROXY_ERROR } from '../services/egress.js';
import {
  type RunBasics,
  type Observation,
  type Evidence,
  type Verdicts,
  type Actors,
  type LoopState,
  type RunReport,
  type RunSetup,
} from '../engine/context.js';
import { type BrowserSession } from './browser-state.js';

/** Checklist items satisfied by opening the start URL (see runV12). */
export function openStartIds(plan: Plan, startUrl: string): string[] {
  const first: any = plan.obligations[0];
  if (!first || first.kind !== 'action' || first.dependsOn?.length || first.preconditions?.length)
    return [];
  // The gate's requirement ("Start on the X page.") and the request's own words ("As a shopper starting on the X page",
  // "On the Media page") both count: on 2026-11-04 none of 13 bench plans matched the quote alone, and the actor then went
  // back to the start page at the end of four runs to evidence it (a navigate, a capture and two decisions each).
  const texts = [first.sourceQuote, first.requirement]
    .map((t) => String(t ?? '').trim())
    .filter(Boolean);
  const opens = (text: string) => {
    if (
      !/^(open|go to|goto|visit|navigate to|load|launch|browse to|start(ing)? (at|on|from)|(as an? [a-z-]+ )?starting (at|on|from)|on the)\b/i.test(
        text,
      )
    )
      return false;
    if (
      /\b(new|another|second|other|admin|separate)\b.{0,20}\b(tab|window|site|page|app|account)\b/i.test(
        text,
      ) ||
      /\b(sign|log)\s?in\b/i.test(text)
    )
      return false;
    const urls = text.match(/https?:\/\/[^\s"')]+/g) ?? [];
    let start = '';
    try {
      start = new URL(startUrl).host;
    } catch {}
    if (
      urls.some((u) => {
        try {
          return new URL(u).host !== start;
        } catch {
          return true;
        }
      })
    )
      return false;
    // Only the opening itself: a further verb (click, search, upload…) makes it a composite requirement the navigate does not evidence.
    if (
      text.replace(/^as an? [a-z-]+ /i, '').split(/\s+/).length > 8 ||
      /[,;]|\b(and|then)\b/i.test(text)
    )
      return false;
    return true;
  };
  return texts.some(opens) ? [first.id] : [];
}

export const openStartPage = async (
  run: RunBasics &
    Observation &
    Evidence &
    Verdicts &
    Actors &
    LoopState &
    RunReport &
    RunSetup &
    BrowserSession,
) => {
  await run.clock?.ready(run.page!);
  run.clock?.activate(run.page!);
  await run.readiness.get(run.page!)!.before();
  const navStart = Date.now() - run.started;
  const navRetries: any[] = [];
  let resp: Awaited<ReturnType<Page['goto']>>;
  // A first load that times out or fails at the network level (slow or briefly unreachable site) is retried once
  // with a longer timeout before the run is declared an engine failure.
  await run.trackerReady.get(run.page!);
  // How long the first page takes, and which requests held it up (a site whose scripts stall in a datacentre browser
  // shows nothing for many seconds; the report and the live view say why instead of looking stuck).
  const navT0 = Date.now();
  run.navReq = new Map<any, number>();
  run.navSlow = [];
  const onNavReq = (q: any) => run.navReq.set(q, Date.now()),
    onNavDone = (q: any) => navEnd(run, q),
    onNavFail = (q: any) => navEnd(run, q, q.failure()?.errorText);
  run.page!.on('request', onNavReq);
  run.page!.on('requestfinished', onNavDone);
  run.page!.on('requestfailed', onNavFail);
  run.navigatingSince = Date.now();
  try {
    // Attached to a test's page (agent.act): the step starts where the test is, so nothing is loaded.
    resp = run.options.attach
      ? null
      : await run.page!.goto(run.request.url, { waitUntil: 'domcontentloaded' });
  } catch (e) {
    if (!/Timeout|net::ERR_/i.test(String(e))) throw e;
    // One more try after a network failure; a failed proxy tunnel gets several, spaced out, always through the same proxy.
    let last: unknown = e,
      done = false;
    resp = null;
    for (const wait of firstLoadWaits(String(e))) {
      navRetries.push({ error: String(last).split('\n')[0].slice(0, 160), waitMs: wait });
      await run.page!.waitForTimeout(wait);
      try {
        resp = await run.page!.goto(run.request.url, {
          waitUntil: 'domcontentloaded',
          timeout: 45000,
        });
        done = true;
        break;
      } catch (e2) {
        last = e2;
        if (!PROXY_ERROR.test(String(e2))) throw e2;
      }
    }
    if (!done) throw last;
  }
  // A transient server error on the very first load (5xx) is retried twice with backoff before the controller sees the page.
  for (const wait of [4000, 8000]) {
    const st = resp?.status() ?? 0;
    if (st < 500) break;
    navRetries.push({ status: st, waitMs: wait });
    await run.page!.waitForTimeout(wait);
    resp = await run.page!.reload({ waitUntil: 'domcontentloaded' }).catch(() => resp);
  }
  const r0 = await run.readiness.get(run.page!)!.settle();
  const navMs = Date.now() - navT0;
  run.navigatingSince = 0;
  for (const [q, t] of run.navReq)
    if (Date.now() - t >= 2000 && run.navSlow.length < 40) {
      let u = q.url();
      try {
        const x = new URL(u);
        u = x.host + x.pathname.slice(0, 60);
      } catch {}
      run.navSlow.push({
        url: u,
        type: q.resourceType(),
        ms: Date.now() - t,
        failed: 'still loading',
      });
    }
  run.page!.off('request', onNavReq);
  run.page!.off('requestfinished', onNavDone);
  run.page!.off('requestfailed', onNavFail);
  run.navSlow.sort((a, b) => b.ms - a.ms);
  const busy = (r0 as any).errors?.some((e: string) => /probe timed out/.test(e));
  const navNote =
    navMs >= 8000
      ? `The page took ${(navMs / 1000).toFixed(1)} s to load${run.navSlow[0] ? ` (slowest: ${run.navSlow[0].url}, ${(run.navSlow[0].ms / 1000).toFixed(1)} s${run.navSlow[0].failed ? ', ' + run.navSlow[0].failed : ''})` : ''}${busy ? '; its scripts kept the page busy' : ''}.`
      : null;
  run.trace.push({
    id: 'a0',
    op: 'navigate',
    ...(run.actors.length > 1 ? { actor: run.actors[run.active].name } : {}),
    status: 'passed',
    url: run.request.url,
    ...(navRetries.length ? { serverErrorRetries: navRetries, finalStatus: resp?.status() } : {}),
    at: new Date().toISOString(),
    requirements: run.startIds,
    actual: { driver: 'playwright', dispatched: true },
    readiness: r0,
    caption: 'Open the starting page',
    motion: {
      startMs: navStart,
      endMs: Date.now() - run.started,
      sourceTargetId: run.clock?.key(run.page!) ?? 'tab-0',
      targetId: run.clock?.key(run.page!) ?? 'tab-0',
    },
  });
  {
    const a0 = run.trace.find((t) => t.id === 'a0');
    if (a0) {
      a0.loadMs = navMs;
      if (run.navSlow.length) a0.slowRequests = run.navSlow.slice(0, 8);
      if (navNote) a0.intent = { description: 'Open the starting page', expectedEffect: navNote };
    }
  }
  run.live?.step({
    id: 'a0',
    n: 1,
    label: 'Open the starting page',
    kind: 'navigate',
    status: 'passed',
    url: run.page!.url(),
    navigated: true,
    tab: 0,
    at: new Date().toISOString(),
    detail: navNote,
  });
  run.fullIndex = [];
  // Ref-anchored gesture geometry. Every point comes from live element boxes (top-level viewport CSS px).
  run.round = (p: { x: number; y: number }) => ({ x: Math.round(p.x), y: Math.round(p.y) });
  // Read-only engine operations. Probes are recorded in the trace (op=probe) so the verifier sees them as engine facts.
  run.probeCount = 0;
  run.normText = (t: string) =>
    String(t ?? '')
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase();
  // Reproduce before reporting: a mismatch is a bug report, so the first time a requirement is judged a mismatch the
  // controller must reproduce it on the live page (re-establish inputs through the UI, commit them, reach pages via the
  // site's navigation, let the page settle, re-record) and the verifier re-judges with all evidence. Reproduced ->
  // assertion_failure. Not reproduced with a named tester-side cause -> continue (the earlier reading was an agent
  // error). Not reproduced and no cause named -> intermittent_mismatch, reported for a human, never a pass.
  run.reproduceAsked = new Set<string>();
  run.reproRounds = 0;
  // The last browser-action entry (probes are interleaved in the trace but are not actions).
  run.lastAct = () => {
    for (let i = run.trace.length - 1; i >= 0; i--)
      if (run.trace[i].op !== 'probe') return run.trace[i];
    return undefined;
  };
  run.consecutiveInvalid = 0;
  run.loadingStreak = 0;
  run.quietLoadingReports = 0;
  run.loadingAssessment = null;
  run.finishes = 0;
};
