import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { observePage, findElements, resolveRef, describeRef } from '../src/web/browser/observe.js';

test('observation lists rendered elements with stable refs, excludes hidden, finds offscreen text, reports truncation and occlusion', async () => {
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1000, height: 600 } });
  try {
    const rows = Array.from(
      { length: 400 },
      (_, i) => `<li><a href="/item/${i}">Item number ${i}</a> <span>$${i}.00</span></li>`,
    ).join('');
    await page.setContent(`<html><body><h1>List</h1><input aria-label="Search" value="abc"><a href="/hidden" style="display:none">Hidden link</a><span aria-hidden="true">aria hidden</span>
  <div id="overlay" style="position:fixed;left:0;top:0;width:100%;height:100%;background:rgba(0,0,0,.4);z-index:10"><button id="ok">Accept cookies</button></div>
  <button id="under" style="position:absolute;left:10px;top:200px">Under overlay</button><ul>${rows}</ul><footer><a href="/returns">Returns and claims</a></footer></body></html>`);
    const obs = await observePage(page, { maxChars: 6000 });
    assert.ok(
      obs.truncation.omitted > 0 && obs.truncation.total > 400,
      'long list is truncated with an explicit count',
    );
    assert.ok(!obs.elements.some((e) => e.text === 'Hidden link'), 'hidden elements excluded');
    // A small rendered aria-hidden region is on screen (hidden from screen readers only): listed and flagged.
    assert.deepEqual(obs.elements.find((e) => e.text === 'aria hidden')?.state, ['aria-hidden']);
    const search = obs.elements.find((e) => e.name === 'Search');
    assert.equal(search?.value, 'abc');
    assert.equal(search?.role, 'textbox');
    const under = obs.elements.find((e) => e.text === 'Under overlay');
    assert.equal(under?.occluded, true, 'overlay-covered control is flagged');
    const ok = obs.elements.find((e) => e.text === 'Accept cookies');
    assert.notEqual(ok?.occluded, true);
    const found = await findElements(page, 'returns and claims');
    assert.equal(found.total, 1);
    assert.equal(found.matches[0].offscreen, true);
    assert.match(found.matches[0].href ?? '', /\/returns$/);
    const far = await findElements(page, 'Item number 377');
    assert.equal(far.matches[0].text, 'Item number 377');
    const ref = found.matches[0].ref;
    const el = await resolveRef(page, ref);
    await el.scrollIntoViewIfNeeded();
    const again = await observePage(page);
    assert.equal(
      again.elements.find((e) => e.text === 'Returns and claims')?.ref,
      ref,
      'refs stay stable across observations',
    );
    const d = await describeRef(page, ref);
    assert.equal((d as any).inViewport, true);
    // Playwright refuses to click through the overlay and says why; the engine turns this into a receipt, never a forced click.
    const underEl = await resolveRef(page, under!.ref);
    await assert.rejects(underEl.click({ timeout: 800 }), /intercepts pointer events|Timeout/);
    await page.goto('data:text/html,<p>navigated</p>');
    await assert.rejects(resolveRef(page, ref), /Stale or unknown ref/);
    const fresh = await observePage(page);
    assert.equal(fresh.elements[0].ref, 'e1', 'ref table resets with a new document');
  } finally {
    await browser.close();
  }
});

test('find separates controls from content and offers expanders when the label only appears as text', async () => {
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1000, height: 700 } });
  try {
    await page.setContent(`<html><body><aside><h3>Popular filters</h3><label><input type="checkbox"> Pool</label>
  <button aria-expanded="false" aria-controls="more">Show all 24</button><div id="more" hidden><label><input type="checkbox"> Free cancellation</label></div></aside>
  <main><div class="card"><a href="/h/1">Hotel One</a><p>Free cancellation</p></div><div class="card"><a href="/h/2">Hotel Two</a><p>Free cancellation</p></div></main></body></html>`);
    const r: any = await findElements(page, 'Free cancellation');
    assert.equal(r.interactiveMatches, 0);
    assert.equal(r.contentMatches, 2);
    assert.ok(
      r.expanders?.some((e: any) => /Show all/.test(e.text ?? e.name)),
      'collapsed group offered',
    );
    assert.match(r.controlNote, /collapsed group/);
    await page.click('text=Show all 24');
    await page.evaluate(() => {
      document.getElementById('more')!.hidden = false;
    });
    const after: any = await findElements(page, 'Free cancellation');
    assert.ok(after.interactiveMatches >= 1);
    assert.equal(after.expanders, undefined);
  } finally {
    await browser.close();
  }
});

test('lists the label of a visually hidden checkbox as the control, with its checked state', async () => {
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1000, height: 700 } });
  try {
    await page.setContent(`<style>.sr{position:absolute;opacity:0;width:1px;height:1px;overflow:hidden}</style><aside><h3>Popular filters</h3>
  <input class="sr" type="checkbox" id="fc"><label for="fc">Free cancellation <span>1241</span></label></aside><main><p>Free cancellation</p></main>`);
    const obs = await observePage(page);
    const lab = obs.elements.find((e) => e.text?.startsWith('Free cancellation 1241'));
    assert.ok(lab && lab.interactive, 'label listed as interactive');
    assert.equal(lab!.role, 'checkbox');
    const r: any = await findElements(page, 'Free cancellation');
    assert.ok(r.interactiveMatches >= 1, 'find counts the label as a control');
    assert.equal(r.controlNote, undefined);
    await (await resolveRef(page, lab!.ref)).click();
    const again = await observePage(page);
    assert.ok(
      again.elements
        .find((e) => e.text?.startsWith('Free cancellation 1241'))
        ?.state?.includes('checked'),
      'checked state read from the hidden control',
    );
  } finally {
    await browser.close();
  }
});
