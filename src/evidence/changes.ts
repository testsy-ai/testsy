/** What an action changed, computed from the observations before and after it. */
import type { ObservedElement } from '../data/observation.js';
/** What an action changed, computed by the engine from the observations before and after it. Generic:
 * query parameters (many sites encode applied filters, sorting and form state in the URL), the acted-on
 * control's state afterwards (checked/selected/expanded/pressed/value), and interactive elements that
 * appeared, disappeared or changed state (filter chips, counters, panels). Model-facing, capped. */
export type PageChanges = {
  url?: {
    path?: { from: string; to: string };
    added: string[];
    removed: string[];
    changed: string[];
  };
  target?: { found: boolean; state: string[]; value?: string };
  appeared: string[];
  disappeared: string[];
  stateChanged: string[];
  note?: string;
};
const cut = (s: string, n: number) => (s.length > n ? s.slice(0, n) + '…' : s);
const norm = (s: string) => s.replace(/\s+/g, ' ').trim();
export const labelOf = (e: Pick<ObservedElement, 'tag' | 'role' | 'name' | 'text'>) =>
  (e.role ?? e.tag) + ' "' + cut(norm(e.name || e.text || ''), 60) + '"';
export function urlChanges(before: string, after: string): PageChanges['url'] | undefined {
  let a: URL, b: URL;
  try {
    a = new URL(before);
    b = new URL(after);
  } catch {
    return undefined;
  }
  const out: {
    path?: { from: string; to: string };
    added: string[];
    removed: string[];
    changed: string[];
  } = { added: [], removed: [], changed: [] };
  if (a.origin + a.pathname !== b.origin + b.pathname)
    out.path = { from: cut(a.pathname, 80), to: cut(b.pathname, 80) };
  const keys = new Set([...a.searchParams.keys(), ...b.searchParams.keys()]);
  for (const k of keys) {
    const x = a.searchParams.getAll(k).join(','),
      y = b.searchParams.getAll(k).join(',');
    if (!a.searchParams.has(k)) out.added.push(cut(k + '=' + y, 80));
    else if (!b.searchParams.has(k)) out.removed.push(cut(k + '=' + x, 80));
    else if (x !== y) out.changed.push(cut(k + ': ' + x + ' → ' + y, 100));
  }
  if (!out.path && !out.added.length && !out.removed.length && !out.changed.length)
    return undefined;
  return {
    ...out,
    added: out.added.slice(0, 10),
    removed: out.removed.slice(0, 10),
    changed: out.changed.slice(0, 10),
  };
}
const stateOf = (e: ObservedElement) =>
  [...(e.state ?? [])].sort().join(',') + (e.value !== undefined ? '|v=' + cut(e.value, 40) : '');
const keyOf = (e: ObservedElement) => labelOf(e) + '#' + (e.group ?? '') + '#' + (e.landmark ?? '');
export function pageChanges(
  before: ObservedElement[],
  after: ObservedElement[],
  urlBefore: string,
  urlAfter: string,
  target?: ObservedElement,
): PageChanges {
  const url = urlChanges(urlBefore, urlAfter);
  const out: PageChanges = {
    ...(url ? { url } : {}),
    appeared: [],
    disappeared: [],
    stateChanged: [],
  };
  if (target) {
    const same = after.filter(
      (e) =>
        e.tag === target.tag &&
        (e.role ?? null) === (target.role ?? null) &&
        norm(e.name) === norm(target.name) &&
        norm(e.text) === norm(target.text),
    );
    const pick =
      same.length === 1
        ? same[0]
        : (same.find((e) => (e.group ?? '') === (target.group ?? '')) ?? same[0]);
    out.target = pick
      ? {
          found: true,
          state: pick.state ?? [],
          ...(pick.value !== undefined ? { value: cut(pick.value, 80) } : {}),
        }
      : { found: false, state: [] };
  }
  if (url?.path) {
    out.note = 'Navigated to a different page; element-level differences are not listed.';
    return out;
  }
  const index = (list: ObservedElement[]) => {
    const m = new Map<string, ObservedElement[]>();
    for (const e of list) {
      if (!e.interactive && !e.state?.length) continue;
      const k = keyOf(e);
      m.set(k, [...(m.get(k) ?? []), e]);
    }
    return m;
  };
  const A = index(before),
    B = index(after);
  for (const [k, list] of B) {
    const prev = A.get(k);
    if (!prev) {
      out.appeared.push(
        labelOf(list[0]) + (list[0].state?.length ? ' [' + list[0].state.join(',') + ']' : ''),
      );
      continue;
    }
    const s0 = prev.map(stateOf).sort().join(';'),
      s1 = list.map(stateOf).sort().join(';');
    if (s0 !== s1)
      out.stateChanged.push(
        labelOf(list[0]) + ': ' + (cut(s0, 60) || 'none') + ' → ' + (cut(s1, 60) || 'none'),
      );
  }
  for (const [k, list] of A) if (!B.has(k)) out.disappeared.push(labelOf(list[0]));
  out.appeared = out.appeared.slice(0, 10);
  out.disappeared = out.disappeared.slice(0, 10);
  out.stateChanged = out.stateChanged.slice(0, 10);
  return out;
}
