/** Reads the installed browser's version and user agent, so a run reports the browser it really used. */
import { chromium } from 'playwright';
import {
  effectiveBrowserProfile,
  type BrowserOptions,
  type EffectiveBrowserProfile,
} from '../../data/browser-options.js';

export {
  browserOptionsSchema,
  effectiveBrowserProfile,
  type BrowserOptions,
  type BrowserRuntime,
  type EffectiveBrowserProfile,
} from '../../data/browser-options.js';

// Read the installed executable, rather than pinning a stale Chrome version/platform.
// No target-site traffic or model calls. Always close the probe browser.
export async function resolveBrowserProfile(
  options: BrowserOptions,
  timeoutMs = 15000,
): Promise<EffectiveBrowserProfile> {
  const browser = await chromium.launch({
    executablePath: chromium.executablePath(),
    headless: true,
    timeout: timeoutMs,
  });
  try {
    const page = await browser.newPage();
    return effectiveBrowserProfile(options, {
      version: browser.version(),
      userAgent: await page.evaluate(() => navigator.userAgent),
    });
  } finally {
    await browser.close();
  }
}
