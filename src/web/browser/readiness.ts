/** Whether a page is still busy (network, DOM, animations) before an action or an observation. */
import type { Page, Request, Response } from 'playwright';
import { randomUUID } from 'node:crypto';
import {
  type ReadinessOptions,
  type ReadinessSnapshot,
  type ReadinessReceipt,
} from '../../data/readiness.js';
export {
  type ReadinessOptions,
  type ReadinessSnapshot,
  type ReadinessReceipt,
} from '../../data/readiness.js';

/** Timing hints only: no page text, form values, captures or assertion decisions. */
export function actionReadiness(page: Page, options: ReadinessOptions = {}) {
  const timeoutMs = options.timeoutMs ?? 3000,
    minWaitMs = options.minWaitMs ?? 500,
    quietMs = options.quietMs ?? 400,
    pollMs = options.pollMs ?? 75;
  if (
    !Number.isFinite(timeoutMs) ||
    timeoutMs <= 0 ||
    timeoutMs > 3000 ||
    !Number.isFinite(minWaitMs) ||
    minWaitMs < 0 ||
    minWaitMs > timeoutMs ||
    !Number.isFinite(quietMs) ||
    quietMs < 0 ||
    !Number.isFinite(pollMs) ||
    pollMs <= 0
  )
    throw Error('Invalid bounded readiness options');
  const key = '__qaV10Readiness_' + randomUUID().replaceAll('-', ''),
    pending = new Map<Request, number>();
  type DomSignals = {
    domQuietMs: number;
    readyState: string;
    busyElements: number;
    finiteAnimations: number;
  };
  let generation = 0,
    started = 0,
    networkAt = Date.now(),
    disposed = false,
    lastSignals: { state: DomSignals; at: number } | null = null;
  const errors = new Set<string>();
  const abort = () => {
    if (options.signal?.aborted) throw options.signal.reason ?? Error('Readiness interrupted');
  };
  async function probe<T>(operation: Promise<T>): Promise<T> {
    // A blocked page main thread must not turn a bounded hint into an unbounded wait.
    abort();
    const remaining = started ? Math.max(1, timeoutMs - (Date.now() - started)) : 500;
    let timer: ReturnType<typeof setTimeout> | undefined, onAbort: (() => void) | undefined;
    try {
      return await Promise.race([
        operation,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(
            () => reject(Error('Readiness browser probe timed out')),
            Math.min(500, remaining),
          );
          if (options.signal) {
            onAbort = () => reject(options.signal!.reason ?? Error('Readiness interrupted'));
            options.signal.addEventListener('abort', onAbort, { once: true });
          }
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
      if (onAbort) options.signal?.removeEventListener('abort', onAbort);
    }
  }
  const request = (r: Request) => {
    if (['document', 'xhr', 'fetch'].includes(r.resourceType())) {
      pending.set(r, generation);
      if (started) networkAt = Date.now();
    }
  };
  const finished = (r: Request) => {
    const epoch = pending.get(r);
    if (pending.delete(r) && epoch === generation) networkAt = Date.now();
  };
  const response = (r: Response) => {
    if (/^text\/event-stream\b|^application\/connect\+/i.test(r.headers()['content-type'] ?? ''))
      finished(r.request());
  };
  async function install(reset = false) {
    if (disposed || page.isClosed()) return;
    try {
      await probe(
        page.evaluate(
          ({ key, reset }) => {
            const w = window as any;
            let state = w[key];
            if (!state) {
              state = { at: performance.now(), observer: null };
              state.observer = new MutationObserver(() => {
                state.at = performance.now();
              });
              state.observer.observe(document, {
                subtree: true,
                childList: true,
                characterData: true,
                attributes: true,
              });
              w[key] = state;
            }
            if (reset) state.at = performance.now();
          },
          { key, reset },
        ),
      );
    } catch (e) {
      errors.add(String(e));
    }
  }
  const navigated = (frame: any) => {
    if (frame === page.mainFrame()) {
      lastSignals = null;
      void install();
    }
  };
  page.on('request', request);
  page.on('requestfinished', finished);
  page.on('requestfailed', finished);
  page.on('response', response);
  page.on('framenavigated', navigated);
  async function snapshot(): Promise<ReadinessSnapshot> {
    if (disposed) throw Error('Readiness monitor disposed');
    abort();
    let state: DomSignals | null = null;
    try {
      await install();
      state = await probe(
        page.evaluate((key) => {
          const s = (window as any)[key];
          let busyElements = 0,
            finiteAnimations = 0;
          for (const el of document.querySelectorAll('[aria-busy="true"],[role="progressbar"]')) {
            const r = el.getBoundingClientRect(),
              style = getComputedStyle(el);
            if (
              r.width > 0 &&
              r.height > 0 &&
              r.bottom > 0 &&
              r.right > 0 &&
              r.top < innerHeight &&
              r.left < innerWidth &&
              style.visibility !== 'hidden' &&
              style.display !== 'none'
            )
              busyElements++;
          }
          for (const a of document.getAnimations()) {
            const el = (a.effect as KeyframeEffect | null)?.target,
              end = a.effect?.getComputedTiming().endTime;
            if (
              a.playState !== 'running' ||
              typeof end !== 'number' ||
              !Number.isFinite(end) ||
              !(el instanceof Element)
            )
              continue;
            const r = el.getBoundingClientRect(),
              style = getComputedStyle(el);
            if (
              r.width > 0 &&
              r.height > 0 &&
              r.bottom > 0 &&
              r.right > 0 &&
              r.top < innerHeight &&
              r.left < innerWidth &&
              style.visibility !== 'hidden' &&
              style.display !== 'none'
            )
              finiteAnimations++;
          }
          return {
            domQuietMs: s ? performance.now() - s.at : 0,
            readyState: document.readyState,
            busyElements,
            finiteAnimations,
          };
        }, key),
      );
      lastSignals = { state, at: Date.now() };
    } catch (e) {
      errors.add(String(e));
    }
    const now = Date.now(),
      elapsedMs = started ? now - started : 0,
      remainingMs = started ? Math.max(0, timeoutMs - elapsedMs) : timeoutMs;
    const pendingRequests = [...pending.values()].filter((g) => g === generation).length,
      priorPendingRequests = pending.size - pendingRequests,
      networkQuietMs = Math.max(0, now - networkAt);
    const quiet =
      !!started &&
      !!state &&
      elapsedMs >= minWaitMs &&
      pendingRequests === 0 &&
      networkQuietMs >= quietMs &&
      state.domQuietMs >= quietMs &&
      state.readyState !== 'loading' &&
      state.busyElements === 0 &&
      state.finiteAnimations === 0;
    // Preserve the last measured diagnostics at the deadline, but stale signals
    // cannot establish quiet. Their timestamp makes the provenance explicit.
    const diagnostic = state ?? lastSignals?.state;
    return {
      quiet,
      elapsedMs,
      remainingMs,
      pendingRequests,
      priorPendingRequests,
      networkQuietMs,
      domQuietMs: diagnostic ? Math.round(diagnostic.domQuietMs) : null,
      readyState: diagnostic?.readyState ?? null,
      busyElements: diagnostic?.busyElements ?? null,
      finiteAnimations: diagnostic?.finiteAnimations ?? null,
      signalsFresh: !!state,
      signalsObservedAtMs: lastSignals?.at ?? null,
      timedOut: !!started && !quiet && remainingMs === 0,
      bounded: true,
      errors: [...errors],
    };
  }
  return {
    async before() {
      if (disposed) throw Error('Readiness monitor disposed');
      abort();
      generation++;
      started = Date.now();
      networkAt = started;
      lastSignals = null;
      errors.clear();
      await install(true);
      abort();
    },
    snapshot,
    async settle(): Promise<ReadinessReceipt> {
      if (!started) throw Error('Call readiness.before before dispatch');
      const began = Date.now();
      let state = await snapshot();
      while (!state.quiet && state.remainingMs > 0 && !page.isClosed()) {
        await new Promise<void>((resolve) =>
          setTimeout(resolve, Math.min(pollMs, state.remainingMs)),
        );
        state = await snapshot();
      }
      const waitedMs = Date.now() - began;
      return { ...state, waitedMs, additionalWaitMs: waitedMs };
    },
    async dispose() {
      if (disposed) return;
      disposed = true;
      page.off('request', request);
      page.off('requestfinished', finished);
      page.off('requestfailed', finished);
      page.off('response', response);
      page.off('framenavigated', navigated);
      pending.clear();
      if (!page.isClosed()) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            page
              .evaluate((key) => {
                const w = window as any;
                w[key]?.observer.disconnect();
                delete w[key];
              }, key)
              .catch(() => {}),
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, 500);
            }),
          ]);
        } finally {
          if (timer) clearTimeout(timer);
        }
      }
    },
  };
}
