/**
 * A run attached to a test's browser (agent.act) leaves it as it found it: every listener the run adds to the context
 * or its pages is removed when the run ends, so dialogs, downloads and new tabs are the test's own again.
 */
import type { BrowserContext, Page } from 'playwright';

type Listener = (...a: any[]) => unknown;
type Emitter = {
  eventNames?: () => (string | symbol)[];
  listeners?: (e: string | symbol) => Listener[];
  removeListener?: (e: string | symbol, f: Listener) => unknown;
};

/** The listeners on the context and its open pages now; `restore` removes any added since. */
export function keepListeners(context: BrowserContext) {
  const snap = new Map<Emitter, Map<string | symbol, Set<Listener>>>();
  const take = (o: Emitter) => {
    const m = new Map<string | symbol, Set<Listener>>();
    for (const e of o.eventNames?.() ?? []) m.set(e, new Set(o.listeners?.(e) ?? []));
    snap.set(o, m);
  };
  take(context as unknown as Emitter);
  for (const p of context.pages()) take(p as unknown as Emitter);
  return {
    restore(): void {
      const all: Emitter[] = [
        context as unknown as Emitter,
        ...context.pages().map((p: Page) => p as unknown as Emitter),
      ];
      for (const o of all) {
        const before = snap.get(o);
        for (const e of o.eventNames?.() ?? [])
          for (const f of o.listeners?.(e) ?? [])
            if (!before?.get(e)?.has(f)) o.removeListener?.(e, f);
      }
    },
  };
}
