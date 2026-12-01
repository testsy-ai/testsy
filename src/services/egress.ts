/** Egress for a run's browser: direct from the runner by default, through a static ISP proxy when the site refuses
 * datacentre traffic. Decided ONCE, before the browser launches, from one cheap HTTP probe of the start URL: the
 * browser is never relaunched mid-run, so the recording, the trace and the warm lock stay whole.
 *
 * Environment (set by the control plane for container runs; absent locally → always direct, no behaviour change):
 *   QA_PROXY_URL       http://user:pass@host:port — the proxy Playwright gets per browser context
 *   QA_PROXY_MODE      auto (default: direct first, proxy when the probe meets a bot wall) | always | never
 *   QA_PROXY_LOCALE    Accept-Language / navigator.language matched to the proxy's country (default en-AU)
 *   QA_PROXY_TIMEZONE  IANA zone matched to the proxy's country (default Australia/Sydney)
 *   QA_PROXY_LABEL     what the report says about the exit (e.g. "Sydney ISP"), never the credentials
 *   QA_PROXY_CHANNEL   browser channel in proxy mode: chromium (default: full Chromium, new headless) | '' (bundled shell)
 *   QA_PROXY_ID / QA_PROXY_COUNTRY / QA_PROXY_EXIT_IP   which proxy the control plane chose (proxy manager), echoed in
 *                      egress.json so every run records the proxy it used (never its address or credentials)
 *   QA_PROXY_GEO       "lat,lon" of the exit: the browser geolocation (set, not granted: a page sees it only if a test grants it)
 * A site that blocks the proxied browser too is still reported honestly as blocked by the site (engine category
 * blocked_by_site, unbilled): the proxy widens where the engine can test, it never fakes a result. */

export type EgressConfig = {
  proxy: { server: string; username?: string; password?: string } | null;
  mode: 'auto' | 'always' | 'never';
  locale: string;
  timezoneId: string;
  label: string | null;
  channel: string;
  /** Identity of the chosen proxy (proxy manager) and the exit's location; absent for the legacy single proxy. */
  meta?: { id: string | null; country: string | null; exitIp: string | null };
  geo?: { latitude: number; longitude: number } | null;
};
export type BotWall = {
  blocked: boolean;
  status: number;
  markers: string[];
  reason: string | null;
};
export type EgressDecision = {
  mode: 'direct' | 'proxy';
  reason: string;
  /** What the probe saw (direct). Absent when no probe ran. */
  probe?: {
    status: number;
    ms: number;
    markers: string[];
    finalUrl: string | null;
    error?: string;
  };
  exit: string | null; // QA_PROXY_LABEL when proxied (never the server or credentials)
  locale: string | null;
  timezoneId: string | null;
  /** The proxy the control plane assigned (id, country, exit IP) — present whenever one was assigned, also when the run went direct. */
  proxy?: { id: string | null; country: string | null; exitIp: string | null } | null;
};

const parseGeo = (v: string | undefined) => {
  const m = /^\s*(-?\d{1,2}(?:\.\d+)?)\s*,\s*(-?\d{1,3}(?:\.\d+)?)\s*$/.exec(v ?? '');
  if (!m) return null;
  const latitude = Number(m[1]),
    longitude = Number(m[2]);
  return Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180 ? { latitude, longitude } : null;
};
export function egressConfig(env: NodeJS.ProcessEnv = process.env): EgressConfig {
  const raw = (env.QA_PROXY_URL ?? '').trim();
  let proxy: EgressConfig['proxy'] = null;
  if (raw) {
    try {
      const u = new URL(raw);
      if (!/^(https?|socks5):$/.test(u.protocol) || !u.hostname) throw Error('scheme');
      proxy = {
        server: `${u.protocol}//${u.hostname}${u.port ? ':' + u.port : ''}`,
        ...(u.username ? { username: decodeURIComponent(u.username) } : {}),
        ...(u.password ? { password: decodeURIComponent(u.password) } : {}),
      };
    } catch {
      proxy = null;
    }
  }
  const m = (env.QA_PROXY_MODE ?? 'auto').trim().toLowerCase();
  return {
    proxy,
    mode: m === 'always' || m === 'never' ? m : 'auto',
    locale: (env.QA_PROXY_LOCALE ?? '').trim() || 'en-AU',
    timezoneId: (env.QA_PROXY_TIMEZONE ?? '').trim() || 'Australia/Sydney',
    label: (env.QA_PROXY_LABEL ?? '').trim() || null,
    channel: env.QA_PROXY_CHANNEL === undefined ? 'chromium' : env.QA_PROXY_CHANNEL.trim(),
    ...(env.QA_PROXY_ID || env.QA_PROXY_COUNTRY || env.QA_PROXY_EXIT_IP
      ? {
          meta: {
            id: (env.QA_PROXY_ID ?? '').trim().slice(0, 60) || null,
            country: (env.QA_PROXY_COUNTRY ?? '').trim().toUpperCase().slice(0, 2) || null,
            exitIp: (env.QA_PROXY_EXIT_IP ?? '').trim().slice(0, 45) || null,
          },
        }
      : {}),
    geo: parseGeo(env.QA_PROXY_GEO),
  };
}

/** Bot-wall signatures seen during the 2026-10 competitor benchmark (Cloudflare, Akamai, PerimeterX, DataDome,
 * Imperva) and generic "prove you are human" pages. Strong markers decide on their own; weak ones only with a
 * refusing status, because legitimate pages mention captchas and blocking too (a help article, a sign-in form). */
export const STRONG_MARKERS: [RegExp, string][] = [
  [/<title>[^<]*just a moment/i, 'cloudflare-challenge-title'],
  [/attention required!?\s*\|\s*cloudflare/i, 'cloudflare-attention-required'],
  [/cf-chl-|\/cdn-cgi\/challenge-platform\//i, 'cloudflare-challenge-script'],
  [/sorry, you have been blocked/i, 'cloudflare-blocked'],
  [/pardon our interruption/i, 'pardon-our-interruption'],
  [/<title>[^<]*access denied/i, 'access-denied-title'],
  [
    /verify (?:that )?you are (?:a )?human|are you a human\?|prove you(?:'re| are) (?:not a robot|human)/i,
    'human-check',
  ],
  [/px-captcha|window\._pxAppId|perimeterx/i, 'perimeterx'],
  [/captcha-delivery\.com|datadome/i, 'datadome'],
  [/_incapsula_resource|incapsula incident id/i, 'imperva'],
  [/\breference\s*#\s*\d{1,3}\.[0-9a-f]{6,}/i, 'akamai-reference'],
  [/enable javascript and cookies to continue/i, 'js-cookie-challenge'],
  [/request (?:was |has been )?blocked\b/i, 'request-blocked'],
  [/unusual traffic from your (?:computer )?network/i, 'unusual-traffic'],
];
export const WEAK_MARKERS: [RegExp, string][] = [
  [/captcha/i, 'captcha'],
  [/\bbot\b.{0,40}\b(?:detect|protect|manag)/i, 'bot-protection'],
  [/automated access/i, 'automated-access'],
];
const REFUSING_STATUS = new Set([401, 403, 405, 406, 409, 418, 429, 503]);

export function detectBotWall(status: number, body: string): BotWall {
  const text = body.slice(0, 250_000);
  const markers = STRONG_MARKERS.filter(([re]) => re.test(text)).map(([, n]) => n);
  const weak = WEAK_MARKERS.filter(([re]) => re.test(text)).map(([, n]) => n);
  const refusing = REFUSING_STATUS.has(status);
  if (markers.length)
    return {
      blocked: true,
      status,
      markers,
      reason: `bot wall (${markers.join(', ')})` + (refusing ? ` with HTTP ${status}` : ''),
    };
  if (refusing && weak.length)
    return {
      blocked: true,
      status,
      markers: weak,
      reason: `HTTP ${status} with ${weak.join(', ')}`,
    };
  // A refusing status with a tiny body (no site content) is a block page too; a big 403 page may be the site's own 403 design.
  if (refusing && text.replace(/<[^>]+>/g, '').trim().length < 1500)
    return {
      blocked: true,
      status,
      markers: ['refusing-status'],
      reason: `HTTP ${status} without page content`,
    };
  return { blocked: false, status, markers: weak, reason: null };
}

/** The probe: one GET of the start URL as the browser would send it, body capped. Network failure → direct (the
 * browser has its own retry); a bot wall → proxy when one is configured. Never more than one request. */
export async function decideEgress(
  url: string,
  cfg: EgressConfig,
  o: { userAgent?: string; fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): Promise<EgressDecision> {
  const meta = cfg.proxy && cfg.meta ? { proxy: cfg.meta } : {};
  const none = (reason: string): EgressDecision => ({
    mode: 'direct',
    reason,
    exit: null,
    locale: null,
    timezoneId: null,
    ...meta,
  });
  const viaProxy = (reason: string, probe?: EgressDecision['probe']): EgressDecision => ({
    mode: 'proxy',
    reason,
    ...(probe ? { probe } : {}),
    exit: cfg.label ?? 'static proxy',
    locale: cfg.locale,
    timezoneId: cfg.timezoneId,
    ...meta,
  });
  if (!cfg.proxy)
    return none(
      cfg.mode === 'always'
        ? 'QA_PROXY_MODE=always but no usable QA_PROXY_URL; direct'
        : 'no proxy configured',
    );
  if (cfg.mode === 'never') return none('QA_PROXY_MODE=never');
  if (cfg.mode === 'always') return viaProxy('QA_PROXY_MODE=always');
  const f = o.fetchImpl ?? fetch,
    t0 = Date.now();
  try {
    const res = await f(url, {
      redirect: 'follow',
      signal: AbortSignal.timeout(o.timeoutMs ?? 10_000),
      headers: {
        'User-Agent':
          o.userAgent ??
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36',
        Accept:
          'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
        'Upgrade-Insecure-Requests': '1',
        'Sec-Fetch-Dest': 'document',
        'Sec-Fetch-Mode': 'navigate',
        'Sec-Fetch-Site': 'none',
        'Sec-Fetch-User': '?1',
      },
    });
    const body = await readCapped(res, 250_000);
    const wall = detectBotWall(res.status, body);
    const probe = {
      status: res.status,
      ms: Date.now() - t0,
      markers: wall.markers,
      finalUrl: res.url || null,
    };
    if (wall.blocked)
      return viaProxy(
        `direct probe met a ${wall.reason}; retrying through the static proxy`,
        probe,
      );
    return { ...none(`direct probe reached the site (HTTP ${res.status})`), probe };
  } catch (e) {
    return {
      ...none('direct probe failed at the network level; the browser retries directly'),
      probe: {
        status: 0,
        ms: Date.now() - t0,
        markers: [],
        finalUrl: null,
        error: String(e).split('\n')[0].slice(0, 160),
      },
    };
  }
}
async function readCapped(res: Response, max: number) {
  if (!res.body) return '';
  const reader = res.body.getReader(),
    dec = new TextDecoder();
  let out = '';
  while (out.length < max) {
    const { done, value } = await reader.read();
    if (done) break;
    out += dec.decode(value, { stream: true });
  }
  reader.cancel().catch(() => {});
  return out;
}

/** Extra launchPersistentContext options for the decided egress. Direct: nothing (byte-identical launch to before). */
export function launchExtras(
  d: EgressDecision,
  cfg: EgressConfig,
): {
  proxy?: EgressConfig['proxy'] & {};
  locale?: string;
  timezoneId?: string;
  geolocation?: { latitude: number; longitude: number };
  channel?: string;
  args: string[];
} {
  if (d.mode !== 'proxy' || !cfg.proxy) return { args: [] };
  return {
    // The fingerprint follows the exit: language (also Accept-Language), timezone and location of the proxy's country.
    proxy: cfg.proxy,
    locale: cfg.locale,
    timezoneId: cfg.timezoneId,
    ...(cfg.geo ? { geolocation: cfg.geo } : {}),
    ...(cfg.channel ? { channel: cfg.channel } : {}),
    // No navigator.webdriver tell-tale; WebRTC must not leak the runner's own address beside the proxy's.
    args: [
      '--disable-blink-features=AutomationControlled',
      '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
    ],
  };
}

/** The URLs a request names: the start URL first, then every http(s) URL written in the scenario text, in order, deduplicated,
 * trailing punctuation dropped. These are the destinations the controller may `open` (plus other pages of the same sites and
 * pages already visited) and the URLs the egress probe checks. */
export function urlsInRequest(startUrl: string, scenario: string): string[] {
  const found = (scenario.match(/https?:\/\/[^\s<>"')\]]+/g) ?? []).map((u) =>
    u.replace(/[.,;:!?]+$/, ''),
  );
  const out: string[] = [];
  for (const u of [startUrl, ...found]) {
    try {
      new URL(u);
    } catch {
      continue;
    }
    if (!out.includes(u)) out.push(u);
  }
  return out;
}

/** How long to wait before each further try of the run's first page load after it failed with `error`. A refused or
 * dropped proxy tunnel (measured 2026-11-17/19: 2 of ~31 proxied runs, each failing twice within 3 s while other runs on
 * the same proxy went through) is tried four more times over about 40 s; the run stays on its proxy and never goes
 * direct. Any other network failure or timeout keeps its single retry. */
export const PROXY_ERROR =
  /net::ERR_(TUNNEL_CONNECTION_FAILED|PROXY_[A-Z_]+|SOCKS_CONNECTION_[A-Z_]+)/;
export function firstLoadWaits(error: string): number[] {
  return PROXY_ERROR.test(error) ? [3000, 6000, 12000, 20000] : [3000];
}
