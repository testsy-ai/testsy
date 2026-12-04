// Phase 3 — warm runs. A passed cold run leaves a lock: the ordered steps it actually executed, each bound to the
// semantic signature of the element it used and to the fingerprint of the screen it was on. Replay resolves each
// signature deterministically against the live tree (no coordinates, no model), captures read the LIVE value (never
// the cold one), and the unchanged verifier judges. A step that does not resolve falls back to the controller for
// one turn with the saved intent as a guide; the replay then re-syncs.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Observation, UiNode } from '../surface.js';
import { matchScore, screenParts } from './screen.js';
import { occludedRefs } from './layers.js';
import { planSchema } from './plan.js';
import type { Decision, ModelAction } from './schemas.js';

export const nodeSignatureSchema = z
  .object({
    role: z.string(),
    name: z.string().optional(),
    id: z.string().optional(),
    idFromDesc: z.boolean().optional(),
    /** For nameless, id-less containers (Compose/RN rows and icon buttons): the first named descendant's text. */
    inner: z.string().optional(),
    /** The static label next to the control (the preceding named sibling, e.g. "Device name" for a button whose own name
     *  is a value that changes every run, "Smart Potato"). Used when the name no longer matches. */
    near: z.string().optional(),
    /** Position among the nodes of the observation that share role+name+id (for repeated controls such as list rows). */
    ordinal: z.number().int(),
    of: z.number().int(),
  })
  .strict();
export type NodeSignature = z.infer<typeof nodeSignatureSchema>;

const screenRef = z.object({ template: z.string(), parts: z.array(z.string()) }).strict();
const actStep = z
  .object({
    kind: z.literal('act'),
    id: z.string(),
    actor: z.string().optional(),
    action: z.record(z.unknown()),
    target: nodeSignatureSchema.nullable(),
    intent: z.string(),
    expectedEffect: z.string().optional(),
    requirements: z.array(z.string()),
    screen: screenRef,
    /** The cold step reported a failure but moved the screen on (a recipe that walked to the page, then missed its last tap): replayed, and a failure again moves on too. */
    failedInCold: z.boolean().optional(),
  })
  .strict();
const captureStep = z
  .object({
    kind: z.literal('capture'),
    id: z.string(),
    actor: z.string().optional(),
    captures: z
      .array(
        z
          .object({
            requirementIds: z.array(z.string()),
            subject: z.string(),
            property: z.string(),
            target: nodeSignatureSchema,
            coldValue: z.string(),
          })
          .strict(),
      )
      .min(1),
    screen: screenRef,
  })
  .strict();
const verifyStep = z
  .object({
    kind: z.literal('verify'),
    id: z.string(),
    actor: z.string().optional(),
    requirements: z.array(z.string()),
  })
  .strict();
export const mobileLockSchema = z
  .object({
    version: z.literal('v11-mobile-warm-1'),
    id: z.string(),
    coldRunId: z.string(),
    coldOut: z.string(),
    request: z
      .object({
        appId: z.string(),
        platform: z.string(),
        scenario: z.string(),
        buildHash: z.string().nullable(),
      })
      .strict(),
    /** The build the cold run ran on (basename + hash). A warm run on another build is the normal case; the report says so. */
    build: z.object({ path: z.string(), hash: z.string() }).strict().nullable().default(null),
    plan: planSchema,
    steps: z.array(z.discriminatedUnion('kind', [actStep, captureStep, verifyStep])).min(1),
    compile: z
      .object({ skipped: z.array(z.object({ id: z.string(), reason: z.string() }).strict()) })
      .strict(),
    /** Run mode decided at compile time (as V11 web's recommendMode): warm = replay; cold-only = the steps cannot be found
     *  again reliably (position taps, values read from screenshots), so warm jobs run cold instead of falling back step by step. */
    mode: z
      .object({ recommend: z.enum(['warm', 'cold-only']), reason: z.string() })
      .strict()
      .default({ recommend: 'warm', reason: 'lock compiled before run-mode choice' }),
    /** Multi-actor cold runs (brain/actors.ts): the actors to rebuild on replay; each step carries its actor. */
    actors: z
      .array(
        z
          .object({
            name: z.string(),
            role: z.string(),
            kind: z.enum(['app', 'system', 'user']),
            isolation: z.enum(['device', 'instance']),
            obligations: z.array(z.string()),
          })
          .strict(),
      )
      .optional(),
    /** How long the cold run took: a replay that has taken longer than this is no longer saving anything (time bound). */
    coldMs: z.number().optional(),
  })
  .strict();
export type MobileLock = z.infer<typeof mobileLockSchema>;
export type LockStep = MobileLock['steps'][number];

const flat = (n: UiNode): UiNode[] => [n, ...(n.children ?? []).flatMap(flat)];
export const norm = (s: string | undefined) =>
  (s ?? '')
    .replace(/[\u2066-\u2069\u200e\u200f\u200b\ufeff]/g, '')
    .replace(/\u00a0/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
const digitless = (s: string) => norm(s).replace(/\d[\d,.:]*/g, '#');
/** Short static text of the closest preceding sibling (same parent) with a name: a row label beside a control. */
function nearLabel(node: UiNode, obs: Observation): string | undefined {
  const parentOf = new Map<string, UiNode>();
  const walk = (n: UiNode) => {
    for (const c of n.children ?? []) {
      parentOf.set(c.ref, n);
      walk(c);
    }
  };
  walk(obs.tree);
  let cur: UiNode | undefined = node;
  for (let depth = 0; cur && depth < 3; depth++) {
    const parent = parentOf.get(cur.ref);
    if (!parent) return undefined;
    const sibs = parent.children ?? [];
    const i = sibs.findIndex((x) => x.ref === cur!.ref);
    // Flutter merges a section's row labels into the parent's own name ("Network\nServer\nDevice name") with the
    // controls as its children: the i-th line labels the i-th child.
    if (depth === 0 && parent.name && parent.name.includes('\n')) {
      // Label-like lines only: a sentence in the section ("Restart the server to apply the settings!") is a notice, not a row.
      const lines = parent.name
        .split('\n')
        .map((x) => x.trim())
        .filter((x) => x && x.length <= 30 && !/[.!?:]$/.test(x) && !/\d/.test(x));
      if (lines.length === sibs.length && lines[i]) return lines[i];
    }
    // Only a plain text label counts (never another control's name): a bare icon button after a list row must not be
    // "the control beside that row".
    for (let k = i - 1; k >= 0; k--) {
      const sb = sibs[k]!;
      if (sb.role !== 'text') continue;
      const t = sb.name;
      if (t && t.length <= 30 && !/\d/.test(t)) return t;
    }
    cur = parent;
  }
  return undefined;
}
const firstInner = (n: UiNode): string | undefined => {
  for (const c of n.children ?? []) {
    if (c.name) return c.name;
    const d = firstInner(c);
    if (d) return d;
  }
  return undefined;
};
const sameKey = (a: UiNode, b: NodeSignature) =>
  a.role === b.role &&
  norm(a.name) === norm(b.name) &&
  (a.id ?? '') === (b.id ?? '') &&
  (b.name || b.id ? true : norm(firstInner(a)) === norm(b.inner));

/** Signature of a node as it stands in its observation. */
export function signatureOf(node: UiNode, obs: Observation): NodeSignature {
  const sig: NodeSignature = { role: node.role, ordinal: 0, of: 1 };
  if (node.name !== undefined) sig.name = node.name;
  if (node.id !== undefined) {
    sig.id = node.id;
    if (node.attrs?.idFromDesc) sig.idFromDesc = true;
  }
  if (!node.name && !node.id) {
    const inner = firstInner(node);
    if (inner) sig.inner = inner.slice(0, 80);
  }
  const near = nearLabel(node, obs);
  if (near) sig.near = near;
  // (counted the way resolveSignature counts: what is covered by a sheet or dialog is left out)
  const behind = occludedRefs(obs);
  const peers = flat(obs.tree).filter(
    (n) => sameKey(n, sig) && (!behind.has(n.ref) || n.ref === node.ref),
  );
  sig.ordinal = Math.max(
    0,
    peers.findIndex((n) => n.ref === node.ref),
  );
  sig.of = peers.length;
  return sig;
}

export type Resolution =
  | { status: 'unique'; node: UiNode; basis: string }
  | { status: 'ambiguous'; candidates: UiNode[]; basis: string }
  | { status: 'missing'; basis: string };
/** Deterministic: developer id first, then role + exact name, then role + name with digits wildcarded, then ordinal among equals. */
export function resolveSignature(obs: Observation, sig: NodeSignature): Resolution {
  // What a sheet, drawer, dialog or the keyboard covers is not a candidate: the same name behind a sheet (a "News" icon
  // under the widget gallery's "News") would shift the ordinal or win a unique match the cold run never tapped.
  const behind = occludedRefs(obs);
  const all = flat(obs.tree).filter(
    (n) => n.role === sig.role && n.state.enabled !== false && !behind.has(n.ref),
  );
  const pick = (cands: UiNode[], basis: string): Resolution | null => {
    if (cands.length === 0) return null;
    if (cands.length === 1) return { status: 'unique', node: cands[0]!, basis };
    if (cands.length === sig.of && sig.ordinal < cands.length)
      return {
        status: 'unique',
        node: cands[sig.ordinal]!,
        basis: `${basis} + ordinal ${sig.ordinal + 1}/${sig.of}`,
      };
    return { status: 'ambiguous', candidates: cands, basis };
  };
  if (sig.id && !sig.idFromDesc) {
    const byId = all.filter((n) => n.id === sig.id);
    const exact = byId.filter((n) => norm(n.name) === norm(sig.name));
    const r = pick(exact.length ? exact : byId, exact.length ? 'id + name' : 'id');
    if (r) return r;
  }
  if (sig.name !== undefined && norm(sig.name)) {
    const exact = all.filter((n) => norm(n.name) === norm(sig.name));
    const r1 = pick(exact, 'role + name');
    if (r1) return r1;
    const loose = all.filter((n) => digitless(n.name ?? '') === digitless(sig.name!));
    const r2 = pick(loose, 'role + name (digits wildcarded)');
    if (r2) return r2;
  } else if (sig.id) {
    const r = pick(
      all.filter((n) => n.id === sig.id),
      'content-derived id',
    );
    if (r) return r;
  } else if (sig.inner) {
    const exact = all.filter((n) => norm(firstInner(n)) === norm(sig.inner));
    const r1 = pick(exact, 'role + inner text');
    if (r1) return r1;
    const loose = all.filter((n) => digitless(firstInner(n) ?? '') === digitless(sig.inner!));
    const r2 = pick(loose, 'role + inner text (digits wildcarded)');
    if (r2) return r2;
  } else if (!sig.near) {
    // Nameless, id-less, empty (a Compose icon button without a content description): position alone is a coordinate
    // in disguise, so it never replays — the controller decides with the saved intent as a guide.
    return {
      status: 'ambiguous',
      candidates: all.filter((n) => !n.name && !n.id && !firstInner(n)),
      basis: 'target has no name, id or inner text (position only)',
    };
  }
  // The name may have been a value that changes every run (a random alias, a date): the static label beside it still finds the control.
  if (sig.near) {
    // A labelled row's control: the label is static even when the control's own name is a value or absent.
    const byNear = all.filter((n) => nearLabel(n, obs) === sig.near);
    const r = pick(byNear, `role + label beside it ("${sig.near}")`);
    if (r) return r;
  }
  return {
    status: 'missing',
    basis: `no ${sig.role}${sig.id ? ` #${sig.id}` : ''}${sig.name ? ` "${sig.name}"` : ''} on screen`,
  };
}

const hash = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');

/** sha256 of a build: the .apk bytes, or every file of a Simulator .app directory (sorted relative paths + contents). */
export function buildHash(buildPath: string): string {
  const h = createHash('sha256');
  const walk = (dir: string, rel: string) => {
    for (const name of readdirSync(dir).sort()) {
      const full = path.join(dir, name);
      const st = statSync(full);
      if (st.isDirectory()) walk(full, `${rel}${name}/`);
      else {
        h.update(`${rel}${name}\n`);
        h.update(readFileSync(full));
      }
    }
  };
  const st = statSync(buildPath);
  if (st.isDirectory()) walk(buildPath, '');
  else h.update(readFileSync(buildPath));
  return h.digest('hex');
}

/** Build the lock from a passed cold artifact directory (result.json, captures.json, trees/). No model call. */
export function compileMobileLock(coldOut: string): MobileLock {
  const read = (n: string) => JSON.parse(readFileSync(path.join(coldOut, n), 'utf8'));
  const result = read('result.json');
  const captures: any[] = read('captures.json');
  if (result.engine !== 'v11-mobile')
    throw new Error('warm lock requires a v11-mobile cold artifact');
  if (result.verdict !== 'passed')
    throw new Error(
      `warm lock requires a PASSED cold run (this one: ${result.verdict} / ${result.category})`,
    );
  if (!result.plan) throw new Error('cold artifact has no plan (scripted run?)');
  const trees = new Map<string, any>();
  const tree = (id: string) => {
    if (!trees.has(id)) trees.set(id, read(`trees/${id}.json`));
    return trees.get(id);
  };
  const flatTree = (id: string): UiNode[] => {
    const t = tree(id);
    return t?.tree ? flat(t.tree) : [];
  };
  /** Signature from the saved tree (always current with signatureOf), else the one the cold engine recorded. */
  const sigOf = (obsId: string | undefined, ref: string | undefined, recorded: unknown) => {
    if (obsId && ref) {
      const t = tree(obsId);
      const n = flatTree(obsId).find((x) => x.ref === ref);
      if (t?.tree && n) return signatureOf(n, t as Observation);
    }
    return recorded ? nodeSignatureSchema.parse(recorded) : null;
  };
  const screenOf = (obsId: string) => {
    const t = tree(obsId);
    return {
      template: String(t.template ?? '?'),
      parts: Array.isArray(t.parts) ? (t.parts as string[]) : [...screenParts(t)].sort(),
    };
  };
  const steps: LockStep[] = [];
  const skipped: Array<{ id: string; reason: string }> = [];
  // A cold step after which the screen was exactly as before (same content hash on the next step) did nothing: the
  // model's retries — a pull-down that did not open the shade, three swipes to close it. Replayed, they break the
  // route (the step that did work moves the screen on, and the saved retry then waits for a screen that never comes).
  const all = result.steps as any[];
  // Only a retry is dropped: a later act step of the same actor works toward the same items. A lone no-effect step is
  // kept (tapping "Allow notifications" when it was already allowed is still the step the request asked for).
  const noEffect = (i: number) => {
    const st = all[i],
      next = all.slice(i + 1).find((x) => x.screen);
    const reqs: string[] = st.requirements ?? [];
    const retried = all
      .slice(i + 1)
      .some(
        (x) =>
          x.kind === 'act' &&
          x.status === 'done' &&
          x.actor === st.actor &&
          reqs.length > 0 &&
          reqs.every((r) => (x.requirements ?? []).includes(r)),
      );
    // (the tree's hash is blind to what the tree leaves out — a system sheet, a web page read from the screenshot — so
    // a step whose effect the cold run saw on the screen is kept even when the hash stayed the same)
    const seen = st.effect?.assessment === 'confirmed';
    return (
      retried &&
      !seen &&
      !!st.screen &&
      !!next &&
      st.screen === next.screen &&
      st.action?.kind !== 'launch' &&
      st.action?.kind !== 'device'
    );
  };
  for (const [i, st] of all.entries()) {
    if (st.kind === 'act') {
      if (st.id === 'step-00') continue; // the engine launches
      const movedOn = (() => {
        const next = all.slice(i + 1).find((x) => x.screen);
        return !!st.screen && !!next && st.screen !== next.screen;
      })();
      if (st.status !== 'done' && !movedOn) {
        skipped.push({ id: st.id, reason: 'failed cold step is not part of the passing path' });
        continue;
      }
      if (noEffect(i)) {
        skipped.push({ id: st.id, reason: 'no visible effect in the cold run (a retry)' });
        continue;
      }
      const { ref: _r, ...action } = (st.action ?? {}) as Record<string, unknown>;
      if (action.kind === 'wait') {
        skipped.push({ id: st.id, reason: 'wait' });
        continue;
      }
      const target = sigOf(st.tree, st.action?.ref, st.signature);
      if (st.action?.ref && !target)
        throw new Error(
          `cold step ${st.id} has no element signature and no saved tree — re-run cold with the current engine`,
        );
      steps.push({
        kind: 'act',
        id: st.id,
        ...(st.actor ? { actor: String(st.actor) } : {}),
        action,
        target,
        intent: String(st.label).replace(/^\w+( r\d+)?: /, ''),
        expectedEffect: st.status === 'done' ? st.detail : undefined,
        requirements: st.requirements ?? [],
        screen: screenOf(st.tree),
        ...(st.status !== 'done' ? { failedInCold: true } : {}),
      });
    } else if (st.kind === 'capture') {
      const caps = captures
        .filter((c) => c.observation === st.tree)
        .map((c) => ({ c, target: sigOf(st.tree, c.ref, c.signature) }))
        .filter((x): x is { c: any; target: NodeSignature } => !!x.target);
      if (!caps.length) {
        skipped.push({ id: st.id, reason: 'capture step recorded nothing replayable' });
        continue;
      }
      steps.push({
        kind: 'capture',
        id: st.id,
        ...(st.actor ? { actor: String(st.actor) } : {}),
        captures: caps.map(({ c, target }) => ({
          requirementIds: c.requirementIds,
          subject: c.subject,
          property: c.property,
          target,
          coldValue: c.value,
        })),
        screen: screenOf(st.tree),
      });
    } else if (st.kind === 'verify') {
      steps.push({
        kind: 'verify',
        id: st.id,
        ...(st.actor ? { actor: String(st.actor) } : {}),
        requirements: st.requirements ?? [],
      });
    } else skipped.push({ id: st.id, reason: st.kind });
  }
  const build = result.build ?? null;
  const request = {
    appId: result.request.appId,
    platform: result.request.platform,
    scenario: result.request.scenario,
    buildHash: build?.hash ?? null,
  };
  return mobileLockSchema.parse({
    version: 'v11-mobile-warm-1',
    id: 'lock-' + hash({ coldRunId: result.runId, steps }).slice(0, 12),
    coldRunId: result.runId,
    coldOut: path.resolve(coldOut),
    request,
    build,
    ...(Number(result.durationMs) > 0 ? { coldMs: Number(result.durationMs) } : {}),
    ...(Array.isArray(result.actors) && result.actors.length > 1
      ? {
          actors: result.actors.map((a: any) => ({
            name: a.name,
            role: a.role,
            kind: a.kind,
            isolation: a.isolation,
            obligations: a.obligations,
          })),
        }
      : {}),
    plan: result.plan,
    steps,
    compile: { skipped },
    mode: recommendMode(
      steps,
      skipped.filter((x) => x.reason.startsWith('capture step recorded nothing')).length,
    ),
  });
}

/** warm unless more than a third of the steps cannot be found again without the model: position taps (no element),
 * act steps without a target, captures read from the screenshot. Those fall back to the controller on every warm run, so
 * past a third a cold run is as cheap and steadier. */
export function recommendMode(steps: LockStep[], screenshotReads = 0): MobileLock['mode'] {
  const blind =
    steps.filter(
      (s) =>
        s.kind === 'act' &&
        (s.action.kind === 'tapAt' ||
          (!s.target &&
            ['tap', 'type', 'clear', 'typeCredential'].includes(String(s.action.kind)))),
    ).length + screenshotReads;
  const total = steps.length + screenshotReads,
    share = total ? blind / total : 0;
  return share > 1 / 3
    ? {
        recommend: 'cold-only',
        reason: `${blind} of ${total} saved steps cannot be found again without the model (position taps, screenshot reads)`,
      }
    : {
        recommend: 'warm',
        reason: `${total - blind} of ${total} saved steps replay from the tree`,
      };
}

export function loadMobileLock(
  file: string,
  req: { appId: string; platform: string; scenario: string },
): MobileLock {
  const lock = mobileLockSchema.parse(JSON.parse(readFileSync(file, 'utf8')));
  if (lock.request.appId !== req.appId || lock.request.platform !== req.platform)
    throw new Error(
      `lock ${lock.id} is for ${lock.request.appId} on ${lock.request.platform}, not ${req.appId} on ${req.platform}`,
    );
  if (norm(lock.request.scenario) !== norm(req.scenario))
    throw new Error(`lock ${lock.id} was compiled for a different scenario`);
  return lock;
}

export type Proposal =
  | { kind: 'decision'; step: LockStep; decision: Decision; basis: string }
  | { kind: 'wait'; step: LockStep; reason: string }
  | { kind: 'fallback'; step: LockStep; reason: string }
  | { kind: 'done' };

/** Walks the lock. propose() turns the next saved step into a controller-shaped decision against the live observation. */
/** Older locks have no cold time: a typical mobile cold run is the budget. */
export const DEFAULT_COLD_MS = 240_000;
export type WarmChange = {
  kind: 'optional-skipped' | 'controller' | 'resumed' | 'abandoned' | 'capture-skipped';
  step: string;
  detail: Record<string, unknown>;
  at: string;
};
export class WarmReplayer {
  cursor = 0;
  replayed = 0;
  fallbacks = 0;
  waits = 0;
  consecutiveFallbacks = 0;
  readonly events: string[] = [];
  /** Every departure from the saved path, for the run record and the customer's run page (same kinds as the web engine). */
  readonly changes: WarmChange[] = [];
  private readonly startedAt = Date.now();
  constructor(
    readonly lock: MobileLock,
    private readonly screenGate = 0.5,
    private readonly now: () => number = () => Date.now(),
  ) {
    this.startedAt = now();
  }
  get step(): LockStep | undefined {
    return this.lock.steps[this.cursor];
  }
  advance(): void {
    this.cursor++;
    this.waits = 0;
    this.consecutiveFallbacks = 0;
  }
  record(kind: WarmChange['kind'], step: string, detail: Record<string, unknown>): void {
    this.changes.push({ kind, step, detail, at: new Date(this.now()).toISOString() });
  }
  /** The replay has already taken longer than the cold run it replays (floor 60 s): nothing left to save. */
  overTime(): string | null {
    const budget = Math.max(60_000, this.lock.coldMs ?? DEFAULT_COLD_MS),
      e = this.now() - this.startedAt;
    return e > budget
      ? `the replay has taken ${Math.round(e / 1000)} s, longer than the cold run (${Math.round(budget / 1000)} s)`
      : null;
  }
  /** Why the lock is being abandoned (the controller drives the rest cold), or null while replay should go on. */
  abandonReason(): string | null {
    return this.consecutiveFallbacks >= 6
      ? `${this.consecutiveFallbacks} fallbacks in a row`
      : this.overTime();
  }
  /** Is the live screen where the saved route goes on (the next step's screen, or its target found)? */
  onRoute(obs: Observation): boolean {
    const st = this.lock.steps
      .slice(this.cursor)
      .find((x): x is Exclude<LockStep, { kind: 'verify' }> => x.kind !== 'verify');
    return (
      !st || this.resolvable(st, obs) || (st.screen.parts.length >= 6 && this.screenOk(st, obs))
    );
  }
  /** Too many controller turns in a row without a replayed step: the route has diverged; the controller should drive cold. */
  exhausted(): boolean {
    return this.abandonReason() !== null;
  }
  /** Would this step replay on the observation (screen gate passes and every target resolves)? */
  private resolvable(st: LockStep, obs: Observation, strong = false): boolean {
    if (st.kind === 'verify') return false;
    if (!this.screenOk(st, obs)) return false;
    const ok = (sig: NodeSignature) => {
      const r = resolveSignature(obs, sig);
      return (
        r.status === 'unique' &&
        (!strong || /^(id|role \+ name$|role \+ inner text$)/.test(r.basis))
      );
    };
    if (st.kind === 'act')
      return strong ? !!st.target && ok(st.target) : !st.target || ok(st.target);
    return st.captures.every((c) => ok(c.target));
  }
  /** Screens with few stable parts (Compose apps without ids) cannot be gated by fingerprint; target resolution decides. */
  private screenOk(st: Exclude<LockStep, { kind: 'verify' }>, obs: Observation): boolean {
    if (st.screen.parts.length < 6) return true;
    return matchScore(screenParts(obs), new Set(st.screen.parts)) >= this.screenGate;
  }
  /** After a controller fallback the route may already be further along: jump to the first upcoming step that replays here. */
  resync(obs: Observation): number {
    for (let k = this.cursor + 1; k < Math.min(this.lock.steps.length, this.cursor + 5); k++) {
      const st = this.lock.steps[k]!;
      if (this.resolvable(st, obs, true)) {
        const skipped = this.lock.steps.slice(this.cursor, k).map((x) => x.id);
        this.events.push(`re-sync: skipped ${skipped.join(', ')} → ${st.id}`);
        this.record('resumed', st.id, {
          after: this.lock.steps[this.cursor]?.id,
          skippedSteps: skipped,
        });
        this.cursor = k;
        this.waits = 0;
        return skipped.length;
      }
    }
    return 0;
  }
  /** The replayed step was rejected by the device: the next propose() for it is a fallback, not another wait. */
  markFailed(): void {
    this.waits = 99;
  }
  /** Compact route guide for the controller when a step falls back: what the passed cold run did here and next. */
  guide(): { savedStep: unknown; routeAhead: string[] } {
    const st = this.step;
    const describe = (s: LockStep) =>
      s.kind === 'act'
        ? `${s.action.kind}: ${s.intent}`
        : s.kind === 'capture'
          ? `capture ${s.captures.map((c) => `${c.subject} ${c.property}`).join(', ')}`
          : `verify ${s.requirements.join(', ')}`;
    const savedStep = !st
      ? null
      : st.kind === 'act'
        ? {
            kind: 'act',
            action: st.action.kind,
            intent: st.intent,
            target: st.target,
            expectedEffect: st.expectedEffect,
            requirements: st.requirements,
          }
        : st.kind === 'capture'
          ? {
              kind: 'capture',
              captures: st.captures.map((c) => ({
                requirementIds: c.requirementIds,
                subject: c.subject,
                property: c.property,
                target: c.target,
                valueInThePassedRun: c.coldValue,
              })),
              note: 'The saved element is not in the current tree. Record the same fact from whatever element shows it now (or use look); do NOT change app state to obtain it — if it is not visible, the state may have been lost and verify will say so.',
            }
          : describe(st);
    return {
      savedStep,
      routeAhead: this.lock.steps.slice(this.cursor + 1, this.cursor + 6).map(describe),
    };
  }
  /** ctx.treeChangedSinceLastAct=false means the last replayed action left the tree identical: the screen is probably a
   *  WebView the tree cannot see (AnkiDroid's card, Joplin's note body), so a missing capture goes to the controller with
   *  the screenshot instead of being skipped. */
  propose(
    obs: Observation,
    ctx: {
      treeChangedSinceLastAct?: boolean;
      evidenced?: Set<string>;
      /** false when the controller's last fallback turn did not act (look / capture / verify): the saved step is still due, so no re-sync past it. */ controllerActed?: boolean;
    } = {},
  ): Proposal {
    const st = this.step;
    if (!st) return { kind: 'done' };
    const state = {
      screen: `warm replay of ${st.id}`,
      phase: `lock ${this.lock.id} step ${this.cursor + 1}/${this.lock.steps.length}`,
      previousActionEffect: 'not-applicable' as const,
      effectEvidence: 'warm replay (no model)',
    };
    if (st.kind === 'verify')
      return {
        kind: 'decision',
        step: st,
        decision: { state, next: { type: 'verify', requirements: st.requirements } },
        basis: 'saved checkpoint',
      };
    // A step handed to the controller because it has no element to find again (a position tap, a drag between points,
    // typing into the focused field): the controller's action on that fallback turn was that step — the replay moves on
    // (else the same step fell back turn after turn and the run replayed it again: Airplane mode on, then off, 2026-10-21).
    if (
      this.consecutiveFallbacks > 0 &&
      ctx.controllerActed !== false &&
      st.kind === 'act' &&
      (st.action.kind === 'tapAt' ||
        st.action.kind === 'typeFocused' ||
        st.action.kind === 'drag' ||
        (st.action.kind === 'pinch' && st.action.at) ||
        (st.action.kind === 'typeCredential' && !st.target))
    ) {
      this.events.push(`${st.id}: done by the controller on its fallback turn`);
      this.advance();
      return this.propose(obs, ctx);
    }
    if (
      this.consecutiveFallbacks > 0 &&
      ctx.controllerActed !== false &&
      !this.resolvable(st, obs) &&
      this.resync(obs) > 0
    )
      return this.propose(obs, ctx);
    if (!this.screenOk(st, obs)) {
      const reason = `screen does not match the saved ${st.screen.template} (score ${matchScore(screenParts(obs), new Set(st.screen.parts)).toFixed(2)})`;
      return this.waits++ < (this.consecutiveFallbacks ? 0 : 2)
        ? { kind: 'wait', step: st, reason }
        : this.fallback(st, reason);
    }
    if (st.kind === 'act') {
      // A grid tap (no element to find again): the controller re-locates the target on the current screen.
      if (st.action.kind === 'drag' || (st.action.kind === 'pinch' && st.action.at))
        return this.fallback(
          st,
          `${st.id}: ${st.action.kind} between saved points — the controller does it on this screen`,
        );
      if (
        st.action.kind === 'tapAt' ||
        st.action.kind === 'typeFocused' ||
        (st.action.kind === 'typeCredential' && !st.target)
      )
        return this.fallback(
          st,
          `${st.id}: ${st.action.kind === 'tapAt' ? 'position tap' : 'typing into the focused field'} (no element) — the controller does it on this screen`,
        );
      if (!st.target)
        return {
          kind: 'decision',
          step: st,
          decision: {
            state,
            next: {
              type: 'act',
              action: modelActionOf(st.action, null),
              target: st.intent,
              expectedEffect: st.expectedEffect ?? '',
              requirements: st.requirements,
              checkpoint: false,
            },
          },
          basis: 'no target',
        };
      const r = resolveSignature(obs, st.target);
      if (r.status !== 'unique') {
        const reason = `${st.id}: ${r.status} — ${r.basis}`;
        if (this.waits++ < (this.consecutiveFallbacks ? 0 : 1))
          return { kind: 'wait', step: st, reason };
        // An optional step: it served no requirement (a permission prompt, an onboarding card, a "Not now") and the saved
        // path goes on from this very screen — the next saved step is already here. Not needed this time: skipped, no call.
        if (!st.requirements.length && this.consecutiveFallbacks === 0 && this.nextStrong(obs)) {
          this.events.push(
            `${st.id}: optional step not on screen (${r.basis}); the next saved step is — skipped`,
          );
          this.record('optional-skipped', st.id, { basis: r.basis, intent: st.intent });
          this.advance();
          this.waits = 1;
          /* this screen has had its wait */ return this.propose(obs, ctx);
        }
        return this.fallback(st, reason);
      }
      return {
        kind: 'decision',
        step: st,
        decision: {
          state,
          next: {
            type: 'act',
            action: modelActionOf(st.action, r.node.ref),
            target: st.intent,
            expectedEffect: st.expectedEffect ?? '',
            requirements: st.requirements,
            checkpoint: false,
          },
        },
        basis: r.basis,
      };
    }
    // capture: every saved target must resolve; the value is whatever the live element shows now.
    const caps: Array<{
      requirementIds: string[];
      subject: string;
      property: string;
      value: string;
      ref: string;
    }> = [];
    for (const c of st.captures) {
      const r = resolveSignature(obs, c.target);
      // RN/WebView bodies can enter the tree a few seconds after the screen: wait longer for capture targets.
      if (r.status !== 'unique') {
        const reason = `${st.id}: capture target ${r.status} — ${r.basis}`;
        if (this.waits++ < (this.consecutiveFallbacks ? 0 : 3))
          return { kind: 'wait', step: st, reason };
        // Transient evidence (a snackbar, a toast) the cold run happened to catch: when the route ahead replays from this
        // screen, skipping the capture is safer than a controller turn — the controller re-doing steps is how a warm run
        // adds a second record and fails on its own doing. The verifier judges from the evidence this run does record.
        // Skip only when the evidence is redundant (every requirement this capture served already has a capture in this
        // run) and the route ahead replays from here; otherwise the controller recovers it from the screenshot (it may not
        // change state while doing so). Joplin's reopened-note body is the case where skipping lost the only evidence.
        const nextAct = this.lock.steps
          .slice(this.cursor + 1, this.cursor + 3)
          .find((x) => x.kind === 'act');
        const redundant = st.captures.every((x) =>
          x.requirementIds.every((id) => ctx.evidenced?.has(id)),
        );
        if (
          redundant &&
          ctx.treeChangedSinceLastAct !== false &&
          nextAct &&
          this.resolvable(nextAct, obs, true)
        ) {
          this.events.push(
            `${st.id}: capture target missing (${r.basis}); redundant evidence skipped — ${nextAct.id} resolves on this screen`,
          );
          this.record('capture-skipped', st.id, {
            basis: r.basis,
            note: 'transient evidence the cold run caught; every requirement it served has evidence in this run',
          });
          this.advance();
          return this.propose(obs, ctx);
        }
        return this.fallback(
          st,
          ctx.treeChangedSinceLastAct === false
            ? `${reason}; the tree did not change after the last action (WebView content?) — read the screenshot`
            : reason,
        );
      }
      const value =
        r.node.value !== undefined && r.node.value !== '' ? r.node.value : (r.node.name ?? '');
      caps.push({
        requirementIds: c.requirementIds,
        subject: c.subject,
        property: c.property,
        value: String(value).slice(0, 500),
        ref: r.node.ref,
      });
    }
    return {
      kind: 'decision',
      step: st,
      decision: { state, next: { type: 'capture', captures: caps } },
      basis: 'live values of the saved elements',
    };
  }
  /** Does the next saved non-verify step (within three) resolve strongly on this screen? */
  private nextStrong(obs: Observation): boolean {
    return this.lock.steps
      .slice(this.cursor + 1, this.cursor + 4)
      .some((x) => x.kind !== 'verify' && this.resolvable(x, obs, true));
  }
  private fallback(step: LockStep, reason: string): Proposal {
    this.fallbacks++;
    this.consecutiveFallbacks++;
    this.waits = 0;
    this.record('controller', step.id, {
      why: reason,
      intent:
        step.kind === 'act'
          ? step.intent
          : step.kind === 'capture'
            ? step.captures.map((c) => `${c.subject} ${c.property}`).join(', ')
            : step.id,
    });
    return { kind: 'fallback', step, reason };
  }
  /** After a controller fallback on a capture step: did the controller record captures for every requirement the saved step served? */
  fallbackCoversSavedCapture(recordedRequirementIds: string[]): boolean {
    const st = this.step;
    if (!st || st.kind !== 'capture') return false;
    const need = new Set(st.captures.flatMap((c) => c.requirementIds));
    return [...need].every((id) => recordedRequirementIds.includes(id));
  }
  /** After a controller fallback: did its action hit the saved element with the saved action kind? Then the step is achieved. */
  fallbackHitsSavedStep(actionKind: string, node: UiNode | undefined, obs: Observation): boolean {
    const st = this.step;
    if (!st || st.kind !== 'act' || !st.target || !node) return false;
    if (st.action.kind !== actionKind) return false;
    const r = resolveSignature(obs, st.target);
    if (r.status === 'unique') return r.node.ref === node.ref;
    // The step fell back because its target was ambiguous (two "Add" buttons): the controller picking one of those
    // candidates with the saved action is the step done — replaying it again would act twice (a second record).
    return r.status === 'ambiguous' && r.candidates.some((c) => c.ref === node.ref);
  }
}

/** A saved Surface action → the model action that replays it (the engine runs it through toAction like a model answer). */
export function modelActionOf(a: Record<string, unknown>, ref: string | null): ModelAction {
  const kind =
    a.kind === 'tap' && a.fingers === 2
      ? 'twoFingerTap'
      : a.kind === 'tap' && Number(a.taps ?? 0) >= 3
        ? 'tripleTap'
        : a.kind === 'tap' && a.double
          ? 'doubleTap'
          : a.kind === 'tap' && a.long
            ? 'longPress'
            : a.kind;
  return {
    kind: kind as ModelAction['kind'],
    ref,
    text: (a.text as string) ?? (a.value as string) ?? null,
    submit: (a.submit as boolean) ?? null,
    direction: (a.direction as ModelAction['direction']) ?? null,
    url: (a.url as string) ?? null,
    ms: (a.ms as number) ?? null,
    credential: (a.credential as string) ?? null,
    field: (a.field as 'username' | 'password') ?? null,
    cell: null,
    to: (a.to as number) ?? null,
    toRef: null,
    toCell: null,
    box: null,
    path: null,
    distance: null,
    hold: (a.hold as boolean) ?? null,
    zoom: (a.zoom as number) ?? null,
    degrees: (a.degrees as number) ?? null,
    edge: (a.edge as ModelAction['edge']) ?? null,
    op: (a.op as ModelAction['op']) ?? null,
  };
}
