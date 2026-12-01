/**
 * What an agent step shows the model about the page, and how it finds an element again. The page is read as
 * Playwright's AI aria snapshot (roles, names, states, `[ref=eN]`), never raw HTML. A ref only lives until the next
 * snapshot, so a recorded step keeps the element's role, name and position among same-named elements instead.
 */
import type { Locator, Page } from 'playwright';

export interface Target {
  role: string;
  name: string;
  nth: number;
}
export const SNAPSHOT_CHARS = 16000;

export async function snapshot(page: Page): Promise<string> {
  const s = await page.ariaSnapshot({ mode: 'ai', timeout: 10000 } as any);
  return s.length > SNAPSHOT_CHARS ? s.slice(0, SNAPSHOT_CHARS) + '\n… (cut)' : s;
}

const LINE = /^\s*-\s+([a-z]+)(?:\s+"((?:[^"\\]|\\.)*)")?[^\n]*?\[ref=(e\d+)\]/;
/** The role, name and position of `ref` in a snapshot, so the step can be replayed after the ref is gone. */
export function targetOf(snap: string, ref: string): Target | null {
  const seen = new Map<string, number>();
  for (const line of snap.split('\n')) {
    const m = LINE.exec(line);
    if (!m) continue;
    const [, role, rawName = '', r] = m;
    const name = rawName.replace(/\\"/g, '"');
    const key = role + '\u0000' + name;
    const nth = seen.get(key) ?? 0;
    seen.set(key, nth + 1);
    if (r === ref) return { role, name, nth };
  }
  return null;
}

/** The element a recorded step used. */
export function locate(page: Page, t: Target): Locator {
  const l = t.name
    ? page.getByRole(t.role as any, { name: t.name, exact: true })
    : page.getByRole(t.role as any);
  return l.nth(t.nth);
}

/** The same element as Playwright code, for exported tests. */
export function targetCode(t: Target): string {
  const name = t.name ? `, { name: ${JSON.stringify(t.name)}, exact: true }` : '';
  return `page.getByRole(${JSON.stringify(t.role)}${name})${t.nth ? `.nth(${t.nth})` : ''}`;
}
