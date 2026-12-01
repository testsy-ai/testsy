/** Screenshots of the page, with retries and the timing statistics the result reports. */
import type { Page } from 'playwright';
import { writeFile } from 'node:fs/promises';
import type { ScreenshotGeometry } from './box-reader.js';
import { screenshotStats } from '../../data/screenshot-stats.js';
export { screenshotStats } from '../../data/screenshot-stats.js';

/** fork of vision-screenshot.ts (locked for V10/V12): same retries, with the capture timeout scaled by
 * QA_TIMEOUT_FACTOR (container runs on 1 vCPU set it > 1 so heavy pages are not reported as engine failures).
 * Retry transient browser capture/navigation races; never reuse an old image. */
export const timeoutFactor = () =>
  Math.max(1, Math.min(5, Number(process.env.QA_TIMEOUT_FACTOR) || 1));
/** Viewport capture straight from Chromium (CDP), without Playwright's wait for web fonts: a page whose font never
 * finishes loading otherwise stalls every screenshot until the timeout. Output is in CSS pixels like scale:'css'. */
export async function cdpScreenshot(page: Page, path: string) {
  const session = await page.context().newCDPSession(page);
  try {
    const m = await page.evaluate(() => ({ w: innerWidth, h: innerHeight, dpr: devicePixelRatio }));
    const r = await session.send('Page.captureScreenshot', {
      format: 'png',
      captureBeyondViewport: false,
    });
    let png: Buffer = Buffer.from(r.data, 'base64');
    if (m.dpr !== 1) {
      const sharp = (await import('sharp')).default;
      png = await sharp(png).resize(m.w, m.h, { fit: 'fill' }).png().toBuffer();
    }
    await writeFile(path, png);
  } finally {
    await session.detach().catch(() => {});
  }
}
export async function takeVisionScreenshot(
  page: Page,
  path: string,
  onRetry: (error: string, attempt: number) => Promise<void> = async () => {},
  options: { caret?: 'hide' | 'initial' } = {},
) {
  const geometry = () =>
    page.evaluate(() => ({
      width: innerWidth,
      height: innerHeight,
      scrollX,
      scrollY,
      url: location.href,
    }));
  let useCdp = false;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const before = await geometry();
      // Fonts still loading: Playwright would wait for them (up to its timeout) before capturing. Give them a short
      // grace, then capture through CDP instead of stalling.
      if (!useCdp) {
        const fonts = await page
          .evaluate(async () => {
            if ((document as any).fonts?.status !== 'loading') return 'loaded';
            await Promise.race([
              (document as any).fonts.ready,
              new Promise((r) => setTimeout(r, 1500)),
            ]);
            return (document as any).fonts.status;
          })
          .catch(() => 'unknown');
        if (fonts === 'loading') {
          useCdp = true;
          screenshotStats.fontWaits++;
        }
      }
      if (useCdp) {
        await cdpScreenshot(page, path);
        screenshotStats.cdp++;
      } else {
        // can preserve the caret to avoid screenshot-owned inline-style
        // mutations resetting readiness. Existing callers retain Playwright's default.
        await page.screenshot({
          path,
          timeout: Math.round(10000 * timeoutFactor()),
          animations: 'allow',
          scale: 'css',
          ...(options.caret ? { caret: options.caret } : {}),
        });
        screenshotStats.playwright++;
      }
      const after = await geometry();
      if (JSON.stringify(before) !== JSON.stringify(after))
        throw Error('View changed during screenshot');
      return after as ScreenshotGeometry;
    } catch (error) {
      const message = String(error);
      if (
        attempt === 3 ||
        page.isClosed() ||
        !/Unable to capture screenshot|Execution context was destroyed|Cannot find context|View changed during screenshot|page\.screenshot: Timeout/i.test(
          message,
        )
      )
        throw error;
      screenshotStats.retries++;
      if (screenshotStats.errors.length < 10)
        screenshotStats.errors.push(message.split('\n')[0].slice(0, 160));
      // A Playwright capture timeout (usually the font wait): the next attempt captures through CDP.
      if (/page\.screenshot: Timeout/i.test(message)) useCdp = true;
      await onRetry(message, attempt);
      await page.waitForLoadState('domcontentloaded', { timeout: 3000 }).catch(() => {});
      await page.waitForTimeout(700);
    }
  }
  throw Error('Screenshot retry exhausted');
}
