/** Verification: the independent check of each requirement against the evidence the run saved. */
// Derived from v10-audit.ts (2026-10-06). Keep in sync when V10 audit semantics change.
import { applyCorrections } from './capture-corrections.js';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { dependencyIds, dataDependencyIds } from '../protocol/plan.js';
import {
  reviewVisualResult,
  retrieveReviewEvidence,
  type ReviewArgs,
  type ReviewIssue,
  type ReviewResult,
  type Check,
} from './evidence.js';
import type { Ask } from '../model/ask.js';

export type AuditRound = ReviewResult & { assigned: string[]; repair: boolean };
/** Scope incidental UI warnings to immutable checkpoint evidence. Unknown links
 * and final/throughout constraints stay conservative; no semantic verdict is inferred.
 */
function checkpointWarnings(
  args: ReviewArgs,
  related: Set<string>,
  trace: any[],
  observations: Set<string>,
) {
  const actions = new Set(trace.map((t) => t.id));
  return (args.uiWarnings ?? []).filter((warning: any) => {
    const requirements = [
      ...(Array.isArray(warning.requirements) ? warning.requirements : []),
      ...(Array.isArray(warning.impact?.requirementIds) ? warning.impact.requirementIds : []),
    ];
    const actionIds = [warning.action, warning.impactSource?.action].filter(
      (id): id is string => typeof id === 'string',
    );
    const sourceIds = [warning.observation, warning.impactSource?.observation].filter(
      (id): id is string => typeof id === 'string',
    );
    if (!requirements.length && !actionIds.length && !sourceIds.length) return true;
    return (
      requirements.some((id) => related.has(id)) ||
      actionIds.some((id) => actions.has(id)) ||
      sourceIds.some((id) => observations.has(id))
    );
  });
}
/** Historical checkpoints survive unrelated navigation; current checks require unchanged state. A checkpoint's
 * fingerprint covers itself and its dependsOn chain (the values its verdict rests on), not its preconditions: a late
 * step citing an earlier checkpoint (2026-11-04 wikipedia: "start on the main page", evidenced last by the actor) would
 * otherwise re-judge every requirement downstream of it. The review call itself still carries the full dependency evidence. */
async function fingerprint(
  args: ReviewArgs,
  id: string,
  imageHash: (path: string) => Promise<string>,
) {
  const obligation = args.plan.obligations.find((o) => o.id === id)!,
    related =
      obligation.phase === 'checkpoint'
        ? dataDependencyIds(args.plan, [id])
        : dependencyIds(args.plan, [id]);
  const captures = args.captures.filter(
    (c) => c.requirements.some((r) => related.has(r)) || args.evidenceIds?.includes(c.observation),
  );
  const trace = args.trace
    .filter(
      (t, i) =>
        i === 0 ||
        obligation.phase === 'throughout' ||
        t.requirements?.some((r: string) => related.has(r)),
    )
    .map(({ effect, effectHistory, motion, metadata, at, ...t }) => t);
  const observations = new Set([
    ...(args.evidenceIds ?? []),
    ...captures.map((c) => c.observation),
    ...trace.flatMap((t) => [t.before, t.after]).filter(Boolean),
  ]);
  const evidenceImages = await Promise.all(
    args.views
      .filter((v) => observations.has(v.id))
      .map(async (v) => ({
        id: v.id,
        url: v.url,
        tab: v.tab,
        image: await imageHash(v.screenshot),
      })),
  );
  const current =
    obligation.phase === 'checkpoint'
      ? undefined
      : {
          revision: args.current.revision,
          url: args.current.url,
          tab: args.current.tab,
          image: await imageHash(args.current.screenshot),
        };
  const uiWarnings =
    obligation.phase === 'checkpoint'
      ? checkpointWarnings(args, related, trace, observations)
      : (args.uiWarnings ?? []);
  // A review question schedules work; it does not change the original evidence.
  // Callers force a disputed ID fresh by removing its accepted check.
  return createHash('sha256')
    .update(
      JSON.stringify({
        uiWarnings,
        scenario: args.scenario,
        requirements: args.plan.obligations.filter((o) => related.has(o.id)),
        captures,
        trace,
        evidenceImages,
        current,
        files: args.files ?? [],
      }),
    )
    .digest('hex');
}

/** copy of V10Audit with a configurable batch size. V10's file is untouched; DOM-read captures are short, so
 * eight obligations per verifier call keep the input well under the vision-era budget. Logic otherwise identical. */
export class RunAudit {
  private fingerprints = new Map<string, string>();
  private support = new Map<string, string[]>();
  private recoveryAttempts = new Set<string>();
  constructor(
    readonly checks: Map<string, Check>,
    readonly batchSize = 8,
  ) {}
  async run(
    args: ReviewArgs,
    ask: Ask,
    onRound: (round: AuditRound) => Promise<void> = async () => {},
  ) {
    // Run-owned screenshots are immutable during this audit. Share reads across
    // requirements/reconsideration, but rebuild the cache on every later audit.
    const imageHashes = new Map<string, Promise<string>>();
    const imageHash = (path: string) => {
      let hash = imageHashes.get(path);
      if (!hash) {
        hash = readFile(path).then((bytes) => createHash('sha256').update(bytes).digest('hex'));
        imageHashes.set(path, hash);
      }
      return hash;
    };
    const review = async (reviewArgs: ReviewArgs) => {
      const sources = new Map<string, string>();
      const result = await reviewVisualResult(
        reviewArgs,
        async (prompt, input, purpose, images) => {
          if (purpose === 'verify') {
            for (const source of input.sourceScreenshots ?? [])
              sources.set(source.id, source.derivedFrom ?? source.id);
            for (const capture of input.captures ?? [])
              sources.set(capture.id, capture.observation);
          }
          return ask(prompt, input, purpose, images);
        },
      );
      return {
        result,
        support: (check: Check) => [
          ...new Set(
            check.sources
              .map((id) => sources.get(id))
              .filter((id): id is string => !!id && args.views.some((v) => v.id === id)),
          ),
        ],
      };
    };
    const acceptCorrections = (result: ReviewResult) => {
      const changed = applyCorrections(args.captures, result.corrections ?? []);
      if (!changed.length) return;
      // Preserve conservative dependency invalidation, including checks outside this batch.
      for (const obligation of args.plan.obligations) {
        const related = dependencyIds(args.plan, [obligation.id]);
        if (changed.some((c) => c.requirements.some((id) => related.has(id)))) {
          this.checks.delete(obligation.id);
          this.fingerprints.delete(obligation.id);
          const reusedIndex = reused.indexOf(obligation.id);
          if (reusedIndex >= 0) reused.splice(reusedIndex, 1);
        }
      }
    };
    const ids = [...new Set(args.ids)],
      keys = new Map<string, string>(),
      pending: string[] = [],
      reused: string[] = [],
      issues: ReviewIssue[] = [];
    if ([...this.checks.values()].some((c) => c.status === 'mismatch')) return { reused, issues };
    for (const id of ids) {
      const key = await fingerprint({ ...args, evidenceIds: this.support.get(id) }, id, imageHash);
      keys.set(id, key);
      if (this.checks.get(id)?.status === 'verified' && this.fingerprints.get(id) === key)
        reused.push(id);
      else {
        this.checks.delete(id);
        this.fingerprints.delete(id);
        pending.push(id);
      }
    }
    for (let i = 0; i < pending.length; i += this.batchSize) {
      let assigned = pending.slice(i, i + this.batchSize),
        repairIssues: ReviewIssue[] | undefined;
      for (let attempt = 0; attempt < 2; attempt++) {
        // Transport/accounting errors propagate, never blindly retry an ambiguous paid call.
        const reviewedRound = await review({ ...args, ids: assigned, repairIssues }),
          result = reviewedRound.result;
        acceptCorrections(result);
        for (const c of result.checks) {
          if (c.status === 'verified') this.support.set(c.id, reviewedRound.support(c));
          const key = await fingerprint(
            { ...args, evidenceIds: this.support.get(c.id) },
            c.id,
            imageHash,
          );
          keys.set(c.id, key);
          if (c.status !== 'mismatch') {
            this.checks.set(c.id, c);
            if (c.status === 'verified') this.fingerprints.set(c.id, key);
          }
        }
        await onRound({ ...result, assigned, repair: attempt > 0 });
        for (const c of result.checks) {
          const recoveryKey = c.id + ':' + keys.get(c.id);
          const related = dependencyIds(args.plan, [c.id]);
          const alternateEvidence =
            !!args.evidenceDir ||
            args.views.length > 8 ||
            args.captures.some((capture) => !capture.requirements.some((id) => related.has(id)));
          const recover =
            c.status === 'mismatch' ||
            (['missing', 'agent_error'].includes(c.status) &&
              alternateEvidence &&
              !this.recoveryAttempts.has(recoveryKey));
          if (!recover) continue;
          this.recoveryAttempts.add(recoveryKey);
          const scoped = { ...args, ids: [c.id] };
          const evidenceIds =
            args.views.length > 8
              ? await retrieveReviewEvidence(scoped, c, ask)
              : args.views.map((v) => v.id);
          const reconsideration = await review({ ...scoped, evidenceIds, previousConclusion: c }),
            reviewed = reconsideration.result;
          acceptCorrections(reviewed);
          await onRound({ ...reviewed, assigned: [c.id], repair: true });
          // Invalid reconsideration is an engine error, never a license to publish
          // either the tentative mismatch or a fabricated pass. Original rounds stay saved.
          issues.push(...reviewed.issues);
          const final = reviewed.checks.find((check) => check.id === c.id);
          if (final) {
            this.checks.set(c.id, final);
            this.support.set(c.id, reconsideration.support(final));
            const key = await fingerprint(
              { ...args, evidenceIds: this.support.get(c.id) },
              c.id,
              imageHash,
            );
            keys.set(c.id, key);
            // Broader inspected support is now part of this same recovery attempt.
            // Its addition alone must not unlock an identical recovery next time.
            this.recoveryAttempts.add(c.id + ':' + key);
            if (final.status === 'verified') this.fingerprints.set(c.id, key);
            if (final.status === 'mismatch')
              return { reused, issues: [...issues, ...result.issues] };
          } else this.checks.delete(c.id);
        }
        if (!result.issues.length) break;
        if (attempt === 1) {
          issues.push(...result.issues);
          break;
        }
        repairIssues = result.issues;
        assigned = repairIssues.map((i) => i.id);
      }
    }
    return { reused, issues };
  }
}
