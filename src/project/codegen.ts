/**
 * Exporting a passed run as a test file. Input: the run's warm lock (the steps that mattered, each bound to the
 * element it used), its trace (what each step meant, where a click landed) and its captures (the values checks were
 * decided on). Output: a `.testsy.ts` file where each part of the plan is an `agent.act(goal, exact steps)` (the agent
 * takes over only if the exact steps stop working), each value the run read is an `expect`, and each check is an
 * `agent.assert` that keeps its screenshot as proof. `format: 'playwright'` writes a plain Playwright test instead.
 */
import type { StepSignature, WarmLock } from '../warm/schema.js';

export interface ExportInput {
  lock: WarmLock;
  trace: any[];
  captures: any[];
  /** Observation by id (s5), for the box of an element a click landed in. */
  observation: (id: string) => any | null;
  name: string;
  baseURL?: string;
  format?: 'testsy' | 'playwright';
}
export interface ExportResult {
  code: string;
  /** Steps exported as the agent's job, with why: what a person may want to write by hand. */
  agentOnly: string[];
  dropped: string[];
}

const q = (s: string) => JSON.stringify(s);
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
      (prev.action?.count ?? 1) === 1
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
      prev.target.structureKey !== s.target?.structureKey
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
const NAMED_ROLES = new Set([
  'button',
  'link',
  'tab',
  'menuitem',
  'option',
  'checkbox',
  'radio',
  'heading',
  'switch',
  'treeitem',
]);

/** Playwright locator code for an element signature: test id, then role and name, then text, then CSS. */
export function locatorCode(s: StepSignature): string {
  // The signature's ordinal counts elements of the same structure, not of the same role and name: it applies only to
  // locators that select by structure (a test id with no text, CSS). Elsewhere an ambiguous locator fails loudly.
  const nth = s.ordinal ? `.nth(${s.ordinal})` : '';
  const text = s.text?.trim();
  if (s.sig?.testid)
    return (
      `page.getByTestId(${q(s.sig.testid)})` + (text ? `.filter({ hasText: ${q(text)} })` : nth)
    );
  if (s.role && s.name) return `page.getByRole(${q(s.role)}, { name: ${q(s.name)}, exact: true })`;
  if (s.role && text && NAMED_ROLES.has(s.role) && text.length <= 80)
    return `page.getByRole(${q(s.role)}, { name: ${q(text)} })`;
  if (s.sig?.id && /^[A-Za-z][\w-]*$/.test(s.sig.id)) return `page.locator(${q('#' + s.sig.id)})`;
  if (s.sig?.attrName) return `page.locator(${q(`${s.tag}[name="${s.sig.attrName}"]`)})` + nth;
  if (text && text.length <= 80) return `page.getByText(${q(text)}, { exact: true })`;
  const cls = (s.sig?.classes ?? [])
    .filter((c) => /^[A-Za-z][\w-]*$/.test(c))
    .map((c) => '.' + c)
    .join('');
  return `page.locator(${q(s.tag + cls)})` + (s.ordinal ? nth : '.first()');
}

/** One engine action as Playwright code, or null when it is a gesture only the agent replays. */
function actionCode(
  step: any,
  traceEntry: any,
  observation: ExportInput['observation'],
  pw: boolean,
): string | null {
  const a = step.action ?? {};
  const secret = (name: string, field: string) =>
    pw
      ? `process.env.${name.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_${field.toUpperCase()}!`
      : `credential(${q(name)}).${field}`;
  const loc = step.target ? locatorCode(step.target) : null;
  switch (a.type) {
    case 'fill':
      return loc && `await ${loc}.fill(${q(a.text ?? '')});`;
    case 'fill_credential':
      return (
        loc &&
        `await ${loc}.fill(${secret(a.credential, a.field === 'password' ? 'password' : 'username')});`
      );
    case 'select':
      return loc && `await ${loc}.selectOption({ label: ${q(a.option)} });`;
    case 'check':
      return loc && `await ${loc}.${a.checked === false ? 'uncheck' : 'check'}();`;
    case 'hover':
      return loc && `await ${loc}.hover();`;
    case 'press':
      return loc ? `await ${loc}.press(${q(a.key)});` : `await page.keyboard.press(${q(a.key)});`;
    case 'type_text':
      return `await page.keyboard.type(${q(a.text)});`;
    case 'back':
      return `await page.goBack();`;
    case 'wait':
      return `await page.waitForTimeout(${(a.seconds ?? 1) * 1000});`;
    case 'scroll':
      return `await page.mouse.wheel(0, ${a.direction === 'up' ? -600 : 600});`;
    case 'open':
    case 'revisit':
      return `await page.goto(${q(a.url)});`;
    case 'click_at':
      return `await page.mouse.click(${Math.round(a.x)}, ${Math.round(a.y)});`;
    case 'click': {
      if (!loc) return null;
      const opts: string[] = [];
      if (a.button && a.button !== 'left') opts.push(`button: ${q(a.button)}`);
      if (a.modifiers?.length) opts.push(`modifiers: ${JSON.stringify(a.modifiers)}`);
      const at =
        a.viaCoordinates ??
        (traceEntry?.metadata?.click_x !== undefined && step.target?.role === 'listitem'
          ? { x: traceEntry.metadata.click_x, y: traceEntry.metadata.click_y }
          : null);
      if (at && traceEntry?.before && a.ref) {
        const el = observation(traceEntry.before)?.elements?.find((e: any) => e.ref === a.ref);
        if (el?.at)
          opts.push(
            `position: { x: ${Math.round(at.x - el.at[0])}, y: ${Math.round(at.y - el.at[1])} }`,
          );
      }
      const o = opts.length ? `{ ${opts.join(', ')} }` : '';
      return `await ${loc}.${a.count === 2 ? 'dblclick' : 'click'}(${a.count === 3 ? `{ clickCount: 3${opts.length ? ', ' + opts.join(', ') : ''} }` : o});`;
    }
    default:
      return null;
  }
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
    const t = ordered.find((t) => {
      const own = t.text?.trim();
      return !!own && (line === own || line.includes(own));
    });
    if (t) out.push([t, line]);
  }
  return out.slice(0, 3);
}

function relativeUrl(url: string, baseURL?: string) {
  if (!baseURL) return url;
  const b = baseURL.replace(/\/$/, '');
  return url.startsWith(b + '/') || url === b ? url.slice(b.length) || '/' : url;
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

export function exportTest(i: ExportInput): ExportResult {
  const pw = i.format === 'playwright';
  const obligations = new Map<string, any>(i.lock.contract.obligations.map((o: any) => [o.id, o]));
  const traceById = new Map<string, any>(
    i.trace.filter((t) => t.op === 'act').map((t) => [t.id, t]),
  );
  const captureById = new Map<string, any>(i.captures.map((c) => [c.id, c]));
  const body: string[] = [];
  const agentOnly: string[] = [],
    dropped: string[] = [];
  const say = (line = '') => body.push(line ? '  ' + line : '');
  say(`await page.goto(${q(relativeUrl(i.lock.request.url, i.baseURL))});`);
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
    if (pw) {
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
      const code = actionCode(s, t, i.observation, pw);
      const what = t?.intent?.description ?? s.reason ?? s.action?.type;
      if (code) group.lines.push(code);
      else {
        agentOnly.push(`${what} (${s.action?.type})`);
        if (pw)
          group.lines.push(
            `// TODO: ${what} (a ${s.action?.type} the engine performed; write it by hand)`,
          );
        else {
          // A gesture Playwright code cannot express well: the agent does this part.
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
    for (const [t, v] of checks)
      say(
        `await expect(${locatorCode(t)}).toContainText(${q(v)}${wait ? `, { timeout: ${wait} }` : ''}); // ${s.name}`,
      );
    if (!checks.length && !pw)
      say(`// ${s.name}: read from the screen (${s.subject}, ${s.property}); checked below`);
    for (const r of s.requirements)
      if (
        lastCapture.get(r) === n &&
        !asserted.has(r) &&
        obligations.get(r)?.kind === 'observation'
      ) {
        asserted.add(r);
        if (pw) say(`// check: ${obligations.get(r).requirement}`);
        else say(`await agent.assert(${q(obligations.get(r).requirement)});`);
      }
  });
  flush();
  for (const [id, o] of obligations)
    if (o.kind === 'observation' && !asserted.has(id)) {
      say();
      say(pw ? `// check: ${o.requirement}` : `await agent.assert(${q(o.requirement)});`);
    }
  const needsCredential = body.some((l) => l.includes('credential('));
  const head = pw
    ? [`import { test, expect } from '@playwright/test';`]
    : [`import { test } from '@testsy-ai/testsy';`];
  const scenario = i.lock.request.scenario
    .split('\n')
    .map((l) => ' * ' + l)
    .join('\n');
  const args = pw ? '{ page }' : `{ page, agent, expect${needsCredential ? ', credential' : ''} }`;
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
