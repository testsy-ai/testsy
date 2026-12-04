/**
 * Exporting a passed run as a test file. Input: the run's warm lock (the steps that mattered, each bound to the
 * element it used), its trace (what each step meant, where a click landed) and its captures (the values checks were
 * decided on). Output: a `.testsy.ts` file where each part of the plan is an `agent.act(goal, exact steps)` (the agent
 * takes over only if the exact steps stop working), each value the run read is an `expect`, and each check is an
 * `agent.assert` that keeps its screenshot as proof. `format: 'playwright'` writes a plain Playwright test instead, and
 * `format: 'e2e'` a test for e2e (github.com/tester-army/e2e): exact steps on its `screen` locators, a step its
 * locators cannot express as `agent.act`, each check as `agent.assert`.
 */
import type { StepSignature, WarmLock } from '../warm/schema.js';
import {
  actionCode,
  e2eLocatorCode,
  locatorCode,
  q,
  relativeUrl,
  type ExportFormat,
} from './codegen-steps.js';

export { e2eLocatorCode, locatorCode, type ExportFormat } from './codegen-steps.js';

export interface ExportInput {
  lock: WarmLock;
  trace: any[];
  captures: any[];
  /** Observation by id (s5), for the box of an element a click landed in. */
  observation: (id: string) => any | null;
  name: string;
  baseURL?: string;
  format?: ExportFormat;
}
export interface ExportResult {
  code: string;
  /** Steps exported as the agent's job, with why: what a person may want to write by hand. */
  agentOnly: string[];
  dropped: string[];
}

const NO_EFFECT =
  /no (observed|visible) effect|had no effect|none-observed|did not (change|work|toggle)|nothing (changed|happened)/i;
const UNDO = /\b(restore|undo|revert|back to)\b/i;
const TOGGLES = new Set(['checkbox', 'switch', 'radio']);
/** Which one of several look-alike elements (two unlabelled checkboxes in one form) a target is. */
const place = (t: any) => t?.anchor?.index ?? t?.ordinal ?? 0;
const sameTarget = (a: any, b: any) =>
  !!a.target &&
  !!b.target &&
  a.target.structureKey === b.target.structureKey &&
  a.target.name === b.target.name &&
  a.target.text === b.target.text &&
  place(a.target) === place(b.target);

/**
 * The steps worth keeping: the run's exploration is left out, meaning steps it saw do nothing, a toggle it undid
 * (the same checkbox clicked twice in a row, or a step whose purpose was to restore what the one before changed), and
 * a click it immediately repeated through another element showing the same text.
 */
export function keptSteps(
  steps: any[],
  trace: Map<string, any>,
): { kept: any[]; dropped: string[] } {
  const drop = new Map<number, string>();
  const what = (s: any) => trace.get(s.id)?.intent?.description ?? s.action?.type;
  // The run saw the step change the page: the next turn confirmed its effect, or elements appeared or went. A step
  // that did something is never an attempt the next one replaced, even on the same element (a calendar's next-month
  // arrow pressed twice to go two months on).
  const didSomething = (s: any) => {
    const t = trace.get(s.id);
    return (
      t?.effect?.assessment === 'confirmed' ||
      !!t?.changes?.appeared?.length ||
      !!t?.changes?.disappeared?.length
    );
  };
  steps.forEach((s, n) => {
    if (s.kind !== 'act') return;
    if (NO_EFFECT.test(s.expect?.outcome ?? ''))
      drop.set(n, `${s.id}: ${what(s)} (the run saw it do nothing)`);
    const prev = n > 0 ? steps[n - 1] : null;
    if (
      prev?.kind === 'act' &&
      !drop.has(n - 1) &&
      prev.action?.type === 'click' &&
      s.action?.type === 'click' &&
      sameTarget(prev, s) &&
      (TOGGLES.has(s.target?.role) || UNDO.test(what(s)) || UNDO.test(s.expect?.outcome ?? ''))
    ) {
      drop.set(n - 1, `${prev.id}: ${what(prev)} (undone by the next step)`);
      drop.set(n, `${s.id}: ${what(s)} (undid the step before)`);
    }
    // The same element clicked twice in a row (not a toggle): the second click, often at another spot, replaced the first.
    else if (
      prev?.kind === 'act' &&
      !drop.has(n - 1) &&
      prev.action?.type === 'click' &&
      s.action?.type === 'click' &&
      prev.requirements?.[0] === s.requirements?.[0] &&
      sameTarget(prev, s) &&
      !TOGGLES.has(s.target?.role) &&
      (prev.action?.count ?? 1) === 1 &&
      !didSomething(prev)
    )
      drop.set(n - 1, `${prev.id}: ${what(prev)} (an attempt the next step replaced)`);
    // The same thing clicked through another element right after (a label, then its row): the first was an attempt.
    else if (
      prev?.kind === 'act' &&
      !drop.has(n - 1) &&
      prev.action?.type === 'click' &&
      s.action?.type === 'click' &&
      prev.requirements?.[0] === s.requirements?.[0] &&
      !!prev.target?.text?.trim() &&
      prev.target.text.trim() === s.target?.text?.trim() &&
      prev.target.structureKey !== s.target?.structureKey &&
      !didSomething(prev)
    )
      drop.set(n - 1, `${prev.id}: ${what(prev)} (an attempt the next step replaced)`);
  });
  // A toggle clicked an even number of times while working on one part of the plan ends where it started.
  const toggles = new Map<string, number[]>();
  steps.forEach((s, n) => {
    if (
      s.kind !== 'act' ||
      drop.has(n) ||
      s.action?.type !== 'click' ||
      !TOGGLES.has(s.target?.role)
    )
      return;
    const key = [
      s.requirements?.[0],
      s.target.structureKey,
      s.target.name,
      s.target.text,
      place(s.target),
    ].join('\u0000');
    toggles.set(key, [...(toggles.get(key) ?? []), n]);
  });
  for (const ns of toggles.values())
    if (ns.length % 2 === 0)
      for (const n of ns)
        drop.set(n, `${steps[n].id}: ${what(steps[n])} (a toggle the run set back)`);
  return { kept: steps.filter((_, n) => !drop.has(n)), dropped: [...drop.values()] };
}
/**
 * Exact checks for a value the run read: each distinct line of the value (a line inside a longer one is dropped), on
 * the target whose own text it contains, test ids first. A line no target shows is left to the agent.assert.
 */
export function valueChecks(value: string, targets: StepSignature[]): [StepSignature, string][] {
  const lines = [
    ...new Set(
      value
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l && l.length <= 200),
    ),
  ];
  const kept = lines.filter((l) => !lines.some((o) => o !== l && o.includes(l)));
  const ordered = [...targets].sort((a, b) => Number(!!b.sig?.testid) - Number(!!a.sig?.testid));
  const out: [StepSignature, string][] = [];
  for (const line of kept) {
    // An element shows a line when the line is its own text, or its own text and a short part a child element holds
    // (the count in "<strong>1</strong> item left"). A sentence that merely names it (an instruction "pick exactly
    // Trail Mix 500 g" above the option "Trail Mix 500 g") is not on it: that line is left to the assert.
    const t = ordered.find((t) => {
      const own = t.text?.trim();
      return !!own && (line === own || (line.includes(own) && line.length - own.length <= 12));
    });
    if (t) out.push([t, line]);
  }
  return out.slice(0, 3);
}

/**
 * How long an exported check may wait for its value: the cold run read it this long after the action before it (a
 * page that shows a spinner, then the result). Gaps under 4 s fit the usual expect timeout and add nothing; the gap
 * includes the model's own time, so it errs long, which only costs time when the check really fails.
 */
export function checkTimeout(capture: any, trace: any[]): number | undefined {
  const at = Date.parse(capture?.at ?? '');
  if (Number.isNaN(at)) return undefined;
  const before = trace.filter((t) => t.op === 'act' && Date.parse(t.at) < at).at(-1);
  if (!before) return undefined;
  const gap = at - Date.parse(before.at);
  return gap > 4000 ? Math.min(30000, Math.ceil((gap * 1.5) / 1000) * 1000) : undefined;
}

/**
 * An observation the plan holds that is a claim about the page, worth an agent.assert. A plan also lists reading steps
 * ("Identify the member the alert is about", "Read the required date"): instructions that feed later steps, whose
 * values the export already turns into expects. Judged as claims they read as nonsense, so they get no assert.
 */
const READING =
  /^(identify|read|note|find|determine|remember|record|locate|preserve|retain|look up|get)\b/i;
const isClaim = (o: any) =>
  o?.kind === 'observation' && !READING.test(String(o.requirement).trim());

export function exportTest(i: ExportInput): ExportResult {
  const pw = i.format === 'playwright',
    e2e = i.format === 'e2e';
  // Exact steps listed under a comment (Playwright, e2e) or wrapped in agent.act with the agent as fallback (Testsy).
  const plain = pw || e2e;
  const obligations = new Map<string, any>(i.lock.contract.obligations.map((o: any) => [o.id, o]));
  const traceById = new Map<string, any>(
    i.trace.filter((t) => t.op === 'act').map((t) => [t.id, t]),
  );
  const captureById = new Map<string, any>(i.captures.map((c) => [c.id, c]));
  const body: string[] = [];
  const agentOnly: string[] = [],
    dropped: string[] = [];
  const say = (line = '') => body.push(line ? '  ' + line : '');
  const start = q(relativeUrl(i.lock.request.url, i.baseURL));
  say(e2e ? `await app.open(${start});` : `await page.goto(${start});`);
  // The last capture step of each observation check, so its agent.assert follows the values it rests on.
  const { kept, dropped: left } = keptSteps(i.lock.steps, traceById);
  dropped.push(...left);
  const lastCapture = new Map<string, number>();
  kept.forEach((s: any, n) => {
    if (s.kind !== 'act') for (const r of s.requirements) lastCapture.set(r, n);
  });
  const asserted = new Set<string>();
  let group: { req: string; lines: string[]; goals: string[] } | null = null;
  const flush = () => {
    if (!group) return;
    if (!group.lines.length) {
      group = null;
      return;
    }
    const goal = obligations.get(group.req)?.requirement ?? group.goals.join('; ');
    say();
    if (plain) {
      say(`// ${goal}`);
      for (const l of group.lines) say(l);
    } else {
      say(`await agent.act(${q(goal)}, async () => {`);
      for (const l of group.lines) say('  ' + l);
      say(`});`);
    }
    group = null;
  };
  kept.forEach((s: any, n) => {
    if (s.kind === 'act') {
      const t = traceById.get(s.id);
      const req = s.requirements[0] ?? s.id;
      if (group && group.req !== req) flush();
      group ??= { req, lines: [], goals: [] };
      const code = actionCode(s, t, i.observation, i.format ?? 'testsy', i.baseURL);
      const what = t?.intent?.description ?? s.reason ?? s.action?.type;
      if (code) group.lines.push(code);
      else {
        agentOnly.push(`${what} (${s.action?.type})`);
        if (pw)
          group.lines.push(
            `// TODO: ${what} (a ${s.action?.type} the engine performed; write it by hand)`,
          );
        else {
          // A step the exact code cannot express well (a gesture; in e2e, a target only CSS finds): the agent does it.
          flush();
          say();
          say(`await agent.act(${q(what)});`);
        }
      }
      return;
    }
    flush();
    const c =
      captureById.get(s.id) ??
      (s.sourceCaptureIds ?? []).map((id: string) => captureById.get(id)).find(Boolean);
    const checks =
      s.kind === 'capture' && c?.value ? valueChecks(String(c.value), s.targets ?? []) : [];
    const wait = checks.length ? checkTimeout(c, i.trace) : undefined;
    const located = checks
      .map(([t, v]) => [e2e ? e2eLocatorCode(t) : locatorCode(t), v] as const)
      .filter(([loc]) => loc);
    for (const [loc, v] of located)
      say(
        `await expect(${loc}).toContainText(${q(v)}${wait ? `, { timeout: ${wait} }` : ''}); // ${s.name}`,
      );
    if (!located.length && !pw)
      say(`// ${s.name}: read from the screen (${s.subject}, ${s.property}); checked below`);
    for (const r of s.requirements)
      if (lastCapture.get(r) === n && !asserted.has(r) && isClaim(obligations.get(r))) {
        asserted.add(r);
        if (pw) say(`// check: ${obligations.get(r).requirement}`);
        else say(`await agent.assert(${q(obligations.get(r).requirement)});`);
      }
  });
  flush();
  for (const [id, o] of obligations)
    if (isClaim(o) && !asserted.has(id)) {
      say();
      say(pw ? `// check: ${o.requirement}` : `await agent.assert(${q(o.requirement)});`);
    }
  const needsCredential = body.some((l) => /credentials?(\.user)?\(/.test(l));
  const head = pw
    ? [`import { test, expect } from '@playwright/test';`]
    : e2e
      ? [
          `import { test } from '@e2e-dev/web';`,
          `import { expect${needsCredential ? ', credentials' : ''} } from 'e2e';`,
        ]
      : [`import { test } from '@testsy-ai/testsy';`];
  const scenario = i.lock.request.scenario
    .split('\n')
    .map((l) => ' * ' + l)
    .join('\n');
  const args = pw
    ? '{ page }'
    : e2e
      ? '{ app, agent, screen }'
      : `{ page, agent, expect${needsCredential ? ', credential' : ''} }`;
  const code = [
    ...head,
    '',
    `/**`,
    ` * Exported by \`testsy explore\` from a passed run of:`,
    scenario,
    ` */`,
    `test(${q(i.name)}, async (${args}) => {`,
    ...body,
    `});`,
    '',
  ].join('\n');
  return { code, agentOnly, dropped };
}
