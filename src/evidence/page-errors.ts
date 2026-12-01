/** page errors (owner, 2026-10-20): uncaught JavaScript errors and unhandled promise rejections of the site under test,
 * kept with their stack and the step before them. Errors from the site's own code are told to the controller on its next
 * turn and to the verifier; scripts of analytics, ads, chat and other widgets are only counted. Verdict rule
 * (pageErrorVerdict): an error of the site's own code right after an action that then had no visible or the wrong
 * effect broke a step the test needed → FAIL instead of inconclusive; with request.jsErrors 'fail' any own-code error
 * fails the run. Everything else is reported, never a failure. Pure, apart from what the engine feeds it. */
import { TRACKER_DOMAINS } from '../data/trackers.js';

export type PageError = {
  summary: string;
  name: string;
  message: string;
  stack: string[];
  source: string | null;
  firstParty: boolean;
  step: string | null;
  decision: number;
  at: number;
  count: number;
  pageUrl: string;
};
/** The report's error record (shared with the mobile engine's appErrors): kind crash = the error that failed the run. */
export type ReportPageError = {
  kind: 'crash' | 'exception';
  summary: string;
  step: string | null;
  detail: string[];
  count?: number;
};

/** Hosts whose scripts are not the site's own code: the tracker list plus tag managers, chat, consent, video, maps,
 * social embeds and monitoring agents (not blocked, they may render UI, but their errors are not the site's). */
const WIDGET_DOMAINS = [
  'googletagmanager.com',
  'gstatic.com',
  'recaptcha.net',
  'google.com',
  'youtube.com',
  'ytimg.com',
  'vimeo.com',
  'vimeocdn.com',
  'maps.googleapis.com',
  'intercom.io',
  'intercomcdn.com',
  'zdassets.com',
  'zendesk.com',
  'zopim.com',
  'crisp.chat',
  'tawk.to',
  'drift.com',
  'driftt.com',
  'hs-scripts.com',
  'hs-analytics.net',
  'hsforms.net',
  'hubspot.com',
  'livechatinc.com',
  'freshchat.com',
  'tidio.co',
  'cookiebot.com',
  'onetrust.com',
  'cookielaw.org',
  'usercentrics.eu',
  'consentmanager.net',
  'trustarc.com',
  'iubenda.com',
  'termly.io',
  'trustpilot.com',
  'yotpo.com',
  'okendo.io',
  'judge.me',
  'facebook.net',
  'facebook.com',
  'twitter.com',
  'x.com',
  'twimg.com',
  'linkedin.com',
  'licdn.com',
  'pinterest.com',
  'pinimg.com',
  'tiktok.com',
  'instagram.com',
  'sentry-cdn.com',
  'sentry.io',
  'newrelic.com',
  'nr-data.net',
  'datadoghq-browser-agent.com',
  'bugsnag.com',
  'rollbar.com',
  'optimizely.com',
  'vwo.com',
  'visualwebsiteoptimizer.com',
  'abtasty.com',
  'klaviyo.com',
  'mailchimp.com',
  'addthis.com',
  'sharethis.com',
  'disqus.com',
];
const HOSTS = [...TRACKER_DOMAINS.map((d) => d.split('/')[0]!), ...WIDGET_DOMAINS];
const hostOf = (u: string) => {
  try {
    return new URL(u).hostname.toLowerCase();
  } catch {
    return '';
  }
};
export const thirdPartyScript = (url: string) => {
  const h = hostOf(url);
  return !!h && HOSTS.some((d) => h === d || h.endsWith('.' + d));
};
/** Chrome extensions and the browser's own scripts are never the site's. */
const notTheSite = (url: string) =>
  /^(chrome-extension|chrome|devtools|extensions)::?\/\//.test(url) || thirdPartyScript(url);

/** V8 stack lines ("    at fn (https://site/app.js:10:5)") → frames, and the script the error came from. */
export function parseStack(stack: string | undefined | null): {
  frames: string[];
  source: string | null;
} {
  const frames = String(stack ?? '')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.startsWith('at '))
    .slice(0, 20);
  for (const f of frames) {
    const m =
      /\(?((?:https?|chrome-extension|webpack|blob:https?):\/\/[^\s)]+?)(?::\d+){1,2}\)?$/.exec(f);
    if (m) return { frames, source: m[1]!.replace(/^blob:/, '') };
  }
  return { frames, source: null };
}
/** Whether an error is the site's own: its top script is on the site's domain, or not a known third party. A script error
 * the browser hides ("Script error.", cross-origin without CORS) is a third party's. */
export function ownError(
  message: string,
  source: string | null,
  pageUrl: string,
  sameSite: (a: string, b: string) => boolean,
) {
  if (/^Script error\.?$/i.test(message.trim())) return false;
  if (!source) return true; // inline script or eval: the page's own markup
  return sameSite(source, pageUrl) || !notTheSite(source);
}

/** Keep one record per distinct error (same text from the same script counts up), at most 50. */
export function addPageError(
  list: PageError[],
  e: { name?: string; message?: string; stack?: string },
  ctx: {
    pageUrl: string;
    step: string | null;
    decision: number;
    at: number;
    sameSite: (a: string, b: string) => boolean;
    redact: (s: string) => string;
  },
) {
  const message = ctx.redact(String(e?.message ?? e)).slice(0, 500),
    name = String(e?.name || 'Error').slice(0, 60);
  const { frames, source } = parseStack(e?.stack);
  const firstParty = ownError(message, source, ctx.pageUrl, ctx.sameSite);
  const hit = list.find((x) => x.message === message && x.source === source);
  if (hit) {
    hit.count++;
    return hit;
  }
  if (list.length >= 50) return null;
  const rec: PageError = {
    summary: `${name}: ${message}`.slice(0, 600),
    name,
    message,
    stack: frames.map((f) => ctx.redact(f).slice(0, 240)),
    source: source ? ctx.redact(source).slice(0, 300) : null,
    firstParty,
    step: ctx.step,
    decision: ctx.decision,
    at: ctx.at,
    count: 1,
    pageUrl: ctx.redact(ctx.pageUrl).slice(0, 300),
  };
  list.push(rec);
  return rec;
}

type TraceStep = {
  id: string;
  op?: string;
  status?: string;
  effect?: { assessment?: string } | null;
};
/** The own-code error that broke a step: right after an action that failed, or whose effect the controller judged
 * not-observed or unexpected on the next screen. */
export function breakingError(errors: PageError[], trace: TraceStep[]): PageError | null {
  for (const e of errors) {
    if (!e.firstParty || !e.step) continue;
    const t = trace.find((x) => x.id === e.step);
    if (
      t &&
      t.op === 'act' &&
      (t.status === 'failed' ||
        t.effect?.assessment === 'not-observed' ||
        t.effect?.assessment === 'unexpected')
    )
      return e;
  }
  return null;
}
const INCONCLUSIVE = new Set(['evidence_failure', 'stalled', 'limit_reached']);
/** The verdict change page errors make, if any: strict mode fails on any own-code error; otherwise only an
 * inconclusive run whose step broke on an own-code error becomes a FAIL — also when the controller stopped with
 * blocker site-error while the server itself returned no errors (the page's code was the site error). A FAIL already
 * found, a block by the server or a bot wall, and an engine failure stay as they are. */
export function pageErrorVerdict(
  errors: PageError[],
  trace: TraceStep[],
  run: { passed: boolean; category: string; error?: string | null; serverErrors: number },
  mode: 'report' | 'fail',
  label: (id: string) => string,
): { fail: PageError; error: string } | null {
  const own = errors.filter((e) => e.firstParty);
  if (!own.length || run.category === 'assertion_failure' || run.category === 'engine_failure')
    return null;
  const blockedByPage =
    run.category === 'blocked_by_site' &&
    run.serverErrors === 0 &&
    /^\[site-error\]/.test(run.error ?? '');
  if (run.category === 'blocked_by_site' && !blockedByPage) return null;
  const brk = breakingError(errors, trace);
  const fail =
    mode === 'fail'
      ? (brk ?? own[0]!)
      : !run.passed && (INCONCLUSIVE.has(run.category) || blockedByPage)
        ? brk
        : null;
  if (!fail) return null;
  return {
    fail,
    error:
      `[page-error] The page threw an error${fail.step ? ` after step ${fail.step} (${label(fail.step)})` : ''}: ${fail.summary}`.slice(
        0,
        700,
      ),
  };
}
/** The report's records: own-code errors only (third parties are counted in the result), the failing one as kind crash. */
export function reportPageErrors(
  errors: PageError[],
  failing: PageError | null,
): ReportPageError[] {
  return errors
    .filter((e) => e.firstParty)
    .slice(0, 20)
    .map((e) => ({
      kind: e === failing ? 'crash' : 'exception',
      summary: e.summary,
      step: e.step,
      detail: e.stack.slice(0, 20),
      ...(e.count > 1 ? { count: e.count } : {}),
    }));
}
/** What the controller is told on its next turn (recent own-code errors). */
export function pageErrorsForController(errors: PageError[], sinceDecision: number) {
  const recent = errors.filter((e) => e.firstParty && e.decision >= sinceDecision).slice(-3);
  return recent.length
    ? {
        recent: recent.map((e) => ({
          error: e.summary.slice(0, 300),
          afterStep: e.step,
          ...(e.count > 1 ? { times: e.count } : {}),
        })),
        instruction:
          "The page's own JavaScript threw an error after your last action. If that action had no visible effect, the error most likely broke it: try it once more at most, then go on with the other checklist items, or stop with blocker site-error when the journey cannot continue. Never work around it in ways a user could not.",
      }
    : null;
}
