/**
 * The browser as the rest of the engine sees it (docs/open-source-plan-2026-11-30.md, step 2b). Planning, the control
 * loop, verification and warm replay reach the page only through `run.surface`; nothing outside src/web/
 * imports Playwright or touches the page. There is one implementation today, on Playwright
 * (src/web/playwright-surface.ts); another browser driver or a remote browser is another implementation of this
 * interface, and the brain does not change.
 *
 * Every method acts on the page the run is on now, which changes as the run follows new tabs and switches actors.
 */
import type { View, VisualCapture } from '../evidence/evidence.js';
import type { CompactElement, ObservedElement, PageObservation } from '../data/observation.js';
import type { ReadinessReceipt } from '../data/readiness.js';
import type { HostAnchor } from '../evidence/vision.js';
import type { LiveStats } from '../data/live-stats.js';

/** What the browser implementation keeps per actor (its tab). Empty here; the implementation fills it in
 * (src/web/browser-state.ts), so the brain stores it without knowing what it is. */
// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export interface ActorTab {}

export type Box = { x: number; y: number; width: number; height: number };

/** An element the page shows, as `find` reports it. */
export type FoundElement = {
  matchScore: number;
  ref: string;
  tag: string;
  role?: string;
  name?: string;
  text: string;
  value?: string;
  href?: string;
  state?: string[];
  group?: string;
  landmark?: string;
  frame?: string;
  at: [number, number, number, number];
  offscreen?: true;
  interactive?: true;
  occluded?: true;
};

export type FindResult = {
  matches: FoundElement[];
  note: string | undefined;
  controlNote?: string | undefined;
  expanders?: CompactElement[] | undefined;
  query: string;
  url: string;
  total: number;
  strongMatches: number;
  interactiveMatches: number;
  contentMatches: number;
};

/** One element as it is now, or why it could not be read (`stale`: the page no longer has it). */
export type ElementDescription =
  | {
      tag: any;
      role: any;
      text: any;
      value: string | undefined;
      box: Box;
      visible: boolean;
      inViewport: boolean;
      focused: boolean;
      disabled: boolean;
      checked: boolean | undefined;
      selected: boolean | undefined;
      pressed: boolean | undefined;
      expanded: any;
      connected: any;
      opensNewTab: boolean;
      ref: string;
      stale?: undefined;
      error?: undefined;
    }
  | { ref: string; stale: boolean; error: string };

/** A read-only step (probe) as it goes into the trace. */
export type ProbeStep = {
  action: { type: string };
  caption: string;
  requirements: any;
  before: string;
  after: string;
  url: string;
  tab: number;
  at: string;
  status: string;
  actual: { driver: string; readings: any[] };
  actor?: string | undefined;
  id: string;
  op: string;
};

export type Captured = { saved: VisualCapture[]; view: View };

export interface WebSurface {
  // Where the run is.
  /** The address of the page the run is on. */
  url(): string;
  /** How many tabs the run has open. */
  tabCount(): number;
  /** The page's viewport, or null when it has none. */
  viewport(): { width: number; height: number } | null;
  /** How far the page is scrolled. */
  scrollPosition(): Promise<{ x: number; y: number }>;
  /** Waits on the page, for things the page itself is doing (animations, transitions). */
  wait(ms: number): Promise<void>;
  /** Saves a screenshot of the viewport, or of a region of it, to `path`; it is kept out of the run's video. */
  screenshot(options: { path: string; clip?: Box }): Promise<void>;
  /** Whether the page is still busy: call `before` ahead of waiting, then `settle` to wait and read the result. */
  readiness(): { before(): Promise<void>; settle(): Promise<ReadinessReceipt> };
  /** How the live view of the run went (frames sent, dropped), or null when there was none. */
  liveStats(): LiveStats | null;
  /** Whether the run may open this address (the request's own sites and what they link to). */
  canOpen(url: string): boolean;

  // Reading the page.
  /** A new observation of the page: its elements, and a screenshot when vision is on. */
  observe(): Promise<{ view: View; observation: PageObservation }>;
  /** Elements whose text, name or label match `query`, best first. */
  find(query: string, limit?: number): Promise<FindResult>;
  /** One element by its ref, as it is now. */
  describe(ref: string): Promise<ElementDescription>;
  /** Where one element is on the screen after scrolling it into view, or null when the page no longer has it. */
  elementBox(ref: string): Promise<Box | null>;
  /** Reads values from the page without acting on it. */
  probe(op: any, view: View): Promise<ProbeStep>;
  /** Reads the items of a list or table. */
  extract(op: any): Promise<any>;
  /** Records values from elements as evidence. */
  capture(specs: any[], view: View): Promise<Captured>;
  /** Records values from boxes on the screenshot, read from the page's text where the box holds text. */
  captureVisual(
    specs: any[],
    view: View,
    replay?: boolean,
  ): Promise<Captured & { converted: any[] }>;
  /** A description of the bot challenge the page shows, or null when it shows none. */
  botChallenge(): Promise<string | null>;
  /** Where a host element saved by a passed run (canvas, video, frame) is now. */
  locateHost(host: HostAnchor): Promise<Box | null>;
  /** The element covering `el` where `target` is, when another element stands in front of it. */
  uncover(
    el: ObservedElement,
    target: any,
  ): Promise<{ status: 'unique'; element: ObservedElement; score: number; basis: string } | null>;

  // Acting.
  /** Carries out one decided action and returns its trace step. */
  act(op: any, view: View): Promise<any>;
  /** Hands the browser to another actor: its own tab, opened at its start page on first use. */
  switchActor(to: number, why: string, carry?: Record<string, string>): Promise<void>;
}
