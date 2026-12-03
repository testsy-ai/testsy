/** The browser session: launching it, permissions, tabs that close, and the site's console and network log. */
import { registerSecret } from '../common/redact.js';
import { type Page, chromium } from 'playwright';
import {
  type RunBasics,
  type RunEnvironment,
  type SiteLog,
  type Services,
  type Evidence,
} from '../engine/context.js';
import { type BrowserSession } from './browser-state.js';
import { openAIRedact } from '../common/redact.js';
import { resolveBrowserProfile } from './browser/profile.js';
import { mkdtemp } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { resolveDevice } from '../data/device.js';
import { loadCredentials } from '../services/credentials.js';
import { serviceSource, loadServiceCatalog, ServiceClient } from '../services/client.js';
import { egressConfig, decideEgress, launchExtras } from '../services/egress.js';
import { timeoutFactor } from './browser/screenshot.js';

/** Bot protection on the current page (2026-10-19 benchmark: officeworks served an AWS WAF captcha on a warm run and the
 * run ended inconclusive — billed — instead of blocked by the site). Conservative: a challenge endpoint the page loaded
 * (AWS WAF captcha, DataDome, PerimeterX, Cloudflare challenge, a visible hCaptcha/reCAPTCHA challenge frame) or the
 * challenge wording on screen. Used only where the run already cannot continue; returns a short description or null. */
export async function botChallengeOn(page: Page): Promise<string | null> {
  const r = await page
    .evaluate(() => {
      const urls = [
        ...performance.getEntriesByType('resource').map((e) => e.name),
        ...[...document.scripts].map((x) => x.src),
        ...[...document.querySelectorAll('iframe')]
          .filter((f) => {
            const b = f.getBoundingClientRect();
            return b.width > 40 && b.height > 40;
          })
          .map((f) => f.src),
      ].filter(Boolean);
      const text = (document.body?.innerText ?? '').slice(0, 4000);
      return { urls: urls.slice(0, 400), text, title: document.title };
    })
    .catch(() => null);
  if (!r) return null;
  const providers: [RegExp, string][] = [
    [/captcha\.awswaf\.com/i, 'AWS WAF captcha'],
    [/captcha-delivery\.com|datadome/i, 'DataDome'],
    [/px-captcha|perimeterx|\/px\/client/i, 'PerimeterX'],
    [
      /challenges\.cloudflare\.com\/cdn-cgi\/challenge|\/cdn-cgi\/challenge-platform\/h\/[bg]\/orchestrate/i,
      'Cloudflare challenge',
    ],
    [/hcaptcha\.com\/captcha|newassets\.hcaptcha\.com.*challenge/i, 'hCaptcha challenge'],
    [/recaptcha\/(api2|enterprise)\/bframe/i, 'reCAPTCHA challenge'],
  ];
  for (const [re, name] of providers)
    if (r.urls.some((u) => re.test(u))) return name + ' on the page';
  const words =
    /(verify (that )?you are (a )?human|are you a robot|confirm you('|’)?re not a robot|checking (if the site connection is secure|your browser)|press (&|and) hold|unusual traffic from your|access (to this page )?(has been )?denied|request (was )?blocked|pardon our interruption)/i;
  const m = words.exec(r.text) || words.exec(r.title);
  return m ? 'the page says "' + m[0] + '"' : null;
}

/** Same site: equal registrable domain (approximate: last two labels, three under a two-letter ccTLD's com/net/org/gov/edu/co). */
export function sameSite(a: string, b: string) {
  const reg = (u: string) => {
    try {
      const h = new URL(u).hostname.toLowerCase().split('.');
      const n =
        h.length >= 3 &&
        h.at(-1)!.length === 2 &&
        /^(com|net|org|gov|edu|co|ac|ne|or|go)$/.test(h.at(-2)!)
          ? 3
          : 2;
      return h.slice(-n).join('.');
    } catch {
      return '';
    }
  };
  const x = reg(a);
  return !!x && x === reg(b);
}

export const openAllowed = (run: RunBasics & RunEnvironment, u: string) => {
  try {
    new URL(u);
  } catch {
    return false;
  }
  return (
    run.requestUrls.includes(u) ||
    run.visited.has(u) ||
    run.requestUrls.some((r) => sameSite(u, r)) ||
    [...run.visited].some((v) => sameSite(u, v))
  );
};

export const logConsole = (
  run: RunBasics & SiteLog,
  level: string,
  text: string,
  url: string | null,
) => {
  if (run.siteLog.console.length < 300)
    run.siteLog.console.push({
      at: Date.now() - run.started,
      level,
      text: openAIRedact(text).slice(0, 1000),
      url: url ? url.slice(0, 400) : null,
    });
};

export const logNetwork = (
  run: RunBasics & SiteLog,
  method: string,
  url: string,
  status: number | null,
  error: string | null,
) => {
  if (run.siteLog.network.length < 300)
    run.siteLog.network.push({
      at: Date.now() - run.started,
      method,
      url: openAIRedact(url).slice(0, 400),
      status,
      error,
    });
};

// The browser starts while the test is planned: planning a text test is 5–20 s of model calls, a launch 3–8 s
// (plus the credential fetch and the egress decision), and neither needs the other. A failed launch surfaces where
// the run first needs the browser; a failed plan still closes the browser in the finally below.
export const bootBrowser = async (run: RunBasics & RunEnvironment & Services & BrowserSession) => {
  const profile = await resolveBrowserProfile(run.request.browser);
  run.effectiveProfile = profile;
  await run.save('browser-profile.json', profile);
  run.guard();
  const attach = run.options.attach;
  if (!attach) run.profileDir = await mkdtemp(join(tmpdir(), 'v12-browser-'));
  run.device = resolveDevice(run.request.device, profile.userAgent);
  const viewport = attach?.page.viewportSize() ?? run.device.viewport;
  // Container runs: extra Chromium flags (e.g. --disable-dev-shm-usage) and slower-CPU timeouts come from the environment.
  const browserArgs = (process.env.QA_BROWSER_ARGS ?? '')
    .split(/\s+/)
    .filter((a) => /^--[a-z0-9-]+(=[^\s]*)?$/.test(a));
  // Egress (container runs, QA_PROXY_URL set): one probe of the start URL decides direct vs static ISP proxy before the
  // browser exists; the browser is never relaunched mid-run. Without a proxy configured the launch is unchanged.
  // Accounts the caller hands over in memory (an agent.act step's credential) join those loaded by name.
  const given = run.options.secrets ?? [];
  run.secrets = await loadCredentials(
    run.request.credentials.filter((c) => !given.some((g) => g.name === c.name)),
  );
  for (const g of given) {
    registerSecret(g.password);
    run.secrets.set(g.name, g);
  }
  // the run's services. Catalog from the platform (QA_SERVICES_URL) or the request; failures to load are run errors.
  {
    const src = serviceSource();
    const loaded = await loadServiceCatalog(
      run.runId,
      run.request.services,
      src,
      run.options.fetch ?? fetch,
    );
    run.services = new ServiceClient(
      run.runId,
      loaded.catalog,
      run.out,
      src,
      run.controller.signal,
      run.options.fetch ?? fetch,
    );
    run.serviceOrigin = loaded.origin;
    await run.save('services.json', {
      origin: loaded.origin,
      catalog: loaded.catalog,
      endpoint: src ? src.base : null,
    });
  }
  if (attach) {
    // The caller's browser (an agent.act step): no launch, no proxy decision; the test set its context up.
    run.egress = {
      mode: 'direct',
      reason: "the test's own browser",
      exit: null,
      locale: null,
      timezoneId: null,
    } as any;
    await run.save('egress.json', run.egress);
    run.context = attach.context;
    run.mark('browserReady');
    return { profile, viewport };
  }
  const egressCfg = egressConfig();
  for (const u of run.requestUrls.slice(0, 4)) {
    run.egress = await decideEgress(u, egressCfg, { userAgent: run.device.userAgent });
    if (run.egress.mode === 'proxy') break;
  }
  await run.save('egress.json', run.egress);
  run.mark('egressDecided');
  const { args: egressArgs, ...egressLaunch } = launchExtras(run.egress!, egressCfg);
  const allArgs = [...browserArgs, ...egressArgs, '--use-fake-device-for-media-stream']; // a fake camera/microphone answers getUserMedia once the test allows it
  run.launchOptions = {
    headless: run.options.headless ?? true,
    ...(allArgs.length ? { args: allArgs } : {}),
    ...egressLaunch,
    viewport,
    userAgent: run.device.userAgent,
    isMobile: run.device.mobile,
    hasTouch: run.device.touch,
    deviceScaleFactor: profile.deviceScaleFactor,
    acceptDownloads: true,
    ...(run.request.recordVideo
      ? { recordVideo: { dir: run.out + '/video', size: viewport } }
      : {}),
  };
  run.context = await chromium.launchPersistentContext(run.profileDir!, run.launchOptions);
  run.mark('browserReady');
  run.context.setDefaultTimeout(Math.round(8000 * timeoutFactor()));
  run.context.setDefaultNavigationTimeout(Math.round(15000 * timeoutFactor()));
  return { profile, viewport };
};

// the active tab closed itself (window.close): continue on the page that opened it, else the latest open tab.
export const followClosedTab = (run: Evidence & BrowserSession) => {
  if (!run.page || !run.page.isClosed()) return false;
  const closed = run.page,
    o = run.openers.get(closed);
  const open = [...run.pages].reverse().filter((x) => !x.isClosed()),
    next = o && !o.isClosed() ? o : (open.find((x) => x.context() === closed.context()) ?? open[0]);
  if (!next) return false;
  run.page = next;
  run.events.push({
    at: new Date().toISOString(),
    kind: 'tab-closed',
    url: closed.url().slice(0, 300),
    activeTab: run.pages.indexOf(next),
  });
  run.clock?.activate(next);
  run.live?.activate(next);
  next.bringToFront().catch(() => {});
  return true;
};

// answer the site's permission requests as the act says. Granted per origin (clipboard = read + write) and kept;
// blocking one clears the context's grants and re-grants the rest (a request nobody allowed is denied by the browser).
// Allowing location also gives the browser a position: the egress exit's, else a fixed reference point.
export const answerPermissions = async (
  run: BrowserSession,
  list: { name: string; allow: boolean }[],
) => {
  const ctx = run.page!.context();
  let origin = '';
  try {
    origin = new URL(run.page!.url()).origin;
  } catch {}
  if (!/^https?:/.test(origin))
    throw Error(
      'Permissions can be answered only on a web page (http or https), not on ' +
        run.page!.url().slice(0, 80),
    );
  const names: Record<string, string[]> = {
    geolocation: ['geolocation'],
    notifications: ['notifications'],
    camera: ['camera'],
    microphone: ['microphone'],
    clipboard: ['clipboard-read', 'clipboard-write'],
  };
  const byOrigin = run.granted.get(ctx) ?? new Map<string, Set<string>>();
  run.granted.set(ctx, byOrigin);
  const set = byOrigin.get(origin) ?? new Set<string>();
  byOrigin.set(origin, set);
  let revoked = false;
  for (const p of list)
    for (const n of names[p.name] ?? []) {
      if (p.allow) set.add(n);
      else if (set.delete(n)) revoked = true;
    }
  if (revoked) await ctx.clearPermissions();
  for (const [o, g] of byOrigin)
    if (g.size && (revoked || o === origin)) await ctx.grantPermissions([...g], { origin: o });
  if (set.has('geolocation'))
    await ctx.setGeolocation(
      run.launchOptions?.geolocation ?? { latitude: 51.4779, longitude: -0.0015, accuracy: 20 },
    );
  return list.map((p) => p.name + (p.allow ? ' allowed' : ' blocked')).join(', ');
};

export const navEnd = (run: BrowserSession, q: any, failed?: string) => {
  const t = run.navReq.get(q);
  if (t === undefined) return;
  run.navReq.delete(q);
  const ms = Date.now() - t;
  if (ms >= 2000 && run.navSlow.length < 40) {
    let u = q.url();
    try {
      const x = new URL(u);
      u = x.host + x.pathname.slice(0, 60);
    } catch {}
    run.navSlow.push({
      url: u,
      type: q.resourceType(),
      ms,
      ...(failed ? { failed: String(failed).slice(0, 60) } : {}),
    });
  }
};
