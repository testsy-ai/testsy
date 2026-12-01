/** run-mode policy for one site/request. The mode is decided at COMPILE time from the warm lock
 * (recommendMode: warm, guided or cold-only) — no trial warm runs. At run time the chosen mode runs once;
 * if it does not pass for a replay reason, the same QA is completed by a cold run, and after two
 * consecutive replay failures the site becomes cold-only (one flake does not demote a site).
 * A demonstrated application mismatch (assertion_failure) is the QA result: never retried in another mode.
 * Every attempted run stays on disk and in history. */
import type { WarmMode } from '../warm/core.js';
export type RunMode = 'cold' | 'warm' | 'guided';
export type SitePolicy = {
  version: 2;
  mode: WarmMode | 'unset';
  lock?: string;
  reason?: string;
  stats?: any;
  consecutiveReplayFailures: number;
  history: HistoryEntry[];
};
export type HistoryEntry = {
  at: string;
  stage: RunMode;
  out: string;
  status: string;
  category: string;
  error?: string | null;
  calls?: number;
  seconds?: number;
  costUsd?: number;
};
export type StageResult = { status: string; category: string; error?: string | null };
export const DEMOTE_AFTER = 2;

export function newPolicy(): SitePolicy {
  return { version: 2, mode: 'unset', consecutiveReplayFailures: 0, history: [] };
}
export function firstStage(p: SitePolicy): RunMode {
  if (!p.lock || p.mode === 'cold-only' || p.mode === 'unset') return 'cold';
  return p.mode;
}
/** Apply the compile-time decision. */
export function withCompiledMode(
  p: SitePolicy,
  lock: string,
  rec: { mode: WarmMode; reason: string; stats: any },
): SitePolicy {
  return {
    ...p,
    lock,
    mode: rec.mode,
    reason: rec.reason,
    stats: rec.stats,
    consecutiveReplayFailures: 0,
  };
}
export function afterStage(
  stage: RunMode,
  r: StageResult,
  p: SitePolicy,
): { next: RunMode | null; policy: SitePolicy; compileLock: boolean } {
  const passed = r.status === 'passed';
  if (r.category === 'assertion_failure' || r.category === 'intermittent_mismatch')
    return {
      next: null,
      policy: stage === 'cold' ? p : { ...p, consecutiveReplayFailures: 0 },
      compileLock: false,
    };
  // The replay found the site changed (lock_stale): not a replay failure — the lock is simply out of date. The QA is
  // completed cold now, and that cold run compiles the fresh lock (the stale one is dropped so compileLock fires).
  if (r.category === 'lock_stale')
    return {
      next: stage === 'cold' ? null : 'cold',
      policy: {
        ...p,
        lock: undefined,
        mode: 'unset',
        reason: 'lock abandoned: ' + String(r.error ?? '').slice(0, 160),
      },
      compileLock: false,
    };
  // A site-side block is not a replay failure: no demotion; a warm run that hit it is completed cold like any other.
  if (r.category === 'blocked_by_site' || r.category === 'tester_limitation')
    return { next: stage === 'cold' ? null : 'cold', policy: p, compileLock: false };
  if (stage === 'cold')
    return { next: null, policy: p, compileLock: passed && !p.lock && p.mode !== 'cold-only' };
  if (passed)
    return { next: null, policy: { ...p, consecutiveReplayFailures: 0 }, compileLock: false };
  const failures = p.consecutiveReplayFailures + 1;
  const demoted = failures >= DEMOTE_AFTER;
  return {
    next: 'cold',
    policy: {
      ...p,
      consecutiveReplayFailures: failures,
      ...(demoted
        ? {
            mode: 'cold-only' as const,
            reason: `${stage} replay failed ${failures} runs in a row (last: ${r.category}${r.error ? ': ' + String(r.error).slice(0, 160) : ''}); site is cold-only`,
          }
        : {}),
    },
    compileLock: false,
  };
}
