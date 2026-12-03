/** What the run listens to on every page it opens: dialogs, downloads, file choosers, console, network, new tabs. */
import { type Page } from 'playwright';
import { blockTrackers } from './browser/trackers.js';
import { addPageError } from '../evidence/page-errors.js';
import { openAIRedact } from '../common/redact.js';
import { actionReadiness } from './browser/readiness.js';
import { basename, join } from 'node:path';
import { mkdir } from 'node:fs/promises';
import { inspectFile } from '../files/inspect.js';
import { logConsole, sameSite, logNetwork, followClosedTab } from './session.js';
import {
  type RunBasics,
  type SiteLog,
  type Services,
  type RunFiles,
  type Evidence,
  type LoopState,
} from '../engine/context.js';
import { type BrowserSession } from './browser-state.js';

export const makeAttach =
  (run: RunBasics & SiteLog & Services & RunFiles & Evidence & LoopState & BrowserSession) =>
  (p: Page) => {
    if (run.pages.includes(p)) return;
    run.pages.push(p);
    run.live?.attach(p.context(), p); // a page may belong to an actor's own context
    if (run.live) {
      const t = () => {
        p.title()
          .then((x) => run.titles.set(p, x))
          .catch(() => {});
      };
      p.on('domcontentloaded', t);
      p.on('load', t);
    }
    if (run.request.trackers === 'block')
      run.trackerReady.set(
        p,
        blockTrackers(p, run.trackerStats).catch((e) => {
          (run.trackerStats as any).error = String(e).slice(0, 160);
        }),
      );
    p.on('console', (m) => {
      try {
        const t = m.type(),
          u = m.location()?.url || null,
          x = m.text();
        // A CSP refusal with no source location is the site refusing the engine's own injected styles (overlays, markers),
        // not something the site did: leave it out of the site's log.
        if ((t === 'error' || t === 'warning') && !(!u && /Content Security Policy/i.test(x)))
          logConsole(run, t, x, u);
      } catch {}
    });
    p.on('pageerror', (e) => {
      try {
        logConsole(run, 'error', String(e?.message ?? e), p.url());
        addPageError(run.pageErrors, e, {
          pageUrl: p.url(),
          step: run.lastActId(),
          decision: run.decisionsCount,
          at: Date.now() - run.started,
          sameSite,
          redact: openAIRedact,
        });
      } catch {}
    }); // + pageErrors
    p.on('response', (r) => {
      try {
        const st = r.status();
        if (st >= 400) logNetwork(run, r.request().method(), r.url(), st, null);
      } catch {}
    });
    p.on('requestfailed', (q) => {
      try {
        const f = q.failure()?.errorText ?? '';
        if (!/ABORTED|BLOCKED_BY_CLIENT|^inspector$/i.test(f))
          logNetwork(run, q.method(), q.url(), null, f.slice(0, 120) || 'failed');
      } catch {}
    });
    p.on('response', (r) => {
      try {
        const st = r.status();
        if (
          (st >= 500 || st === 429) &&
          r.request().isNavigationRequest() &&
          r.frame() === p.mainFrame()
        )
          run.siteErrors.push({
            at: Date.now() - run.started,
            kind: 'http',
            status: st,
            url: r.url().slice(0, 200),
            decision: run.decisionsCount,
          } as any);
        else if (
          (st >= 500 || st === 429) &&
          ['fetch', 'xhr'].includes(r.request().resourceType()) &&
          sameSite(r.url(), p.url()) &&
          run.serviceErrors.length < 200
        )
          run.serviceErrors.push({
            at: Date.now() - run.started,
            status: st,
            url: r.url().slice(0, 200),
            decision: run.decisionsCount,
          });
      } catch {}
    });
    p.on('requestfailed', (q) => {
      try {
        const f = q.failure()?.errorText ?? '';
        if (
          ['fetch', 'xhr'].includes(q.resourceType()) &&
          !/ABORTED|BLOCKED_BY_CLIENT|^inspector$/i.test(f) &&
          sameSite(q.url(), p.url()) &&
          run.serviceErrors.length < 200
        )
          run.serviceErrors.push({
            at: Date.now() - run.started,
            status: 0,
            url: q.url().slice(0, 200),
            error: f.slice(0, 80),
            decision: run.decisionsCount,
          });
      } catch {}
    });
    run.clock?.attach(run.context!, p);
    run.readiness.set(p, actionReadiness(p, { signal: run.controller.signal }));
    p.on('dialog', async (d) => {
      // During the act that gave the answer, every dialog gets it; after the act, the first dialog within the grace
      // period does, and the answer is spent (browser-state.ts).
      const armed = run.dialogAnswer,
        a = armed && (armed.until === undefined || Date.now() <= armed.until) ? armed : null;
      if (armed?.until !== undefined) run.dialogAnswer = null;
      else if (armed) armed.used = true;
      const accept = !!a?.accept,
        text = accept && d.type() === 'prompt' && a?.text != null ? String(a.text) : undefined; // answered as the act says
      run.events.push({
        at: new Date().toISOString(),
        kind: 'dialog',
        type: d.type(),
        message: d.message().slice(0, 300),
        handled: accept ? 'accepted' : 'dismissed',
        ...(text !== undefined ? { answer: text.slice(0, 200) } : {}),
      });
      await (accept ? d.accept(text) : d.dismiss()).catch(() => {});
    });
    p.opener()
      .then((o) => {
        if (o) run.openers.set(p, o);
      })
      .catch(() => {});
    p.on('close', () => {
      if (run.page === p && !run.tearingDown)
        try {
          followClosedTab(run);
        } catch {}
    }); // V12
    p.on('popup', () => {
      run.events.push({ at: new Date().toISOString(), kind: 'popup' });
    });
    p.on('filechooser', (c) => {
      run.chooser = c;
      run.events.push({ at: new Date().toISOString(), kind: 'filechooser' });
    });
    p.on('download', (d) => {
      const n = run.downloads.length,
        entry: any = {
          id: 'd' + n,
          kind: 'download',
          name: basename(d.suggestedFilename()),
          path: 'downloads/' + n + '-' + basename(d.suggestedFilename()),
          pageUrl: p.url(),
          at: new Date().toISOString(),
          status: 'pending',
        };
      run.downloads.push(entry);
      run.events.push({ at: entry.at, kind: 'download', id: entry.id, name: entry.name });
      run.downloadTasks.push(
        (async () => {
          try {
            await mkdir(run.out + '/downloads', { recursive: true });
            await d.saveAs(join(run.out, entry.path));
            Object.assign(entry, (await inspectFile(join(run.out, entry.path), entry.name)).fact);
            entry.status = 'saved';
          } catch (e) {
            entry.status = 'failed';
            entry.error = String(e);
          }
        })(),
      );
    });
  };
