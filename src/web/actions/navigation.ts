/** Moving between pages and tabs: open, back, revisit, switch tab, wait. */
import { timeoutFactor } from '../browser/screenshot.js';
import { openAllowed } from '../session.js';
import { type ActionHandlers } from './types.js';

export const navigationActions = {
  back: async (run) => {
    await run.page!.goBack({
      waitUntil: 'domcontentloaded',
      timeout: Math.round(10000 * timeoutFactor()),
    });
    return;
  },
  wait: async (run, action) => {
    await run.page!.waitForTimeout(action.seconds * 1000);
    return;
  },
  switch_tab: async (run, action) => {
    const target = run.pages[action.index];
    if (!target || target.isClosed()) throw Error('No open tab at index ' + action.index);
    run.page = target;
    await run.page.bringToFront();
    return;
  },
  revisit: async (run, action) => {
    if (!run.visited.has(action.url))
      throw Error(
        'revisit accepts only a URL this run already visited. Visited: ' +
          [...run.visited].slice(-8).join(' | '),
      );
    await run.page!.goto(action.url, { waitUntil: 'domcontentloaded', timeout: 15000 });
    return;
  },
  open: async (run, action) => {
    if (!openAllowed(run, action.url))
      throw Error(
        'open accepts only a URL the request names (requestUrls: ' +
          run.requestUrls.join(' | ') +
          '), another page of one of those sites, or a page this run already visited. Not: ' +
          action.url,
      );
    if (action.tab === 'new') {
      const np = await run.context!.newPage();
      run.page = np;
      await run.page.bringToFront();
      run.clock?.activate(run.page);
      run.live?.activate(run.page);
    }
    await run.page!.goto(action.url, {
      waitUntil: 'domcontentloaded',
      timeout: Math.round(15000 * timeoutFactor()),
    });
    return;
  },
} satisfies Partial<ActionHandlers>;
