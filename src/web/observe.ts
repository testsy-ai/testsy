/** Observing the page: the elements and the screenshot the controller is shown each turn. */
import { type View } from '../evidence/evidence.js';
import { observePage } from './browser/observe.js';
import { type PageObservation } from '../data/observation.js';
import { showHide } from './browser/present.js';
import { join } from 'node:path';
import { takeVisionScreenshot } from './browser/screenshot.js';
import {
  type RunBasics,
  type RunEnvironment,
  type SiteLog,
  type Observation,
  type Evidence,
  type LoopState,
} from '../engine/context.js';
import { type BrowserSession } from './browser-state.js';
import { followClosedTab } from './session.js';

export const observeOnce = async (
  run: RunBasics & RunEnvironment & SiteLog & Observation & Evidence & LoopState & BrowserSession,
): Promise<{ view: View; observation: PageObservation }> => {
  const t0 = Date.now();
  let t = t0;
  const lap = (k: keyof typeof run.obsTiming) => {
    const n = Date.now();
    (run.obsTiming as any)[k] += n - t;
    t = n;
  };
  run.obsTiming.count++;
  run.guard();
  await run.page!.waitForLoadState('domcontentloaded', { timeout: 3000 }).catch(() => {});
  lap('loadMs');
  if (run.request.recordVideo) await showHide(run.page!);
  const screenshot = join(run.out, `screen-${run.views.length}.png`);
  await run.clock?.ready(run.page!);
  run.clock?.activate(run.page!);
  run.live?.activate(run.page!);
  if (run.clock) run.clock.capturing = true;
  lap('videoMs');
  let geometry;
  try {
    geometry = await takeVisionScreenshot(run.page!, screenshot, undefined, { caret: 'initial' });
  } finally {
    if (run.clock) run.clock.capturing = false;
  }
  lap('screenshotMs');
  const view: View = {
    id: 's' + run.views.length,
    screenshot,
    url: run.page!.url(),
    tab: run.pages.indexOf(run.page!),
    at: new Date().toISOString(),
    atMs: Date.now() - run.started,
    tabKey: run.clock?.key(run.page!) ?? 'tab-' + run.pages.indexOf(run.page!),
    width: geometry.width,
    height: geometry.height,
    scrollX: geometry.scrollX,
    scrollY: geometry.scrollY,
    revision: run.revision,
  };
  run.views.push(view);
  run.visited.add(view.url);
  {
    const se: any = view.url.startsWith('file:')
      ? null
      : await run
          .page!.evaluate(() => {
            const t = (
              document.title +
              ' \n ' +
              (document.body ? document.body.innerText : '')
            ).slice(0, 4000);
            const m = t.match(
              /\b(?:error(?:\s+code)?:?\s*|http\s+)(5\d\d)\b|\b(5\d\d)\s+(?:bad gateway|service unavailable|gateway time-?out|internal server error)\b|\b(bad gateway|service (?:is )?(?:temporarily )?unavailable|gateway time-?out|internal server error|too many requests)\b/i,
            );
            if (!m) return null;
            // Docs pages about HTTP codes mention them too: only an error-code notice, a matching title or a short page counts.
            const strong =
              /error\s+code/i.test(m[0]) ||
              document.title.toLowerCase().includes(m[0].toLowerCase()) ||
              (document.body ? document.body.innerText.length : 0) < 2500;
            return strong ? { code: Number(m[1] || m[2]) || 0, text: m[0].slice(0, 80) } : null;
          })
          .catch(() => null);
    const key = se ? view.url + '|' + se.text : '';
    if (se && key !== run.lastErrorPageKey)
      run.siteErrors.push({
        at: Date.now() - run.started,
        kind: 'page',
        status: se.code,
        url: view.url.slice(0, 200),
        observation: view.id,
        text: se.text,
        decision: run.decisionsCount,
      } as any);
    run.lastErrorPageKey = key;
  }
  // UI defect monitor: in-page checks now (this exact state); any vision look runs later in the background.
  lap('siteErrorMs');
  if (!view.url.startsWith('file:'))
    await run.ui.observe(run.page!, {
      id: view.id,
      screenshot,
      url: view.url,
      width: view.width,
      height: view.height,
      at: view.at,
    });
  lap('uiMs');
  const previous = run.lastAct();
  if (previous && !previous.after) {
    previous.after = view.id;
    if (previous.motion && !previous.motion.endMs) {
      previous.motion.endMs = view.atMs;
      previous.motion.targetId = view.tabKey;
    }
  }
  const { index, ...observation } = await observePage(run.page!, {
    maxChars: run.request.observationChars,
  });
  run.fullIndex = index;
  lap('collectMs');
  run.obsTiming.maxMs = Math.max(run.obsTiming.maxMs, Date.now() - t0);
  run.observations.push({
    view: view.id,
    url: observation.url,
    listed: observation.truncation.listed,
    total: observation.truncation.total,
    canvases: observation.canvases,
    iframes: observation.iframes,
    shadowRoots: observation.shadowRoots,
    dialogs: observation.dialogs,
  });
  await run.save(`observation-${run.views.length - 1}.json`, observation);
  return { view, observation };
};

// a tab that closed itself (window.close) is left for the tab that opened it, also when it closes mid-look.
export const observe = async (
  run: RunBasics & RunEnvironment & SiteLog & Observation & Evidence & LoopState & BrowserSession,
) => {
  followClosedTab(run);
  try {
    return await observeOnce(run);
  } catch (e) {
    if (/has been closed|Target closed/i.test(String(e)) && followClosedTab(run))
      return observeOnce(run);
    throw e;
  }
};
