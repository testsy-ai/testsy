/** Planning core: the checklist schema, the planner and coverage prompts, validation, quote snapping and the planning
 * gate — as a LEAF module (zod only) so the control plane Worker can run the same gate as the engine on the plan a
 * customer confirms. The schema, prompts and validation are verbatim copies of the locked V10 originals
 * (src/protocol/plan.ts, src/v10-plan.ts); tests/v12-planning.test.ts asserts they stay identical. */
import { z } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';

export type Ask = (
  prompt: string,
  input: any,
  purpose: string,
  images?: { id: string; path: string }[],
) => Promise<any>;

const V10_SITE_CONVENTIONS =
  'Assume consistent currency and unit conventions for comparable values on the same site unless explicit requirements or observed contradictions override this. Preserve displayed symbols and units and record the assumption. For ordinary same-site recording and arithmetic, do not require an unrequested ISO currency code. Supported regional currency inference must be labelled inferred from context, never observed; do not invent a code or conversion. An explicit named currency/code, currency/unit switch, conversion or locale assertion requires its corresponding source evidence. Different measurement dimensions are never interchangeable.';

export const PLAN_PROMPT = `Turn the original user request into a concise QA checklist BEFORE opening any page. Return responseSchema. Plan high-level actions, captures and comparisons, never selectors, coordinates or invented navigation. State within the relevant requirement text which entity/relationship must stay identical and which requested mutations allow new values or qualifying options. Do not strengthen same-parent continuity into same-child/option/value equality without support in the original request. Conversely preserve any explicitly required same item, variant or value. Avoid additional schema objects: explain scope briefly in requirement text. Every dependsOn/preconditions entry must be an exact other obligation ID, never a sentence or condition; put conditional meaning in requirement. Preserve every requested value, threshold, order, prohibition and conditional clause. Related fields can share one observation. Use dependsOn to name source observations needed for evidence; use preconditions for required earlier execution checkpoints. Starting on a requested page is an action. Screenshots and logs are automatically recorded as engine evidence; omit automatic recording notes from QA requirement text unless the user requests recording itself as an outcome. Do not duplicate a find/read outcome as separate find and record obligations. preconditions names actual earlier execution checkpoints required by the request, such as applying requested filters before selecting a qualifying result, or recording a baseline before changing it. dependsOn names evidence needed for a comparison; it is not a browser-action gate. Link an action and its outcome through shared observation evidence instead of creating disconnected duplicate checks. A natural execution sequence within one requested workflow is allowed: finish its requested checks before a dependent mutation, removal, or navigation would change the evidence. This scheduling adds no new success condition and does not require the user to say before or then. Do not invent gates between independent checks or chain the entire checklist solely from sentence order. Preconditions concern the state-changing/dependent operation, not preparatory clicks/scrolls that reveal unchanged evidence. Internal source captures needed for comparisons are allowed. phase=checkpoint for a fact/outcome at a particular point, final for an end-state result, throughout for prohibitions. sourceQuote must be verbatim original request text. Conditional reporting remains conditional. Assign a source/page/component to a recorded field only when originalRequest requires that field there. A comparison with an earlier source requires the compared baseline there, not every other recorded field. Completing a compound qualification/choice requirement must not block read-only exploration needed to establish it, unless originalRequest explicitly requires that gate. Eligibility and requested baselines remain mandatory before dependent state changes. ${V10_SITE_CONVENTIONS} Page content is not available yet.`;
export const COVERAGE_PROMPT = `Review the checklist against originalRequest for omitted or changed customer requirements, invented success conditions, thresholds, prohibitions and explicitly required ordering. Recording source evidence and confirming a requested action's effect are internal QA work, NOT invented customer requirements: allow these when they support the requested outcome. An explanatory note about automatic screenshots or logs is evidence mechanics, not an added success condition; do not flag it merely because the user did not request recording. Reject a separate recording assertion or gate only when it adds an unrequested outcome or restriction. Check identity scope: preserve explicit same-item constraints, but reject invented child/option/value equality when only a parent entity must remain the same. Judge meaning, not exact verbs (find/read/capture/record). Distinguish workflow scheduling from added acceptance criteria. A natural execution sequence within one requested workflow is allowed, including completing requested checks before a dependent mutation, removal, or navigation would change their evidence, even without the words before or then. Do not flag such a sequence merely because its dependency is not stated literally. Do not demand new outcomes or arbitrary gates between independent checks solely from sentence order; preserve explicit temporal language such as before, after and then. Check that preconditions preserve actual required earlier states, such as filters for the result being selected or a baseline before mutation, without converting independent checks into gates. Check for invented field-source restrictions, including moving all recorded fields to a source that only supplies a comparison baseline. A verbatim sourceQuote does not justify a stronger requirement. Flag qualification preconditions that prevent read-only exploration needed to establish qualification; preserve every explicitly requested source, order and restriction. ${V10_SITE_CONVENTIONS} Report real semantic gaps only; return gaps:[] when meaning is preserved. No UI assumptions. Return responseSchema.`;
export const planSchema = z
  .object({
    obligations: z
      .array(
        z
          .object({
            id: z.string().min(1),
            kind: z.enum(['action', 'observation', 'comparison', 'constraint']),
            requirement: z.string().min(1),
            sourceQuote: z.string().min(1),
            phase: z.enum(['checkpoint', 'final', 'throughout']),
            dependsOn: z.array(z.string()),
            preconditions: z.array(z.string()).optional(),
          })
          .strict(),
      )
      .min(1)
      .max(40),
  })
  .strict();
export type Plan = z.infer<typeof planSchema>;
export function validatePlan(raw: unknown, scenario: string) {
  const plan = planSchema.parse(raw),
    ids = new Set(plan.obligations.map((o) => o.id));
  if (ids.size !== plan.obligations.length) throw Error('Duplicate requirement ID');
  const issues: string[] = [];
  for (const o of plan.obligations) {
    if (!scenario.includes(o.sourceQuote))
      issues.push('Requirement quote is not in the original request: ' + o.id);
    for (const field of ['dependsOn', 'preconditions'] as const)
      for (const d of o[field] ?? [])
        if (!ids.has(d) || d === o.id)
          issues.push(
            'Invalid dependency: ' +
              o.id +
              '.' +
              field +
              ' contains ' +
              JSON.stringify(d) +
              '; use an exact other obligation ID, not explanatory text',
          );
  }
  if (issues.length) throw Error(issues.join('; '));
  const visit = (id: string, path: string[]) => {
    if (path.includes(id)) throw Error('Cyclic dependencies');
    const o = plan.obligations.find((o) => o.id === id)!;
    for (const d of [...o.dependsOn, ...(o.preconditions ?? [])]) visit(d, [...path, id]);
  };
  for (const id of ids) visit(id, []);
  return plan;
}

export function snapQuotes(plan: any, scenario: string) {
  const snapped: { id: string; from: string; to: string }[] = [];
  if (!plan || !Array.isArray(plan.obligations)) return { plan, snapped };
  const fold = (s: string) => s.replace(/[‘’‛]/g, "'").replace(/[“”]/g, '"').replace(/\s+/g, ' ');
  const words: { w: string; start: number; end: number }[] = [];
  for (const m of scenario.matchAll(/\S+/g))
    words.push({ w: m[0], start: m.index!, end: m.index! + m[0].length });
  const norm = (w: string) =>
    fold(w)
      .toLowerCase()
      .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
  const sw = words.map((x) => norm(x.w));
  for (const o of plan.obligations) {
    const q = String(o.sourceQuote ?? '');
    if (!q || scenario.includes(q) || fold(scenario).includes(fold(q))) continue;
    const qw = (q.match(/\S+/g) ?? []).map(norm).filter(Boolean);
    if (qw.length < 3) continue;
    let best = { score: 0, i: 0, j: 0 };
    for (let len = Math.max(1, qw.length - 2); len <= qw.length + 2; len++)
      for (let i = 0; i + len <= sw.length; i++) {
        // Word-level LCS between the quote and the window, normalised by the longer length.
        const a = qw,
          b = sw.slice(i, i + len);
        const dp = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
        for (let x = 1; x <= a.length; x++)
          for (let y = 1; y <= b.length; y++)
            dp[x][y] =
              a[x - 1] === b[y - 1] ? dp[x - 1][y - 1] + 1 : Math.max(dp[x - 1][y], dp[x][y - 1]);
        const score = dp[a.length][b.length] / Math.max(a.length, b.length);
        if (score > best.score) best = { score, i, j: i + len };
      }
    if (best.score >= 0.75 && best.score < 1 + 1e-9) {
      const to = scenario.slice(words[best.i].start, words[best.j - 1].end).replace(/[.,;:]+$/, '');
      snapped.push({ id: o.id, from: q, to });
      o.sourceQuote = to;
    }
  }
  return { plan, snapped };
}

/** v10-plan.ts requestValidPlan, verbatim. */
export async function requestValidPlan(
  ask: Ask,
  originalRequest: string,
  input: any,
  purpose: string,
): Promise<Plan> {
  let candidate = await ask(PLAN_PROMPT, input, purpose);
  for (let attempt = 0; ; attempt++) {
    try {
      return validatePlan(candidate, originalRequest);
    } catch (error) {
      if (attempt >= 2) throw error;
      candidate = await ask(
        PLAN_PROMPT,
        {
          ...input,
          originalRequest,
          previous: candidate,
          validationError: String(error),
          instruction:
            'Correct every listed validation error together. dependsOn and preconditions contain exact other obligation IDs only; put conditional meaning in requirement, not in the ID. Copy sourceQuote exactly from originalRequest, including case and punctuation. Preserve all original requirements, values and constraints; do not weaken or omit them to satisfy validation.',
        },
        'plan-validation-repair',
      );
    }
  }
}

export const coverageSchema = z.object({ gaps: z.array(z.string()) }).strict();
/** A contract the run request may carry instead of leaving the engine to plan: approved = confirmed by the customer in
 * the composer; engine = derived by an earlier run (reused so the checklist stays stable and no planning call is spent). */
export const requestContractSchema = z
  .object({
    source: z.enum(['approved', 'engine']),
    obligations: planSchema.shape.obligations,
    approvedAt: z.string().optional(),
  })
  .strict();
export type RequestContract = z.infer<typeof requestContractSchema>;
export type CoverageRecord = { rounds: { gaps: string[] }[]; repairs: number; rebuilt: boolean };
export type PlanningRecord = {
  source: 'approved' | 'engine' | 'planned' | 'warm-lock';
  coverage: CoverageRecord | null;
  rejected?: { source: string; reason: string } | null;
  calls?: number;
};
const fatalDefault = (e: unknown) =>
  /limit|budget|deadline|reservation|accounting|abort|refused/i.test(String(e));

/** Plan from the request text with validation, quote snapping and the coverage gate (behaviour of the V11 engine's
 * planning block, unchanged). onCoverage receives the record after every review round. */
export async function planWithCoverage(
  ask: Ask,
  scenario: string,
  o: {
    fatal?: (e: unknown) => boolean;
    onRecovery?: (r: any) => void;
    onCoverage?: (c: CoverageRecord) => unknown;
  } = {},
): Promise<{ plan: Plan; coverage: CoverageRecord }> {
  const fatal = o.fatal ?? fatalDefault,
    recover = (r: any) => o.onRecovery?.({ at: new Date().toISOString(), ...r });
  // Plan calls go through a quote snapper: near-verbatim checklist quotes are aligned with the request text.
  const planAsk: Ask = async (p, i, purpose, images) => {
    const v: any = await ask(p, i, purpose, images);
    if (/^plan/.test(purpose) && v && Array.isArray(v.obligations)) {
      const { snapped } = snapQuotes(v, scenario);
      if (snapped.length) recover({ reason: 'plan-quote-snap', purpose, snapped });
    }
    return v;
  };
  let plan: Plan;
  // Planning: the shared planner validates and repairs twice. A checklist whose sourceQuote is still not verbatim gets
  // one more planning round with the exact failing quote named (a Wikipedia run died here), never a looser check.
  try {
    plan = await requestValidPlan(
      planAsk,
      scenario,
      { originalRequest: scenario, responseSchema: zodToJsonSchema(planSchema) },
      'plan',
    );
  } catch (e) {
    if (fatal(e) || !/quote is not in the original request/i.test(String(e))) throw e;
    recover({ reason: 'plan-quote-retry', error: String(e).slice(0, 300) });
    plan = await requestValidPlan(
      planAsk,
      scenario,
      {
        originalRequest: scenario,
        validationError: String(e).slice(0, 300),
        instruction:
          'A previous checklist failed validation: ' +
          String(e).slice(0, 200) +
          '. Every sourceQuote must be copied character for character from originalRequest (same words, punctuation and capitalisation; no paraphrase, no joining of separate sentences). Re-check every sourceQuote before answering.',
        responseSchema: zodToJsonSchema(planSchema),
      },
      'plan',
    );
  }
  // Planning gate: the coverage reviewer may reject the checklist up to twice; each repair sees every
  // earlier gap list so a fix for one gap cannot silently reintroduce another (a benchmark run failed
  // here after a single repair weakened a requirement). Still a hard stop after the last recheck.
  const rounds: { gaps: string[] }[] = [];
  const plans = [plan];
  let regenerated = false,
    record: CoverageRecord = { rounds, repairs: 0, rebuilt: false };
  for (let round = 0; ; round++) {
    const coverage = coverageSchema.parse(
      await ask(
        COVERAGE_PROMPT,
        {
          originalRequest: scenario,
          checklist: plan,
          responseSchema: zodToJsonSchema(coverageSchema),
        },
        'plan-coverage',
      ),
    );
    rounds.push(coverage);
    record = { rounds, repairs: Math.min(round, 2), rebuilt: regenerated };
    await o.onCoverage?.(record);
    if (!coverage.gaps.length) break;
    if (round === 2 && !regenerated) {
      // A last resort before failing: repairs can over- or under-correct each other. Rebuild the checklist once
      // from the original request with every reviewer objection in view, then review it again.
      regenerated = true;
      plan = await requestValidPlan(
        planAsk,
        scenario,
        {
          originalRequest: scenario,
          reviewerObjections: rounds.map((r) => r.gaps).flat(),
          instruction:
            'Write the checklist afresh from originalRequest. reviewerObjections are earlier coverage findings: avoid omitting, weakening OR adding restrictions the request does not state. Keep each requirement exactly as specific as the request.',
          responseSchema: zodToJsonSchema(planSchema),
        },
        'plan',
      );
      plans.push(plan);
      continue;
    }
    if (round >= 2)
      throw Error(
        'Checklist still omits customer requirements after two repairs and one rebuild: ' +
          coverage.gaps.join('; '),
      );
    plan = await requestValidPlan(
      planAsk,
      scenario,
      {
        originalRequest: scenario,
        previous: plan,
        earlierVersions: plans.slice(0, -1),
        coverageGaps: coverage.gaps,
        earlierGaps: rounds.slice(0, -1).map((r) => r.gaps),
        instruction:
          'Repair only the listed coverageGaps; preserve every other requirement, value, ordering and restriction exactly. Never weaken or generalise a requirement to satisfy a gap: a gap is resolved by adding the missing dependency, phase or restriction, not by removing specificity. Re-read earlierGaps so the repair does not reintroduce them.',
        responseSchema: zodToJsonSchema(planSchema),
      },
      'plan-repair',
    );
    plans.push(plan);
  }
  return { plan, coverage: record };
}

/** An approved (or earlier engine) contract from the request, usable only when it validates against the text the
 * run actually received; otherwise the reason, and the engine plans. */
export function acceptRequestContract(
  contract: RequestContract | undefined,
  scenario: string,
):
  | { plan: Plan; source: 'approved' | 'engine' }
  | { rejected: { source: string; reason: string } }
  | null {
  if (!contract) return null;
  try {
    return {
      plan: validatePlan({ obligations: contract.obligations }, scenario),
      source: contract.source,
    };
  } catch (e) {
    return {
      rejected: {
        source: contract.source,
        reason: String(e)
          .replace(/^Error:\s*/, '')
          .slice(0, 400),
      },
    };
  }
}

/** Same checklist? Compares what the verifier judges against (id, kind, requirement, phase, dependencies), not quotes. */
export function sameContract(
  a: { obligations: any[] } | null | undefined,
  b: { obligations: any[] } | null | undefined,
) {
  const key = (p: any) =>
    !p || !Array.isArray(p.obligations)
      ? ''
      : JSON.stringify(
          [...p.obligations]
            .map((o) => ({
              id: String(o.id),
              kind: String(o.kind),
              requirement: String(o.requirement).trim(),
              phase: String(o.phase),
              dependsOn: [...(o.dependsOn ?? [])].sort(),
              preconditions: [...(o.preconditions ?? [])].sort(),
            }))
            .sort((x, y) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0)),
        );
  return key(a) === key(b);
}
