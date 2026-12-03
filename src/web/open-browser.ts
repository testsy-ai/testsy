/** Starting the browser for a run: the context, its listeners, the first page, and the files the request supplies. */
import { VisionVideoClock } from './browser/video-clock.js';
import { installShow } from './browser/present.js';
import { type Page } from 'playwright';
import { startLiveView } from './live-view.js';
import { makeAttach } from './page-events.js';
import { resolve, basename, join } from 'node:path';
import { stat, copyFile } from 'node:fs/promises';
import { inspectFile } from '../files/inspect.js';
import { loadLibrary, UPLOAD_HINT } from '../files/library.js';
import { openStartIds } from './start-page.js';
import {
  type RunBasics,
  type ModelCalls,
  type RunEnvironment,
  type SiteLog,
  type Services,
  type RunFiles,
  type Evidence,
  type Verdicts,
  type LoopState,
  type RunReport,
  type RunSetup,
} from '../engine/context.js';
import { type BrowserSession } from './browser-state.js';

// "Open the page / the board / the site" as the first checklist item is done by the engine's own start navigation:
// the navigation step cites it, so the controller is not sent back to capture proof of having opened the page.
// Only the first item, with no preconditions, worded as opening something, and naming no other site or tab.
export const openBrowser = async (
  run: RunBasics &
    ModelCalls &
    RunEnvironment &
    SiteLog &
    Services &
    RunFiles &
    Evidence &
    Verdicts &
    LoopState &
    RunReport &
    RunSetup &
    BrowserSession,
) => {
  run.startIds = openStartIds(run.contract, run.request.url);
  ({ profile: run.profile, viewport: run.viewport } = await run.browserBoot!);
  if (!run.context) throw Error('The browser did not start');
  if (run.request.recordVideo) run.clock = new VisionVideoClock(run.out, run.started, run.viewport);
  if (run.request.recordVideo) await installShow(run.context, run.device.touch);
  // Live view (container runs, QA_LIVE_URL set): the active tab's screencast goes to the control plane; not evidence.
  // Page titles for the live view's tab badge (cached on load: the state callback must stay synchronous and cheap).
  run.titles = new WeakMap<Page, string>();
  startLiveView(run);
  run.attach = makeAttach(run);
  run.context.on('page', run.attach);
  run.context.pages().forEach(run.attach);
  run.page = run.options.attach?.page ?? run.pages[0] ?? (await run.context.newPage());
  for (const [i, p] of run.request.uploads.entries()) {
    const path = resolve(p);
    if (!(await stat(path)).isFile()) throw Error('Upload is not a file');
    const dest = 'original-' + i + '-' + basename(p);
    await copyFile(path, join(run.out, dest));
    run.originals.push({
      id: 'f' + i,
      kind: 'original',
      file: i,
      name: basename(p),
      path: dest,
      ...(await inspectFile(join(run.out, dest), basename(p))).fact,
    });
    run.fileAbs.set(i, join(run.out, dest));
  }
  // QA file library (synthetic photos, videos, CSVs, PDFs, bad files): indexes after the request's own files.
  run.library = await loadLibrary().catch(() => null);
  run.libBase = run.originals.length;
  run.offerLibrary =
    !!run.library && (UPLOAD_HINT.test(run.request.scenario) || run.request.uploads.length > 0);
};
