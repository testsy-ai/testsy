/** The usage ledger: reservations before a model call, settled cost after it, and the caps they are checked against. */
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, rmdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
export interface Charge {
  id: string;
  runId: string;
  model: string;
  purpose: string;
  reservedUsd: number;
  state: 'pending' | 'settled' | 'unknown';
  costUsd?: number;
  generationId?: string;
  promptTokens?: number;
  completionTokens?: number;
  durationMs?: number;
  createdAt: string;
  note?: string;
  carriedUnresolvedChargeIds?: string[];
}
interface LedgerData {
  version: 1;
  capUsd: number;
  entries: Charge[];
}
/** Concurrency is opt-in per Ledger instance. The default (maxInFlight 1, no lock wait) is the original
 * single-flight behaviour every existing caller relies on. An instance with maxInFlight > 1 lets several
 * of its paid calls be in flight at once; every pending call is still counted at its full reservation
 * against the run and total caps, an unresolved/unknown charge still pauses all new calls, and a
 * single-flight instance in another process still refuses while anything is pending. */
export interface LedgerOptions {
  maxInFlight?: number;
  lockWaitMs?: number;
}
export class Ledger {
  readonly maxInFlight: number;
  readonly lockWaitMs: number;
  constructor(
    readonly path: string,
    readonly capUsd: number,
    options: LedgerOptions = {},
  ) {
    this.maxInFlight = options.maxInFlight ?? 1;
    this.lockWaitMs = options.lockWaitMs ?? 0;
    if (!Number.isInteger(this.maxInFlight) || this.maxInFlight < 1 || this.maxInFlight > 8)
      throw new Error('Invalid ledger concurrency');
  }
  read(): LedgerData {
    if (!existsSync(this.path)) return { version: 1, capUsd: this.capUsd, entries: [] };
    const d = JSON.parse(readFileSync(this.path, 'utf8')) as LedgerData;
    if (d.version !== 1 || !Array.isArray(d.entries) || !Number.isFinite(d.capUsd) || d.capUsd <= 0)
      throw new Error('Invalid ledger; refusing paid calls.');
    for (const e of d.entries)
      if (
        (e.costUsd !== undefined && (!Number.isFinite(e.costUsd) || e.costUsd < 0)) ||
        !Number.isFinite(e.reservedUsd) ||
        e.reservedUsd < 0 ||
        !['pending', 'settled', 'unknown'].includes(e.state) ||
        (e.state === 'settled' && (!Number.isFinite(e.costUsd) || e.costUsd! < 0))
      )
        throw new Error('Invalid ledger charge; refusing paid calls.');
    return d;
  }
  private change<T>(fn: (d: LedgerData) => T): T {
    mkdirSync(dirname(this.path), { recursive: true });
    const lock = this.path + '.lock';
    // Concurrent instances wait briefly for the mutation lock (each critical section is a few ms);
    // single-flight instances keep the original fail-fast behaviour.
    const until = Date.now() + this.lockWaitMs;
    for (;;) {
      try {
        mkdirSync(lock);
        break;
      } catch {
        if (Date.now() >= until)
          throw new Error(
            'Ledger is locked; refusing concurrent mutation. Retry after the active operation ends.',
          );
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      }
    }
    try {
      const d = this.read();
      const result = fn(d);
      const tmp = this.path + '.' + randomUUID() + '.tmp';
      writeFileSync(tmp, JSON.stringify(d, null, 2), { mode: 0o600 });
      renameSync(tmp, this.path);
      return result;
    } finally {
      rmdirSync(lock);
    }
  }
  reserve(
    runId: string,
    model: string,
    purpose: string,
    reservedUsd: number,
    runCap: number,
    maxCalls: number,
    carriedUnresolvedChargeIds: readonly string[] = [],
  ) {
    if (
      !Number.isFinite(this.capUsd) ||
      this.capUsd <= 0 ||
      !Number.isFinite(runCap) ||
      runCap <= 0 ||
      !Number.isInteger(maxCalls) ||
      maxCalls < 1 ||
      !Number.isFinite(reservedUsd) ||
      reservedUsd <= 0
    )
      throw new Error('Invalid cost reservation');
    return this.change((d) => {
      const carried = new Set(carriedUnresolvedChargeIds);
      for (const id of carried) {
        const charge = d.entries.find((e) => e.id === id);
        if (
          !charge ||
          charge.state === 'pending' ||
          (charge.costUsd ?? 0) > charge.reservedUsd ||
          charge.note?.includes('exceeded')
        )
          throw Error('Invalid carried reservation authorization');
      }
      if (
        d.entries.some((e) => e.state === 'unknown' && !carried.has(e.id)) ||
        d.entries.filter((e) => e.state === 'pending').length >= this.maxInFlight
      )
        throw new Error('Unresolved or in-flight charge; paid calls paused until reconciliation.');
      const spent = d.entries.reduce(
        (a, e) =>
          a + (e.state === 'settled' ? e.costUsd! : Math.max(e.costUsd ?? 0, e.reservedUsd)),
        0,
      );
      const run = d.entries.filter((e) => e.runId === runId);
      if (run.length >= maxCalls) throw new Error('Run model-call limit reached');
      if (spent + reservedUsd > Math.min(this.capUsd, d.capUsd) + 1e-12)
        throw new Error('Total experiment budget would be exceeded');
      if (
        run.reduce(
          (a, e) =>
            a + (e.state === 'settled' ? e.costUsd! : Math.max(e.costUsd ?? 0, e.reservedUsd)),
          0,
        ) +
          reservedUsd >
        runCap + 1e-12
      )
        throw new Error('Run budget would be exceeded');
      const e: Charge = {
        id: randomUUID(),
        runId,
        model,
        purpose,
        reservedUsd,
        state: 'pending',
        createdAt: new Date().toISOString(),
        ...(carried.size ? { carriedUnresolvedChargeIds: [...carried] } : {}),
      };
      d.entries.push(e);
      return e.id;
    });
  }
  update(id: string, patch: Partial<Charge>) {
    this.change((d) => {
      const e = d.entries.find((e) => e.id === id);
      if (!e) throw new Error('Unknown charge');
      const next = { ...e, ...patch };
      if (
        (patch.id && patch.id !== e.id) ||
        (patch.runId && patch.runId !== e.runId) ||
        !['pending', 'unknown', 'settled'].includes(next.state) ||
        !Number.isFinite(next.reservedUsd) ||
        next.reservedUsd < 0 ||
        (next.costUsd !== undefined && (!Number.isFinite(next.costUsd) || next.costUsd < 0)) ||
        (next.state === 'settled' && next.costUsd === undefined)
      )
        throw Error('Invalid ledger update');
      Object.assign(e, patch);
    });
  }
  summary(runId?: string) {
    const d = this.read();
    const entries = d.entries.filter((e) => !runId || e.runId === runId);
    const known = entries.reduce((n, e) => n + (e.costUsd ?? 0), 0);
    return {
      calls: entries.length,
      knownCostUsd: known,
      unknownCharges: entries.filter((e) => e.state !== 'settled').length,
      reservedUsd: entries
        .filter((e) => e.state !== 'settled')
        .reduce((n, e) => n + e.reservedUsd, 0),
      promptTokens: entries.reduce((n, e) => n + (e.promptTokens ?? 0), 0),
      completionTokens: entries.reduce((n, e) => n + (e.completionTokens ?? 0), 0),
      entries,
    };
  }
}
