// Build the standard qa-report/1 object for a mobile run and render report.html with the shared V11 renderer.
// One report model for web and mobile (owner, 2026-10-13): this fills the same fields the web engine fills, from the
// mobile run's records — requirement kinds and the verifier's cited evidence, captured values with the region they were
// read from, real screenshot sizes, per-step effects — and sets request.platform/app so consumers word it for an app.
// The report model is dependency-free (Tier 1); the HTML renderer is loaded at runtime only, so this package's
// typecheck never traverses V11's web modules.
import { mapTime } from './review-cut.js';
import path from 'node:path';
import { closeSync, existsSync, openSync, readSync, readFileSync, statSync } from 'node:fs';
import { redact } from '../util/redact.js';
import {
  QA_REPORT_SCHEMA,
  isReportFile,
  verdictOf,
  type ReportLogs,
  type EvidenceRef,
  type PctBox,
  type QaReport,
  type ReportCapture,
  type ReportRequirement,
  type ReportStep,
  type Shot,
  loadLanesModule,
  loadReportModule,
} from '../kit.js';
import type { RunResult } from '../run/result.js';

/** A capture as the engine writes it (captures.json). */
export type MobileCapture = {
  id: string;
  observation: string;
  requirementIds: string[];
  subject: string;
  property: string;
  value: string;
  ref: string;
  element?: string;
  screenshot?: string;
  bounds?: { x: number; y: number; w: number; h: number };
};
export type MobileReportInputs = {
  /** Run directory: screenshot sizes are read from the files. */ out?: string;
  captures?: MobileCapture[];
  /** Screenshot sizes recorded where the run happened (render.json): a container renders without the screenshots. */ shots?: Record<
    string,
    { width: number; height: number }
  >;
};

/** Width/height from a PNG's IHDR (the report places markers and regions in percent of the image). */
export function pngSize(file: string): { width: number; height: number } | null {
  try {
    const fd = openSync(file, 'r');
    const b = Buffer.alloc(24);
    try {
      readSync(fd, b, 0, 24, 0);
    } finally {
      closeSync(fd);
    }
    return b.toString('ascii', 12, 16) === 'IHDR'
      ? { width: b.readUInt32BE(16), height: b.readUInt32BE(20) }
      : null;
  } catch {
    return null;
  }
}

const pct = (n: number, d: number) => Math.round((10000 * n) / Math.max(1, d)) / 100;

export function buildMobileReport(result: RunResult, inputs: MobileReportInputs = {}): QaReport {
  const { out, captures = [], shots } = inputs;
  const sizes = new Map<string, { width: number; height: number }>();
  const size = (p: string) => {
    if (!sizes.has(p))
      sizes.set(
        p,
        shots?.[p] ?? (out ? pngSize(path.join(out, p)) : null) ?? { width: 0, height: 0 },
      );
    return sizes.get(p)!;
  };
  const shotOf = (p: string | undefined, viewId: string): Shot | null =>
    p && isReportFile(p) ? { path: p, ...size(p), viewId } : null;
  const vw = result.device.viewport.w,
    vh = result.device.viewport.h;
  // Bounds are in the units of the screen they were read on. That screen can be the device turned (a tablet that is
  // landscape by nature, run in portrait; a test that rotates the phone): the screenshot says which way up it was.
  const region = (b: MobileCapture['bounds'], shot: Shot | null): PctBox | null => {
    if (
      !b ||
      !(vw > 0 && vh > 0) ||
      ![b.x, b.y, b.w, b.h].every(Number.isFinite) ||
      !(b.w > 0 && b.h > 0)
    )
      return null;
    const turned =
      !!shot && shot.width > 0 && shot.height > 0 && shot.width > shot.height !== vw > vh;
    const w = turned ? vh : vw,
      h = turned ? vw : vh;
    return { left: pct(b.x, w), top: pct(b.y, h), width: pct(b.w, w), height: pct(b.h, h) };
  };

  const reportCaptures: ReportCapture[] = captures.map((c) => {
    const shot = shotOf(c.screenshot, c.observation);
    return {
      id: c.id,
      name: [c.subject, c.property].filter(Boolean).join(' · '),
      requirements: c.requirementIds,
      subject: c.subject,
      property: c.property,
      value: c.value,
      readBy: c.ref === 'screenshot' ? 'screenshot' : 'ui-tree',
      url: result.screens.find((s) => s.id === c.observation)?.screenKey ?? '',
      shot,
      region: shot && c.ref !== 'screenshot' ? region(c.bounds, shot) : null,
    };
  });

  // Evidence the verifier cited (capture ids, step ids, observation ids), mapped like the web report's evidence refs.
  const captureIds = new Set(captures.map((c) => c.id)),
    stepIds = new Set(result.steps.map((s) => s.id));
  const evidence = (src: string): EvidenceRef => {
    if (captureIds.has(src)) return { ref: src, kind: 'capture', label: src, anchor: `cap-${src}` };
    if (stepIds.has(src)) return { ref: src, kind: 'step', label: src, anchor: `step-${src}` };
    const p = `evidence/${src}.png`;
    if (/^o\d+$/.test(src) && (!out || shots?.[p] || existsSync(path.join(out, p))))
      return { ref: src, kind: 'screenshot', label: src, path: p };
    return { ref: src, kind: 'other', label: src };
  };
  const checks = new Map(
    ((result.checks ?? []) as Array<{ id: string; sources?: string[] }>).map((c) => [c.id, c]),
  );
  const kinds = new Map(
    (
      (result.plan as { obligations?: Array<{ id: string; kind: string }> } | undefined)
        ?.obligations ?? []
    ).map((o) => [o.id, o.kind]),
  );
  const requirements: ReportRequirement[] = result.requirements.map((r) => {
    const cited = (checks.get(r.id)?.sources ?? []).map(evidence);
    const fromCaptures = captures
      .filter((c) => c.requirementIds.includes(r.id) && !cited.some((e) => e.ref === c.id))
      .map((c) => evidence(c.id));
    return {
      id: r.id,
      kind: kinds.get(r.id) ?? 'behaviour',
      requirement: r.requirement,
      status: r.status,
      outcome: r.status === 'verified' ? 'pass' : r.status === 'failed' ? 'fail' : 'open',
      reason: r.reason,
      evidence: [...cited, ...fromCaptures],
    };
  });

  const steps: ReportStep[] = result.steps.map((s) => {
    const before = shotOf(s.before?.path, s.tree ?? s.id),
      after = shotOf(s.after?.path, `${s.id}-after`);
    return {
      id: s.id,
      index: s.index,
      status: s.status,
      kind: s.kind,
      label: (s.actor ? `[${s.actor}] ` : '') + s.label,
      ...(s.actor ? { actor: s.actor } : {}),
      detail: s.detail ?? null,
      requirements: s.requirements,
      url: s.screen ?? null,
      action: s.action ?? null,
      targetCheck: s.target ? { status: 'found', observed: s.target, fullScreen: false } : null,
      effect: s.effect ?? null,
      receipt: s.receipt ?? null,
      before: before ? { ...before, marker: s.marker ?? null } : null,
      after,
      focus: null,
      warmStep: s.warmStep ?? null,
      at: s.at,
      changes:
        s.changes && !s.changes.none
          ? {
              screen: s.changes.screen,
              appeared: s.changes.appeared,
              disappeared: s.changes.disappeared,
              values: s.changes.values,
            }
          : null,
      videoAt:
        result.video?.startedAt && s.index > 0
          ? Math.max(
              0,
              Math.round(
                mapTime(
                  (((s.touchedAt !== undefined ? s.touchedAt - 300 : undefined) ??
                    s.actAt ??
                    Date.parse(s.at)) -
                    result.video.startedAt) /
                    1000,
                  result.video.cuts ?? [],
                ) * 10,
              ) / 10,
            )
          : null,
    };
  });
  const total = requirements.length,
    verified = requirements.filter((r) => r.outcome === 'pass').length,
    failed = requirements.filter((r) => r.outcome === 'fail').length;
  const verdict = verdictOf(result.category === 'passed' ? 'passed' : 'failed', result.category);
  // A crash or hang of the app (result.error "[app-crash] …" / "[app-hang] …") leads the headline in plain words.
  const appFailure = verdict === 'failed' && /^\[app-(crash|hang)\] /.exec(result.error ?? '');
  const headline =
    verdict === 'passed'
      ? `All ${total} requirements verified`
      : // The step is on the run page's crash card (numbered as the replay numbers it), so the headline is the message only.
        appFailure
        ? ((e) =>
            e
              ? `${e.kind === 'hang' ? 'App stopped responding' : 'App crashed'}: ${e.summary.replace(/^App (crashed|killed for not responding \(watchdog\)): /, '')}`
              : result.error!.replace(/^\[app-\w+\] The app /, 'App '))(
            (result.appErrors ?? []).find((x) => x.kind === 'crash' || x.kind === 'hang'),
          )
        : verdict === 'failed'
          ? `Application mismatch: ${
              result.error ??
              requirements
                .filter((r) => r.outcome === 'fail')
                .map((r) => r.reason)
                .join('; ')
            }`
          : verdict === 'error'
            ? `Engine error: ${result.error ?? ''}`
            : `Not enough evidence for a verdict (${verified}/${total} verified)${result.error ? ': ' + result.error : ''}`;
  const video = result.video && isReportFile(result.video.path) ? result.video : null;
  // Multi-actor run (brain/actors.ts): who did which step, for the report's actor lanes (src/report/report.ts withActorLanes).
  const actors =
    result.actors && result.actors.length > 1
      ? {
          list: result.actors.map((a) => ({
            name: a.name,
            role: `${a.kind}${a.role && a.role !== a.kind ? ` · ${a.role}` : ''}`,
            isolation: a.isolation,
            turns: a.turns,
            steps: steps
              .filter((st) => (st as { actor?: string }).actor === a.name)
              .map((st) => st.id),
          })),
          switches: (result.actorSwitches ?? []).map((x) => ({
            at: x.at,
            from: x.from,
            to: x.to,
            why: x.why,
            step: x.step,
          })),
        }
      : undefined;
  return {
    ...(actors ? { actors } : {}),
    schema: QA_REPORT_SCHEMA,
    generatedAt: new Date().toISOString(),
    engine: { name: 'v11-mobile', mode: result.warm ? 'warm' : 'cold', runId: result.runId },
    verdict,
    status: result.verdict,
    category: result.category,
    headline: headline.slice(0, 600),
    error: result.error,
    // planning: web-only (stored/approved checklist source); egress from the proxy manager via the runner.
    egress: result.egress
      ? {
          mode: result.egress.mode,
          reason: `${result.egress.reason}${result.egress.applied ? ` · ${[result.egress.applied.network, result.egress.applied.timezone && `timezone ${result.egress.applied.timezone}`, result.egress.applied.locale && `language ${result.egress.applied.locale}`, result.egress.applied.location && `location ${result.egress.applied.location}`].filter(Boolean).join(' · ')}` : ''}`,
          exit: result.egress.label,
        }
      : null,
    planning: result.planning
      ? { source: result.planning.source, rejected: result.planning.rejected, coverageRounds: null }
      : null,
    request: {
      platform: result.device.platform,
      url: `app://${result.request.appId}`,
      app: { id: result.request.appId, build: result.build?.hash ?? null },
      scenario: result.request.scenario,
      device: { name: result.device.name, width: vw, height: vh, touch: true },
      options: {
        adapter: result.device.adapter,
        build: result.request.build ?? null,
        launch: result.request.launch,
      },
    },
    metrics: {
      durationMs: result.durationMs,
      modelCalls: result.modelCalls,
      browserActions: result.actions,
      costUsd: result.usage.costUsd,
      costBasis: result.usage.basis,
      observations: result.observations,
      screenshotsToModel: null,
      finds: null,
      requirements: { total, verified, failed, open: total - verified - failed },
    },
    media: {
      reviewVideo: video ? { path: video.path, durationSec: video.durationSec } : null,
      reviewUnavailable: video ? null : 'video not recorded',
      rawVideos: video?.original && isReportFile(video.original) ? [video.original] : [],
      captions: video?.captions && isReportFile(video.captions) ? video.captions : null,
    },
    requirements,
    captures: reportCaptures,
    steps,
    uiWarnings: { enabled: false, statesChecked: 0, visionLooks: 0, notInspected: 0, items: [] },
    warm: result.warm
      ? {
          policy: `replay of lock ${result.warm.lockId} (cold run ${result.warm.coldRunId}${result.warm.coldBuild ? `, build ${result.warm.coldBuild}` : ''}); unresolved steps handed to the controller`,
          steps: result.warm.steps,
          completed: result.warm.completed,
          checkpointMisses: 0,
          visionCheckRate: '—',
          locateRate: '—',
          replay: result.steps
            .filter((s) => s.warmStep)
            .map((s) => ({
              step: s.warmStep!,
              intent: s.label,
              basis: s.warmBasis ?? '',
              checkpoint: '—',
            })),
          handedToController: result.warm.events
            .filter((e) => /fallback|abandoned|takes over|re-sync|build differs/.test(e))
            .map((e) => {
              const m = /^(o\d+): (.*)$/.exec(e);
              return { step: '', observation: m?.[1] ?? '', reason: m?.[2] ?? e, detail: '' };
            }),
          visionChecks: [],
        }
      : null,
    observations: result.screens.map((s) => ({
      id: s.id,
      url: s.screenKey,
      listed: s.nodes,
      total: s.nodes,
      canvases: null,
      iframes: null,
      shadowRoots: null,
      dialogs: [],
    })),
    siteErrors: 0,
    // The app's crashes, hangs and logged errors (device/app-errors.ts) for the run page's crash card; step = the step before it.
    ...(result.appErrors?.length
      ? {
          appErrors: result.appErrors.slice(0, 20).map((e) => ({
            kind: e.kind,
            summary: redact(e.summary).slice(0, 600),
            step: e.step ?? null,
            detail: e.detail.slice(0, 20).map((d) => redact(d).slice(0, 240)),
          })),
        }
      : {}),
    logs: out ? deviceLogOf(path.join(out, 'device.log')) : null,
    notes: [
      ...(result.appErrors ?? [])
        .filter((e) => e.kind !== 'crash' && e.kind !== 'hang')
        .map(
          (e) =>
            `The app reported ${e.kind === 'exit' ? 'an unexpected exit' : 'an error'}${e.step ? ` after ${e.step}` : ''}: ${redact(e.summary)}`,
        ),
      'Rendered locally from the run records without model calls.',
      `Device: ${result.device.name} via ${result.device.adapter}. Tools: ${Object.entries(
        result.tools,
      )
        .map(([k, v]) => `${k} ${v}`)
        .join(', ')}.`,
      result.plan
        ? "Captured values are read from the app's accessibility tree, or from the screenshot when the tree does not carry them; the independent verifier judged them against the cited evidence."
        : 'Scripted foundation run (Phase 1): steps and checks came from the request, not from a planner.',
    ],
  };
}

export async function renderHtml(report: QaReport): Promise<string> {
  type ReportModule = { renderQaReportHtml: (r: QaReport) => string };
  type LanesModule = { withActorLanes: (html: string, r: unknown) => string };
  const b = (globalThis as { __qaMobile?: { report: unknown; lanes?: unknown } }).__qaMobile; // published bundle (mobile/bundle/entry.ts)
  const mod = (b ? b.report : await loadReportModule()) as ReportModule;
  const html = mod.renderQaReportHtml(report);
  if (!(report as { actors?: unknown }).actors) return html;
  // Actor lanes come from the web engine's V12 report module (bundled as `lanes`; through kit.ts otherwise).
  const lanes = (b ? b.lanes : await loadLanesModule()) as LanesModule | undefined;
  return lanes ? lanes.withActorLanes(html, report) : html;
}

/** The app's device log (device.log: iOS `log stream --style compact`, Android `logcat -v time`) as report lines: the last
 * 300, redacted, with the level letter read where the line has one. The file itself stays an engine internal. */
export function deviceLogOf(file: string): ReportLogs | null {
  try {
    if (!existsSync(file)) return null;
    const size = statSync(file).size,
      text =
        size > 2_000_000
          ? readFileSync(file, 'utf8').slice(-2_000_000)
          : readFileSync(file, 'utf8');
    const lines = text
      .split('\n')
      .filter((l) => l.trim())
      .slice(-300);
    const LEVEL: Record<string, string> = {
      E: 'error',
      F: 'fault',
      W: 'warning',
      I: 'info',
      D: 'debug',
      V: 'verbose',
      Df: 'default',
      Db: 'debug',
      A: 'fault',
    };
    const device = lines.map((l) => {
      // iOS compact: "2026-10-16 12:00:00.123 E  App[123:456] text"; Android: "10-16 12:00:00.123 E/Tag( 123): text".
      const m = /^\S+ \d\d:\d\d:\d\d\.\d+\s+(Df|Db|[EFWIDVA])[\s/]/.exec(l);
      return {
        at: null,
        level: m ? (LEVEL[m[1]] ?? 'default') : 'default',
        text: redact(l).slice(0, 1000),
      };
    });
    return device.length ? { console: [], network: [], device } : null;
  } catch {
    return null;
  }
}
