/** Telling whether an action changed the page, and the ladder of other ways to dispatch one that did not. */
import { type Page, type ElementHandle } from 'playwright';
import { isClear } from './browser/present.js';

/** No-effect detection for the executor's retry ladder. A document-wide MutationObserver counts DOM changes;
 * property-only state (checked, value) is read from the control. Anything observable — URL, tab, dialog, a single
 * DOM mutation, a state change, or a page that is still busy — counts as an effect, so the ladder only runs when
 * the click demonstrably did nothing. */
export async function mutationCount(page: Page) {
  // open shadow roots and same-origin frame documents are trees of their own that a document observer does not
  // see (a web component's readout, an embedded form): each one is observed too, found afresh on every count. Missing
  // them read a working click as no effect, and the retry ladder then clicked a second time.
  return page
    .evaluate(() => {
      const w: any = window;
      if (!w.__qaV12Mut || w.__qaV12Mut.doc !== document) {
        const st: any = { doc: document, n: 0, roots: new WeakSet() };
        st.obs = new MutationObserver((l) => {
          for (const m of l) {
            const t: any = m.target;
            const n: any = m.addedNodes?.[0] ?? m.removedNodes?.[0];
            if (
              (t?.closest && t.closest('[data-qa-presentation]')) ||
              (n?.getAttribute && n.getAttribute('data-qa-presentation'))
            )
              continue;
            st.n++;
          }
        });
        w.__qaV12Mut = st;
      }
      const st = w.__qaV12Mut,
        stack: any[] = [document];
      while (stack.length) {
        const r = stack.pop();
        if (!st.roots.has(r)) {
          st.roots.add(r);
          st.obs.observe(r, {
            subtree: true,
            childList: true,
            attributes: true,
            characterData: true,
          });
        }
        for (const e of r.querySelectorAll('*')) {
          if (e.shadowRoot) stack.push(e.shadowRoot);
          if (e.tagName === 'IFRAME' || e.tagName === 'FRAME') {
            try {
              const d = e.contentDocument;
              if (d) stack.push(d);
            } catch {}
          }
        }
      }
      return st.n as number;
    })
    .catch(() => -1);
}

export async function controlState(el: ElementHandle<Element>) {
  return el
    .evaluate((e: any) => {
      const c = e.tagName === 'LABEL' && e.control ? e.control : e;
      return JSON.stringify([
        c.checked,
        c.value,
        c.getAttribute?.('aria-checked'),
        c.getAttribute?.('aria-pressed'),
        c.getAttribute?.('aria-expanded'),
        c.getAttribute?.('aria-selected'),
        c.open,
      ]);
    })
    .catch(() => null);
}

export const RETRYABLE_DISPATCH =
  /did not change its state|intercepts pointer events|not visible|outside of the viewport/i;

/** Alternative entry points to the SAME control, tried in order: its associated label, the visible element at its
 * position when that element belongs to the control (custom checkbox box over a visually hidden input), then
 * keyboard activation (Space for toggles, Enter for buttons/links). Never a different control. */
export async function retryLadder(
  page: Page,
  el: ElementHandle<Element>,
  achieved: () => Promise<boolean>,
  settle: () => Promise<unknown>,
) {
  const attempts: any[] = [];
  const info = await el
    .evaluate((e: any) => {
      const tag = e.tagName,
        role = e.getAttribute('role'),
        type = (e.type || '').toLowerCase();
      const label = e.tagName === 'LABEL' ? null : (e.labels && e.labels[0]) || e.closest('label');
      // (no named inner functions: page code must not reference toolchain helpers)
      const lr = label ? label.getBoundingClientRect() : null,
        lcs = label ? getComputedStyle(label) : null;
      const labelShown =
        !!label &&
        lr!.width >= 4 &&
        lr!.height >= 4 &&
        lcs!.display !== 'none' &&
        lcs!.visibility !== 'hidden';
      const toggle =
        (tag === 'INPUT' && (type === 'checkbox' || type === 'radio')) ||
        (tag === 'LABEL' && !!e.control && ['checkbox', 'radio'].includes(e.control.type)) ||
        [
          'checkbox',
          'radio',
          'switch',
          'menuitemcheckbox',
          'menuitemradio',
          'option',
          'tab',
        ].includes(role);
      const button =
        ['BUTTON', 'A', 'SUMMARY'].includes(tag) ||
        ['button', 'link'].includes(role) ||
        (tag === 'INPUT' && ['button', 'submit'].includes(type));
      return { label: labelShown, toggle, button, labelControl: tag === 'LABEL' && !!e.control };
    })
    .catch(() => null);
  if (!info)
    return { ok: false, attempts: [{ via: 'none', error: 'element no longer available' }] };
  const step = async (via: string, run: () => Promise<void>) => {
    try {
      await run();
    } catch (e) {
      attempts.push({
        via,
        error: String(e)
          .replace(/\n[\s\S]*/, '')
          .slice(0, 140),
      });
      return false;
    }
    await settle();
    await page.waitForTimeout(150);
    const ok = await achieved();
    attempts.push({ via, effect: ok });
    return ok;
  };
  if (info.label) {
    const h = await el.evaluateHandle((e: any) => (e.labels && e.labels[0]) || e.closest('label'));
    const l = h.asElement();
    if (l && (await step('label', () => l.click({ timeout: 4000 })))) return { ok: true, attempts };
  }
  {
    await el.scrollIntoViewIfNeeded({ timeout: 2000 }).catch(() => {});
    const point = await el
      .evaluate((e: any) => {
        const label = e.tagName === 'LABEL' ? e : (e.labels && e.labels[0]) || e.closest('label');
        const r = e.getBoundingClientRect();
        const cands = [r, label?.getBoundingClientRect()].filter(Boolean) as DOMRect[];
        for (const b of cands) {
          if (b.width < 1 || b.height < 1) continue;
          const x = b.x + b.width / 2,
            y = b.y + b.height / 2;
          if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) continue;
          const hit = document.elementFromPoint(x, y);
          if (
            hit &&
            (hit === e || e.contains(hit) || hit.contains(e) || (label && label.contains(hit)))
          )
            return { x, y };
        }
        return null;
      })
      .catch(() => null);
    if (point && (await step('point', () => page.mouse.click(point.x, point.y))))
      return { ok: true, attempts };
  }
  if (info.toggle || info.button) {
    const target = info.labelControl
      ? (await el.evaluateHandle((e: any) => e.control)).asElement()
      : el;
    // Keyboard activation would reach a control that something covers; a person could not, so it is skipped then.
    if (target && !(await isClear(target)))
      attempts.push({ via: 'keyboard', skipped: 'target is covered' });
    else if (
      target &&
      (await step('keyboard', async () => {
        await target.focus();
        await page.keyboard.press(info.toggle ? ' ' : 'Enter');
      }))
    )
      return { ok: true, attempts };
  }
  return { ok: false, attempts };
}
