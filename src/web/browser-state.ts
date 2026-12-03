/**
 * The browser session behind the Playwright surface: the context and its tabs, what is listened to on them, and what
 * the run's video and live view need. Only code under src/web/ sees it; the rest of the engine works through
 * WebSurface (src/engine/surface.ts).
 */
import { type Page, type chromium, type BrowserContext, type FileChooser } from 'playwright';
import { type VisionVideoClock } from './browser/video-clock.js';
import { type LiveView } from './browser/live.js';
import { actionReadiness } from './browser/readiness.js';
import { UiMonitor } from './browser/ui-monitor.js';
import { type RunContext } from '../engine/context.js';

declare module '../engine/surface.js' {
  interface ActorTab {
    page: Page | null;
    context: BrowserContext | null;
  }
}

export interface BrowserSession {
  context: BrowserContext | undefined;
  profileDir: string | undefined;
  page: Page | undefined;
  pages: Page[];
  launchOptions: Parameters<typeof chromium.launchPersistentContext>[1];
  actorProfileDirs: string[];
  titles: WeakMap<Page, string>;
  attach: (p: Page) => void;
  openers: WeakMap<Page, Page>;
  /**
   * How the site's next dialog is answered: as the act that raised it said. A page may open its dialog moments after
   * the act (a confirm on a timer): an answer no dialog used during its act stays armed until it answers one dialog,
   * DIALOG_GRACE_MS pass, or another act other than a wait is dispatched. With no answer, dialogs are dismissed.
   */
  dialogAnswer: { accept: boolean; text?: string | null; until?: number; used?: boolean } | null;
  chooser: FileChooser | undefined;
  granted: Map<BrowserContext, Map<string, Set<string>>>;
  tearingDown: boolean;
  readiness: Map<Page, ReturnType<typeof actionReadiness>>;
  clock: VisionVideoClock | undefined;
  live: LiveView | null;
  navReq: Map<any, number>;
  navSlow: { url: string; type: string; ms: number; failed?: string }[];
  trackerReady: Map<Page, Promise<unknown>>;
  ui: UiMonitor;
}

/** A run with its browser: what the composition root (runV12) builds, and what the web pieces receive. */
export type WebRun = RunContext & BrowserSession;

/** The browser session's state before the browser starts. */
export const initBrowserState = (run: WebRun) => {
  run.pages = [];
  run.readiness = new Map<Page, ReturnType<typeof actionReadiness>>();
  run.live = null as BrowserSession['live'];
  run.launchOptions = {};
  run.actorProfileDirs = []; // isolated actor contexts reuse the launch options
  run.dialogAnswer = null;
  run.tearingDown = false;
  run.granted = new Map<BrowserContext, Map<string, Set<string>>>();
  run.openers = new WeakMap<Page, Page>();
  run.trackerReady = new Map<Page, Promise<unknown>>();
  run.ui = new UiMonitor({
    out: run.out,
    ask: (p, i, purpose, images) => run.ask(p, i, purpose, images),
    maxVision: 8,
    warm: !!run.warm,
    enabled: run.request.uiInspection !== 'off',
    requirements: () =>
      (run.plan?.obligations ?? []).map((o) => ({ id: o.id, requirement: o.requirement })),
  });
};
