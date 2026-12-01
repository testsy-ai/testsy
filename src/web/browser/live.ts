/** Live view of a running test: Chromium's own screencast of the active tab (CDP Page.startScreencast) posted as JPEG
 * frames to the control plane's live endpoint, with a one-line state (step, URL, calls, checks). The viewer polls the
 * latest frame; nothing is stored, nothing is evidence, and a failure here never touches the run (frames are dropped,
 * the test goes on). Off unless QA_LIVE_URL is set (container runs: the job object sets it; the job token signs it). */
import type { BrowserContext, CDPSession, Page } from 'playwright';
import { type LiveStats } from '../../data/live-stats.js';
export { type LiveStats } from '../../data/live-stats.js';

export type LiveState = {
  phase: string;
  step: number;
  label: string | null;
  url: string;
  calls: number;
  actions: number;
  costUsd: number | null;
  checks: { verified: number; total: number };
  captures: number;
  elapsedMs: number;
  /** Every open tab (multi-site flows): the viewer draws a tab strip since a headless browser has no window chrome. */
  tabs?: { url: string; title: string; active: boolean }[];
};
/** One finished browser action, shown on the run page while the test runs (with the screen right after it). */
export type LiveStep = {
  id: string;
  n: number;
  label: string;
  kind: string;
  status: string;
  url: string;
  navigated: boolean | null;
  tab: number;
  at: string;
  detail?: string | null;
};
/** A check's state so far (verified as soon as the verifier confirms it; the final verdict is still the report's). */
export type LiveCheck = {
  id: string;
  text: string;
  status: 'verified' | 'open';
  reason?: string | null;
};

export function liveConfig(
  env: NodeJS.ProcessEnv = process.env,
): { url: string; token: string } | null {
  const url = (env.QA_LIVE_URL ?? '').trim(),
    token = (env.QA_LIVE_TOKEN ?? env.OPENAI_API_KEY ?? '').trim();
  return /^https?:\/\//.test(url) && token ? { url, token } : null;
}
/** JSON safe for an HTTP header: header values must be Latin-1, so every non-ASCII character is written as a \\u
 * escape (still valid JSON; JSON.parse restores it). A page title like "Profile — Lab" used to make every send throw. */
export const headerJson = (v: unknown) =>
  JSON.stringify(v).replace(
    /[\u007f-\uffff]/g,
    (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'),
  );
/** Send when a new frame or a new state is waiting and the last send is old enough (pure, for tests). */
export function liveDue(o: {
  lastSentAt: number;
  now: number;
  minIntervalMs: number;
  inFlight: boolean;
  changed: boolean;
}) {
  return o.changed && !o.inFlight && o.now - o.lastSentAt >= o.minIntervalMs;
}
/** Nobody watching (the control plane says no viewer polled lately): the state line every few seconds, so the first
 * viewer sees where the run is and the engine learns it is watched, and a poster frame now and then; full rate resumes
 * on the next answer that says watching. */
export const IDLE_STATE_MS = 3000,
  IDLE_FRAME_MS = 15000;
export function livePlan(o: {
  watching: boolean;
  now: number;
  lastSentAt: number;
  lastFrameAt: number;
  minIntervalMs: number;
  inFlight: boolean;
  frameChanged: boolean;
  stateChanged: boolean;
}): 'none' | 'state' | 'frame' {
  if (o.inFlight) return 'none';
  if (o.watching)
    return liveDue({
      lastSentAt: o.lastSentAt,
      now: o.now,
      minIntervalMs: o.minIntervalMs,
      inFlight: false,
      changed: o.frameChanged || o.stateChanged,
    })
      ? o.frameChanged
        ? 'frame'
        : 'state'
      : 'none';
  if (
    o.frameChanged &&
    o.now - o.lastFrameAt >= IDLE_FRAME_MS &&
    o.now - o.lastSentAt >= IDLE_STATE_MS
  )
    return 'frame';
  return (o.stateChanged || o.frameChanged) && o.now - o.lastSentAt >= IDLE_STATE_MS
    ? 'state'
    : 'none';
}

export class LiveView {
  readonly stats: LiveStats = {
    frames: 0,
    sent: 0,
    dropped: 0,
    failed: 0,
    bytes: 0,
    lastError: null,
    stopped: false,
    idleSends: 0,
    steps: 0,
    stepsFailed: 0,
  };
  private pendingStep: {
    meta: LiveStep;
    jpeg: Buffer | null;
    page: Page | null;
    due: number;
  } | null = null;
  private stepQueue: {
    meta?: LiveStep;
    checks?: LiveCheck[];
    jpeg: Buffer | null;
    tries: number;
  }[] = [];
  private stepInFlight = false;
  private sentChecksKey = '';
  /** Whether someone has the live view open (from the control plane's answers; assumed until told otherwise). */
  private watching = true;
  private lastFrameAt = 0;
  private sessions = new Map<Page, CDPSession>();
  private active: Page | null = null;
  private latest: { jpeg: Buffer; page: Page } | null = null;
  private sentFrameKey = '';
  private sentStateKey = '';
  private lastSentAt = 0;
  private inFlight = false;
  private timer: NodeJS.Timeout | null = null;
  private consecutiveFailures = 0;
  private gone = 0;
  private readonly minIntervalMs: number;
  private readonly quality: number;
  private readonly maxWidth: number;
  private readonly maxHeight: number;
  constructor(
    private readonly o: {
      url: string;
      token: string;
      state: () => LiveState;
      checks?: () => LiveCheck[];
      onStepFrame?: (meta: LiveStep, jpeg: Buffer) => void;
      fps?: number;
      quality?: number;
      maxWidth?: number;
      maxHeight?: number;
      fetchImpl?: typeof fetch;
    },
  ) {
    // 4 fps (owner, 2026-10-11): pointer glides read as movement; above that needs push delivery (WebSocket) to pay off.
    this.minIntervalMs = Math.round(
      1000 / Math.min(8, Math.max(0.5, o.fps ?? Number(process.env.QA_LIVE_FPS ?? 4))),
    );
    this.quality = o.quality ?? 45;
    this.maxWidth = o.maxWidth ?? 960;
    this.maxHeight = o.maxHeight ?? 720;
    this.timer = setInterval(
      () => void this.tick(),
      Math.max(100, Math.round(this.minIntervalMs / 2)),
    );
  }
  /** Start the screencast on a page (every tab; frames from tabs other than the active one are dropped). */
  attach(context: BrowserContext, page: Page) {
    if (this.stats.stopped || this.sessions.has(page)) return;
    this.active ??= page;
    context
      .newCDPSession(page)
      .then(async (s) => {
        this.sessions.set(page, s);
        s.on('Page.screencastFrame', (f: { data: string; sessionId: number }) => {
          s.send('Page.screencastFrameAck', { sessionId: f.sessionId }).catch(() => {});
          this.stats.frames++;
          if (this.active && page !== this.active) {
            this.stats.dropped++;
            return;
          }
          this.latest = { jpeg: Buffer.from(f.data, 'base64'), page };
          // A step just finished on this tab: the first frames after it show its result.
          if (this.pendingStep && this.pendingStep.page === page)
            this.pendingStep.jpeg = this.latest.jpeg;
        });
        await s.send('Page.startScreencast', {
          format: 'jpeg',
          quality: this.quality,
          maxWidth: this.maxWidth,
          maxHeight: this.maxHeight,
          everyNthFrame: 1,
        });
        page.once('close', () => {
          this.sessions.delete(page);
          if (this.active === page) this.active = null;
        });
      })
      .catch((e) => {
        this.stats.lastError = `screencast: ${String(e).slice(0, 160)}`;
      });
  }
  /** The tab the test is working in (its frames are the ones shown). Chrome sends screencast frames only when the page
   * changes, so a switch to a still tab would keep showing the old tab: restarting its screencast yields a frame at once. */
  activate(page: Page) {
    if (this.active === page) return;
    this.active = page;
    this.latest = null;
    const s = this.sessions.get(page);
    if (s)
      s.send('Page.stopScreencast')
        .catch(() => {})
        .then(() =>
          s.send('Page.startScreencast', {
            format: 'jpeg',
            quality: this.quality,
            maxWidth: this.maxWidth,
            maxHeight: this.maxHeight,
            everyNthFrame: 1,
          }),
        )
        .catch(() => {});
  }

  /** A browser action finished: queue it with the next frame of its tab (≈0.3 s later, so the page has painted). */
  step(meta: LiveStep) {
    if (this.stats.stopped) return;
    this.flushPendingStep();
    this.pendingStep = {
      meta,
      jpeg: this.latest && this.latest.page === this.active ? this.latest.jpeg : null,
      page: this.active,
      due: Date.now() + 300,
    };
  }
  private flushPendingStep() {
    const p = this.pendingStep;
    if (!p) return;
    this.pendingStep = null;
    this.stepQueue.push({ meta: p.meta, jpeg: p.jpeg, tries: 0 });
    // The same frame is kept with the run (the report's "after" picture for actions without an observation after them).
    if (p.jpeg)
      try {
        this.o.onStepFrame?.(p.meta, p.jpeg);
      } catch {}
    if (this.stepQueue.length > 200) this.stepQueue.splice(0, this.stepQueue.length - 200);
  }
  /** Steps and check changes go out in order, one at a time, whether or not someone watches (a viewer who opens the page
   * mid-run sees what was done so far). A failed post is retried twice, then dropped: the report has every step anyway. */
  private async pumpSteps(force = false) {
    if (this.pendingStep && (force || Date.now() >= this.pendingStep.due)) this.flushPendingStep();
    if (this.o.checks) {
      let items: LiveCheck[] = [];
      try {
        items = this.o.checks();
      } catch {}
      const key = headerJson(items);
      if (items.length && key !== this.sentChecksKey) {
        this.sentChecksKey = key;
        this.stepQueue = this.stepQueue.filter((q) => !q.checks);
        this.stepQueue.push({ checks: items, jpeg: null, tries: 0 });
      }
    }
    if (this.stepInFlight || !this.stepQueue.length) return;
    const item = this.stepQueue[0];
    this.stepInFlight = true;
    try {
      const res = await (this.o.fetchImpl ?? fetch)(this.o.url.replace(/\/live$/, '/live/step'), {
        method: 'POST',
        signal: AbortSignal.timeout(5000),
        headers: {
          Authorization: `Bearer ${this.o.token}`,
          'Content-Type': item.jpeg ? 'image/jpeg' : 'application/octet-stream',
          'Content-Length': String(item.jpeg?.length ?? 0),
          ...(item.meta ? { 'X-QA-Live-Step': headerJson(item.meta) } : {}),
          ...(item.checks ? { 'X-QA-Live-Checks': headerJson(item.checks) } : {}),
        },
        body: item.jpeg
          ? new Uint8Array(
              item.jpeg.buffer.slice(
                item.jpeg.byteOffset,
                item.jpeg.byteOffset + item.jpeg.byteLength,
              ) as ArrayBuffer,
            )
          : new Uint8Array(0),
      });
      if (!res.ok) throw Error(`HTTP ${res.status}`);
      await res.arrayBuffer().catch(() => null);
      this.stepQueue.shift();
      if (item.meta) this.stats.steps++;
    } catch (e) {
      this.stats.lastError = `step: ${String(e).slice(0, 150)}`;
      if (++item.tries >= 3) {
        this.stepQueue.shift();
        this.stats.stepsFailed++;
      }
    } finally {
      this.stepInFlight = false;
    }
  }

  private async tick() {
    if (this.stats.stopped) return;
    void this.pumpSteps();
    let state: LiveState;
    try {
      state = this.o.state();
    } catch {
      return;
    }
    const stateKey = headerJson(state),
      frameKey = this.latest
        ? `${this.latest.jpeg.length}:${this.latest.jpeg.subarray(0, 64).toString('hex')}`
        : '';
    const frameChanged = !!frameKey && frameKey !== this.sentFrameKey,
      stateChanged = stateKey !== this.sentStateKey,
      t = Date.now();
    const plan = livePlan({
      watching: this.watching,
      now: t,
      lastSentAt: this.lastSentAt,
      lastFrameAt: this.lastFrameAt,
      minIntervalMs: this.minIntervalMs,
      inFlight: this.inFlight,
      frameChanged,
      stateChanged,
    });
    if (plan === 'none') return;
    // After failures, back off (0.5 s doubling to 10 s) instead of hammering a struggling endpoint.
    if (
      this.consecutiveFailures &&
      t - this.lastSentAt < Math.min(10000, 500 * 2 ** (this.consecutiveFailures - 1))
    )
      return;
    const jpeg = plan === 'frame' ? this.latest!.jpeg : null;
    if (!this.watching) this.stats.idleSends++;
    this.inFlight = true;
    this.lastSentAt = t;
    try {
      const res = await (this.o.fetchImpl ?? fetch)(this.o.url, {
        method: 'POST',
        signal: AbortSignal.timeout(5000),
        headers: {
          Authorization: `Bearer ${this.o.token}`,
          'Content-Type': jpeg ? 'image/jpeg' : 'application/octet-stream',
          'X-QA-Live-State': stateKey,
          'Content-Length': String(jpeg?.length ?? 0),
        },
        body: jpeg
          ? new Uint8Array(
              jpeg.buffer.slice(jpeg.byteOffset, jpeg.byteOffset + jpeg.byteLength) as ArrayBuffer,
            )
          : new Uint8Array(0),
      });
      if (!res.ok) {
        if ([401, 403, 404, 410].includes(res.status)) this.gone++;
        throw Error(`HTTP ${res.status}`);
      }
      this.gone = 0;
      this.stats.sent++;
      this.stats.bytes += jpeg?.length ?? 0;
      this.consecutiveFailures = 0;
      if (jpeg) {
        this.sentFrameKey = frameKey;
        this.lastFrameAt = t;
      }
      this.sentStateKey = stateKey;
      // Older control planes answer without `watching`: keep full rate.
      const ans = (await res.json().catch(() => null)) as { watching?: unknown } | null;
      this.watching = typeof ans?.watching === 'boolean' ? ans.watching : true;
    } catch (e) {
      this.stats.failed++;
      this.stats.lastError = String(e).slice(0, 160);
      // The job is over or the token refused (3 in a row), or nothing has worked for minutes: stop. A blip only backs off.
      if (this.gone >= 3 || ++this.consecutiveFailures >= 40) await this.stop();
    } finally {
      this.inFlight = false;
    }
  }
  /** Before the run's files are written: hand over the last step's frame now rather than in ≈0.3 s. */
  settleSteps() {
    this.flushPendingStep();
  }
  async stop() {
    if (this.stats.stopped) return;
    // The last steps and the final check states still go out (at most ≈3 s) before the stream closes.
    const until = Date.now() + 3000;
    await this.pumpSteps(true);
    while (
      (this.stepQueue.length || this.stepInFlight) &&
      Date.now() < until &&
      this.consecutiveFailures < 3
    ) {
      await new Promise((r) => setTimeout(r, 100));
      if (!this.stepInFlight) await this.pumpSteps(true);
    }
    this.stats.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    for (const [, s] of this.sessions) {
      await s.send('Page.stopScreencast').catch(() => {});
      await s.detach().catch(() => {});
    }
    this.sessions.clear();
    this.latest = null;
  }
}
