/**
 * The replay cache: what an `agent.act` step did, kept as one JSON file per step under the project's cache directory,
 * so the next run repeats it with no model call. Modes: `read-write` (default locally), `read-only` (default in CI:
 * replay, never record), `off`. A step is recorded once a later check passes (an `expect` or an `agent.assert`), or
 * when its test passes, so a guess no check confirmed is never saved. Values that change per run are passed as
 * `params` and recorded as `{{name}}`, so the recording replays with the next run's values. Commit the cache
 * directory and CI replays what passed locally.
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { Target } from './snapshot.js';

export type CacheMode = 'read-write' | 'read-only' | 'off';

/** One browser action an act step performed, in a form that survives a new page load. */
export interface RecordedAction {
  type:
    | 'click'
    | 'fill'
    | 'press'
    | 'select'
    | 'check'
    | 'uncheck'
    | 'hover'
    | 'scroll'
    | 'goto'
    | 'wait';
  target?: Target;
  text?: string;
  key?: string;
  url?: string;
}
/** Version 1: actions of the snapshot agent, replayed by Playwright. Version 2: the engine's warm lock of the step. */
export type CacheEntry =
  | { version: 1; goal: string; actions: RecordedAction[] }
  /** params: the test params the lock names as `{{name}}`; other `{{…}}` text in it (a page that shows an unrendered
   * template) is left as it is. Absent in recordings made before it existed: then every `{{name}}` is a param. */
  | { version: 2; goal: string; lock: unknown; params?: string[] };

/** Recorded text with each param's value replaced by `{{name}}` (longest values first). */
export function templatize(text: string, params: Record<string, string>): string {
  const pairs = Object.entries(params)
    .filter(([, v]) => v.length >= 2)
    .sort((a, b) => b[1].length - a[1].length);
  for (const [k, v] of pairs) text = text.split(v).join(`{{${k}}}`);
  return text;
}
/** The recorded text for this run: `{{name}}` replaced by the param's value (only the names in `only`, when given).
 * Throws when a param is missing. */
export function instantiate(text: string, params: Record<string, string>, only?: string[]): string {
  return text.replace(/\{\{(\w+)\}\}/g, (m, k) => {
    if (only && !only.includes(k)) return m;
    if (!(k in params))
      throw Error(`param-missing: the recording uses {{${k}}} and this run has no param "${k}"`);
    return params[k];
  });
}

export class StepCache {
  private pending = new Map<string, CacheEntry>();
  private confirmed = new Map<string, CacheEntry>();
  constructor(
    private dir: string,
    readonly mode: CacheMode,
    readonly strict: boolean,
  ) {}
  private path(testId: string, index: number, goal: string) {
    const h = createHash('sha1').update(goal).digest('hex').slice(0, 8);
    return join(this.dir, testId, `act-${index}-${h}.json`);
  }
  async read(testId: string, index: number, goal: string): Promise<CacheEntry | null> {
    if (this.mode === 'off') return null;
    try {
      const e = JSON.parse(await readFile(this.path(testId, index, goal), 'utf8')) as CacheEntry;
      return (e.version === 1 || e.version === 2) && e.goal === goal ? e : null;
    } catch {
      return null;
    }
  }
  /** Keep an entry until the test's result is known. */
  stage(testId: string, index: number, entry: CacheEntry) {
    if (this.mode === 'read-write') this.pending.set(this.path(testId, index, entry.goal), entry);
  }
  /** A check passed: what was staged before it is confirmed and will be written even if the test fails later. */
  confirm() {
    for (const [p, e] of this.pending) this.confirmed.set(p, e);
    this.pending.clear();
  }
  /** Write what checks confirmed, and the rest when the test passed. Returns the files written. */
  async settle(passed: boolean): Promise<string[]> {
    const written: string[] = [];
    const out = new Map([...this.confirmed, ...(passed ? this.pending : [])]);
    for (const [p, e] of out) {
      const text = JSON.stringify(e, null, 2) + '\n';
      const old = await readFile(p, 'utf8').catch(() => null);
      if (old === text) continue;
      await mkdir(dirname(p), { recursive: true });
      await writeFile(p, text);
      written.push(p);
    }
    this.pending.clear();
    this.confirmed.clear();
    return written;
  }
}
