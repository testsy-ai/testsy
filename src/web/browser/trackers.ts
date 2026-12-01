/** Blocks third-party trackers (analytics, ads, session replay) inside the run's browser. */
// Third-party tracker blocking: analytics beacons, ad networks, session replay and RUM agents are blocked inside
// Chromium (CDP Network.setBlockedURLs, no per-request round trip to the engine). They add CPU and network load —
// heavy retail pages in 2-vCPU containers spent 20–30 s per observation with them — and never carry what a QA test
// checks. Consent managers (OneTrust, Cookiebot, …), tag managers, payment, maps, video, fonts and CDNs are NOT blocked:
// they render UI a test may need. Opt out per request with trackers: 'allow'.
import type { Page } from 'playwright';
import { TRACKER_DOMAINS, type TrackerStats } from '../../data/trackers.js';
export { TRACKER_DOMAINS, type TrackerStats, topHosts } from '../../data/trackers.js';

/** URL patterns (URLPattern syntax, also valid as CDP wildcards): the domain and any subdomain, any scheme; entries
 * with a path match that path prefix. */
export function trackerPatterns(domains = TRACKER_DOMAINS) {
  const out: string[] = [];
  for (const d of domains) {
    const [host, ...rest] = d.split('/');
    const path = rest.length ? '/' + rest.join('/') + '*' : '/*';
    out.push('*://' + host + path, '*://*.' + host + path);
  }
  return out;
}
/** Host of a blocked URL, for the per-run report. */
export const hostOf = (url: string) => {
  try {
    return new URL(url).hostname;
  } catch {
    return 'unknown';
  }
};
/** Install blocking on a page (and record what Chromium refused). Resolves once the rules are active. */
export async function blockTrackers(page: Page, stats: TrackerStats) {
  // Chromium reports a request it refused as 'inspector' (urlPatterns) or net::ERR_BLOCKED_BY_CLIENT (older urls).
  page.on('requestfailed', (r) => {
    if (/^inspector$|ERR_BLOCKED_BY_CLIENT/.test(r.failure()?.errorText ?? '')) {
      stats.blocked++;
      const h = hostOf(r.url());
      stats.hosts[h] = (stats.hosts[h] ?? 0) + 1;
    }
  });
  const session = await page.context().newCDPSession(page);
  await session.send('Network.enable');
  // Chromium 13x+ takes urlPatterns (the old urls list is accepted but ignored); older builds only urls.
  try {
    await (session as any).send('Network.setBlockedURLs', {
      urlPatterns: trackerPatterns().map((urlPattern) => ({ urlPattern, block: true })),
    });
  } catch {
    await session.send('Network.setBlockedURLs', { urls: trackerPatterns() });
  }
  return session;
}
