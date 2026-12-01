/** Building the QA report from a run's result, steps and evidence (its shape is in src/report/types.ts). */
import {
  QA_REPORT_SCHEMA,
  type Verdict,
  type Shot,
  type PctBox,
  type EvidenceRef,
  type ReportRequirement,
  type ReportCapture,
  type ReportStep,
  type QaReport,
  type ReportLogs,
  type ReportInputs,
} from './types.js';
export {
  QA_REPORT_SCHEMA,
  type Verdict,
  type Platform,
  REPORT_FILE,
  isReportFile,
  type Shot,
  type PctBox,
  type EvidenceRef,
  type ReportRequirement,
  type ReportCapture,
  type ReportStep,
  type ReportUiWarning,
  type QaReport,
  type ReportLogs,
  type ReportInputs,
} from './types.js';
const basename = (p: string) => p.split(/[\\/]/).pop() ?? p;
export type Box = { x: number; y: number; width: number; height: number };
/** A web run's site log (result.siteLog) as report logs (pure). */
export function siteLogOf(s: any): ReportLogs | null {
  if (!s || typeof s !== 'object') return null;
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const consoleLines = (Array.isArray(s.console) ? s.console : []).slice(0, 300).map((e: any) => ({
    at: n(e.at),
    level: str(e.level).slice(0, 12),
    text: str(e.text).slice(0, 1000),
    url: e.url ? str(e.url).slice(0, 400) : null,
  }));
  const network = (Array.isArray(s.network) ? s.network : []).slice(0, 300).map((e: any) => ({
    at: n(e.at),
    method: str(e.method).slice(0, 10),
    url: str(e.url).slice(0, 400),
    status: n(e.status),
    error: e.error ? str(e.error).slice(0, 200) : null,
  }));
  return consoleLines.length || network.length
    ? { console: consoleLines, network, device: [] }
    : null;
}

export function verdictOf(status: string, category: string): Verdict {
  if (status === 'passed') return 'passed';
  if (category === 'assertion_failure') return 'failed';
  if (category === 'blocked_by_site' || category === 'tester_limitation') return 'blocked';
  if (category === 'engine_failure') return 'error';
  return 'inconclusive';
}
const outcomeOf = (s?: string): 'pass' | 'fail' | 'open' =>
  s === 'verified'
    ? 'pass'
    : s === 'mismatch' || s === 'failed' || s === 'contradicted'
      ? 'fail'
      : 'open';
const pct = (n: number, d: number) => Math.round((10000 * n) / Math.max(1, d)) / 100;
const pctBox = (b: Box | undefined | null, w: number, h: number, ox = 0, oy = 0): PctBox | null =>
  b && [b.x, b.y, b.width, b.height].every(Number.isFinite)
    ? {
        left: pct(b.x - ox, w),
        top: pct(b.y - oy, h),
        width: pct(b.width, w),
        height: pct(b.height, h),
      }
    : null;
const str = (v: unknown) => (v == null ? '' : String(v));

export function buildQaReport({
  result,
  trace,
  views,
  captures,
  observations,
  review,
  heals = [],
}: ReportInputs): QaReport {
  const viewById = new Map(views.map((v) => [v.id, v]));
  const shot = (id?: string | null): Shot | null => {
    const v = id ? viewById.get(id) : null;
    return v
      ? { path: basename(v.screenshot), width: v.width, height: v.height, viewId: v.id, url: v.url }
      : null;
  };
  const checks: any[] = result.audit?.checks ?? [];
  const captureIds = new Set(captures.map((c) => c.id));
  const stepIds = new Set(trace.map((t) => t.id));
  const evidence = (src: string): EvidenceRef => {
    const region = /^s\d+-region-(c\d+)$/.exec(src);
    if (region && captureIds.has(region[1]))
      return { ref: src, kind: 'capture', label: region[1], anchor: `cap-${region[1]}` };
    if (captureIds.has(src)) return { ref: src, kind: 'capture', label: src, anchor: `cap-${src}` };
    if (stepIds.has(src)) return { ref: src, kind: 'step', label: src, anchor: `step-${src}` };
    const v = viewById.get(src);
    if (v) return { ref: src, kind: 'screenshot', label: src, path: basename(v.screenshot) };
    if (/^p\d+$/.test(src)) return { ref: src, kind: 'probe', label: src };
    return { ref: src, kind: 'other', label: src };
  };
  const requirements: ReportRequirement[] = (result.contract?.obligations ?? []).map((o: any) => {
    const c = checks.find((x) => x.id === o.id);
    return {
      id: o.id,
      kind: str(o.kind),
      requirement: str(o.requirement),
      status: c?.status ?? 'unchecked',
      outcome: outcomeOf(c?.status),
      reason: str(c?.reason),
      evidence: (c?.sources ?? []).map(evidence),
    };
  });
  const reportCaptures: ReportCapture[] = captures.map((c) => {
    const s = shot(c.observation);
    return {
      id: c.id,
      name: str(c.name),
      requirements: c.requirements ?? [],
      subject: str(c.subject),
      property: str(c.property),
      value: str(c.value),
      readBy: c.facts?.readBy === 'model-vision-transcription' ? 'screenshot' : 'page-text',
      url: str(c.url),
      shot: s,
      region: s ? pctBox(c.bbox, s.width, s.height) : null,
    };
  });
  const steps: ReportStep[] = trace.map((t, index) => {
    // "After": the live view's frame taken right after this action when there is one (precise even inside a batch of
    // actions, where the next observation comes only after the last of them), else the next observation.
    const before = shot(t.before),
      after: Shot | null =
        typeof t.afterFrame === 'string' && /^step-shots\/[\w.-]+\.jpg$/.test(t.afterFrame)
          ? { path: t.afterFrame, width: 0, height: 0, viewId: '' }
          : shot(t.after),
      m = t.metadata;
    const marker =
      before && t.status !== 'failed' && Number.isFinite(m?.click_x) && Number.isFinite(m?.click_y)
        ? { left: pct(m.click_x, before.width), top: pct(m.click_y, before.height) }
        : null;
    const f = t.focus;
    const r = t.receipt;
    return {
      id: t.id,
      index,
      status: str(t.status),
      kind: str(t.action?.type ?? t.op),
      label: str(t.intent?.description ?? t.caption ?? t.op),
      detail: t.intent?.expectedEffect ? str(t.intent.expectedEffect) : null,
      requirements: t.requirements ?? [],
      url: t.url ?? r?.urlBefore ?? null,
      action: t.action ?? { op: t.op, url: t.url },
      targetCheck: t.preClick
        ? {
            status: str(t.preClick.status),
            observed: str(t.preClick.observedTarget),
            fullScreen: !!t.preClick.initialReview,
          }
        : null,
      effect: t.effect
        ? { assessment: str(t.effect.assessment), evidence: str(t.effect.evidence) }
        : null,
      receipt: r
        ? {
            dispatched: r.dispatched,
            navigated: r.navigated,
            urlAfter: r.urlAfter,
            error: r.error,
            hint: r.hint,
            elementAfter: r.elementAfter
              ? {
                  text: r.elementAfter.text,
                  value: r.elementAfter.value,
                  visible: r.elementAfter.visible,
                }
              : undefined,
          }
        : null,
      before: before ? { ...before, marker } : null,
      after,
      focus: f?.path
        ? {
            path: f.path,
            box:
              f.box && f.clip
                ? pctBox(f.box, f.clip.width, f.clip.height, f.clip.x, f.clip.y)
                : null,
          }
        : null,
      warmStep: t.warm?.step ?? null,
      at: t.at ?? null,
    };
  });
  const ws: any[] = result.uiWarnings ?? [];
  const w = result.warm;
  const total = requirements.length,
    verified = requirements.filter((r) => r.outcome === 'pass').length,
    failed = requirements.filter((r) => r.outcome === 'fail').length;
  const verdict = verdictOf(str(result.status), str(result.category));
  const headline =
    verdict === 'passed'
      ? `All ${total} requirements verified`
      : verdict === 'failed'
        ? `Application mismatch${result.error ? ': ' + str(result.error) : ''}`
        : verdict === 'blocked'
          ? `Blocked by the site${result.error ? ': ' + str(result.error).replace(/^\[[^\]]+\]\s*/, '') : ''}`
          : verdict === 'error'
            ? `Engine error${result.error ? ': ' + str(result.error) : ''}`
            : `Not enough evidence for a verdict (${verified}/${total} verified)${result.error ? ': ' + str(result.error) : ''}`;
  const req = result.request ?? {};
  const { url: _u, scenario: _s, ...options } = req;
  return {
    schema: QA_REPORT_SCHEMA,
    generatedAt: new Date().toISOString(),
    engine: {
      name: 'v12',
      mode: result.mode === 'warm' ? 'warm' : 'cold',
      runId: result.runId ?? null,
    },
    verdict,
    status: str(result.status),
    category: str(result.category),
    headline: headline.slice(0, 600),
    error: result.error ? str(result.error) : null,
    // How the browser reached the site: direct from the runner, or through the static proxy when the site refused datacentre traffic.
    egress: result.egress
      ? {
          mode: result.egress.mode === 'proxy' ? 'proxy' : 'direct',
          reason: str(result.egress.reason),
          exit: result.egress.exit ? str(result.egress.exit) : null,
        }
      : null,
    planning: result.planning
      ? {
          source: str(result.planning.source),
          rejected: result.planning.rejected
            ? {
                source: str(result.planning.rejected.source),
                reason: str(result.planning.rejected.reason),
              }
            : null,
          coverageRounds: result.planning.coverage?.rounds?.length ?? null,
        }
      : null,
    request: {
      platform: 'web',
      url: str(req.url),
      app: null,
      scenario: str(req.scenario),
      device: result.device
        ? {
            name: str(result.device.name),
            width: result.device.width,
            height: result.device.height,
            touch: !!result.device.touch,
          }
        : null,
      options,
    },
    metrics: {
      durationMs: Number(result.executionMs) || 0,
      modelCalls: result.calls ?? result.usage?.calls ?? null,
      browserActions: result.actions ?? null,
      costUsd: result.usage?.knownCostUsd ?? result.usage?.costUsd ?? null,
      costBasis: result.usage?.basis ?? null,
      observations: result.observationSummary?.observations ?? null,
      screenshotsToModel: result.observationSummary?.screenshotsToModel ?? null,
      finds: result.observationSummary?.finds ?? null,
      requirements: { total, verified, failed, open: total - verified - failed },
    },
    media: {
      reviewVideo:
        review?.status === 'available'
          ? {
              path: str(review.path ?? 'customer/review.mp4'),
              durationSec: Number(review.duration) || 0,
            }
          : null,
      reviewUnavailable: review && review.status !== 'available' ? str(review.reason) : null,
      rawVideos: (result.videos ?? []).map((v: string) => `video/${v}`),
    },
    requirements,
    captures: reportCaptures,
    steps,
    uiWarnings: {
      enabled: !!result.ui?.enabled,
      statesChecked: result.ui?.states ?? 0,
      visionLooks: result.ui?.visionCalls ?? 0,
      notInspected: result.ui?.notInspected ?? 0,
      items: ws.map((x) => ({
        id: str(x.id),
        kind: str(x.kind),
        severity: str(x.severity),
        description: str(x.description),
        control: str(x.affectedControl),
        evidence: str(x.evidence),
        source:
          x.source === 'dom'
            ? 'in-page check (unconfirmed)'
            : x.source === 'dom+vision'
              ? 'in-page check + vision'
              : 'vision',
        atRisk: x.impact?.requestedWorkflow === 'at-risk',
        requirementIds: x.impact?.requirementIds ?? [],
        seenOn: x.seenOn ?? [],
        crop: x.crop ?? null,
        url: x.url ?? null,
      })),
    },
    warm: w
      ? {
          policy: str(w.policy),
          steps: w.steps ?? 0,
          completed: w.completed ?? null,
          checkpointMisses: w.checkpointMisses ?? 0,
          visionCheckRate: `${w.visionHeals?.accepted ?? 0}/${w.visionHeals?.asked ?? 0}`,
          locateRate: `${w.visionLocates?.accepted ?? 0}/${w.visionLocates?.asked ?? 0}`,
          replay: trace
            .filter((t) => t.warm?.step)
            .map((t) => ({
              step: str(t.warm.step),
              intent: str(t.intent?.description),
              basis: str(t.warm.basis),
              checkpoint: t.verification?.checkpoint
                ? str(
                    (w.replayed ?? []).find((r: any) => r.step === t.warm.step)?.checkpoint ?? '—',
                  )
                : '—',
            })),
          handedToController: (w.fallbacks ?? []).map((f: any) => ({
            step: str(f.step),
            observation: str(f.observation),
            reason: str(f.reason),
            detail: (typeof f.detail === 'string'
              ? f.detail
              : JSON.stringify(f.detail ?? '')
            ).slice(0, 700),
          })),
          visionChecks: heals.map((h: any) => ({
            step: str(h.step),
            kind: h.kind === 'locate' ? 'full screen' : 'candidates',
            saved: h.saved ?? null,
            current: h.screen ?? null,
            candidates: (h.candidates ?? []).map((c: any) => c.image),
            accepted: h.accepted ?? null,
            note: str(h.answer?.reason ?? h.error),
          })),
        }
      : null,
    observations: observations.map((o) => ({
      id: str(o.view ?? o.id),
      url: str(o.url),
      listed: o.listed ?? null,
      total: o.total ?? null,
      canvases: o.canvases ?? null,
      iframes: o.iframes ?? null,
      shadowRoots: o.shadowRoots ?? null,
      dialogs: (o.dialogs ?? []).map((d: any) => str(d.name ?? d)),
    })),
    siteErrors: result.siteErrors?.occurrences ?? 0,
    logs: siteLogOf(result.siteLog),
    notes: [
      'Rendered locally from the run records without model calls.',
      'Captured values are read by the engine from the page text, or from the screenshot only for canvas-type content; the independent verifier judged them against the cited screenshots.',
      ...(result.ui?.enabled
        ? ['UI warnings come from a background check and never change the verdict.']
        : []),
    ],
  };
}
