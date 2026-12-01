/** The live view of a run in progress: what it is told and when. */
import { liveConfig, LiveView } from './browser/live.js';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { openAIRedact } from '../common/redact.js';
import {
  type RunBasics,
  type ModelCalls,
  type Evidence,
  type Verdicts,
  type RunReport,
} from '../engine/context.js';
import { type BrowserSession } from './browser-state.js';

export const startLiveView = (
  run: RunBasics & ModelCalls & Evidence & Verdicts & RunReport & BrowserSession,
) => {
  const lc = liveConfig();
  let costAt = 0,
    costUsd: number | null = null;
  if (lc)
    run.live = new LiveView({
      url: lc.url,
      token: lc.token,
      state: () => {
        let last: any;
        for (let i = run.trace.length - 1; i >= 0; i--)
          if (run.trace[i].op !== 'probe') {
            last = run.trace[i];
            break;
          }
        if (Date.now() - costAt > 2000) {
          costAt = Date.now();
          try {
            costUsd = Number(run.usage()?.knownCostUsd) || null;
          } catch {}
        }
        return {
          phase: 'test',
          step: run.trace.length,
          label: run.navigatingSince
            ? `Opening the start page (${Math.round((Date.now() - run.navigatingSince) / 1000)} s)`
            : (last?.intent?.description ?? last?.caption ?? null),
          url: run.page?.url() ?? '',
          calls: run.calls,
          actions: run.actions,
          costUsd,
          checks: {
            verified: [...run.checks.values()].filter((c) => c.status === 'verified').length,
            total: run.plan?.obligations?.length ?? 0,
          },
          captures: run.captures.length,
          elapsedMs: Date.now() - run.started,
          tabs: run.pages
            .filter((p) => !p.isClosed())
            .slice(0, 9)
            .map((p) => ({
              url: p.url(),
              title: (run.titles.get(p) ?? '').slice(0, 80),
              active: p === run.page,
            })),
        };
      },
      // Checks as the verifier settles them (verified now; anything else stays open until the report's verdict).
      // The screen right after each action (the screencast frame the live view shows), kept as step-shots/<id>.jpg.
      onStepFrame: (meta, jpeg) => {
        const t = run.trace.find((x) => x.id === meta.id);
        if (!t) return;
        const rel = 'step-shots/' + meta.id + '.jpg';
        t.afterFrame = rel;
        run.stepFrameWrites.push(
          mkdir(join(run.out, 'step-shots'), { recursive: true })
            .then(() => writeFile(join(run.out, rel), jpeg, { mode: 0o600 }))
            .catch(() => {
              t.afterFrame = undefined;
            }),
        );
      },
      checks: () =>
        (run.plan?.obligations ?? []).slice(0, 30).map((o: any) => {
          const c: any = run.checks.get(o.id);
          return {
            id: String(o.id),
            text: String(o.requirement ?? '').slice(0, 160),
            status: c?.status === 'verified' ? ('verified' as const) : ('open' as const),
            reason:
              c?.status === 'verified' && c.reason
                ? openAIRedact(String(c.reason)).slice(0, 200)
                : null,
          };
        }),
    });
};
