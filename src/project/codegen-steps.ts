/**
 * One exported step as code: the locator for the element a step acted on, and the action, in the export's format
 * (Playwright's `page` for Testsy and Playwright tests, e2e's `screen` and `app` for e2e tests). See codegen.ts.
 */
import type { StepSignature } from '../warm/schema.js';

export type ExportFormat = 'testsy' | 'playwright' | 'e2e';
/** Observation by id (s5), for the elements around the one a step acted on. */
export type ObservationById = (id: string) => any | null;

export const q = (s: string) => JSON.stringify(s);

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

/** e2e's closed role vocabulary (@e2e-dev/core `Role`): a role outside it is a type error there. */
const E2E_ROLES = new Set(
  'button link textbox searchbox combobox listbox option checkbox radio radiogroup switch slider spinbutton progressbar meter image img heading tab tablist tabpanel menu menubar menuitem menuitemcheckbox menuitemradio toolbar tooltip tree treeitem list listitem table grid row rowgroup rowheader cell gridcell columnheader separator group article figure form status alert dialog alertdialog main navigation banner contentinfo complementary region'.split(
    ' ',
  ),
);

/**
 * The same locator on e2e's `screen`: test id, role and name, label or text queries carry over as written; e2e has no
 * CSS locator and a closed role vocabulary, so a target found only by CSS, or by a role outside it, is null (the agent
 * does that step).
 */
export function e2eLocatorCode(s: StepSignature): string | null {
  const pw = locatorCode(s);
  if (pw.startsWith('page.locator(')) return null;
  const role = /^page\.getByRole\("([^"]+)"/.exec(pw)?.[1];
  if (role && !E2E_ROLES.has(role)) return null;
  return pw.replace(/^page\./, 'screen.');
}

/** One engine action as Playwright code, or null when it is a gesture only the agent replays. */
export function actionCode(
  step: any,
  traceEntry: any,
  observation: ObservationById,
  format: ExportFormat,
  baseURL?: string,
): string | null {
  const a = step.action ?? {};
  if (format === 'e2e') return e2eActionCode(step, traceEntry, observation, baseURL);
  const pw = format === 'playwright';
  const secret = (name: string, field: string) =>
    pw
      ? `process.env.${name.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_${field.toUpperCase()}!`
      : `credential(${q(name)}).${field}`;
  const loc = step.target
    ? nthAmong(locatorCode(step.target), step, traceEntry, observation)
    : null;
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
      const pos = clickPosition(step, traceEntry, observation);
      if (pos) opts.push(pos);
      const o = opts.length ? `{ ${opts.join(', ')} }` : '';
      return `await ${loc}.${a.count === 2 ? 'dblclick' : 'click'}(${a.count === 3 ? `{ clickCount: 3${opts.length ? ', ' + opts.join(', ') : ''} }` : o});`;
    }
    default:
      return null;
  }
}

export function relativeUrl(url: string, baseURL?: string) {
  if (!baseURL) return url;
  const b = baseURL.replace(/\/$/, '');
  return url.startsWith(b + '/') || url === b ? url.slice(b.length) || '/' : url;
}

/**
 * A role-and-name or text locator that more than one element on the page answers to (a "Suspend" button on every row)
 * fails as ambiguous: it gets `.nth(i)`, the acted element's place among them in document order on the page the run
 * acted on.
 */
function nthAmong(loc: string, step: any, traceEntry: any, observation: ObservationById): string {
  if (!/^(page|screen)\.getBy(Role|Text)\(/.test(loc) || /\.(nth|filter|first)\(/.test(loc))
    return loc;
  const els: any[] | undefined = traceEntry?.before
    ? observation(traceEntry.before)?.elements
    : undefined;
  const me = els?.find((e) => e.ref === step.action?.ref);
  if (!els || !me) return loc;
  const key = (e: any) => [e.tag, e.role ?? '', String(e.name ?? e.text ?? '').trim()].join('|');
  const same = els
    .filter((e) => key(e) === key(me))
    .sort((a, b) => (a.at?.[1] ?? 0) - (b.at?.[1] ?? 0) || (a.at?.[0] ?? 0) - (b.at?.[0] ?? 0));
  return same.length > 1 ? `${loc}.nth(${same.indexOf(me)})` : loc;
}

/** Where in its element a click landed (a list row clicked at its text), as a `position` option, or null. */
function clickPosition(step: any, traceEntry: any, observation: ObservationById) {
  const a = step.action ?? {};
  const at =
    a.viaCoordinates ??
    (traceEntry?.metadata?.click_x !== undefined && step.target?.role === 'listitem'
      ? { x: traceEntry.metadata.click_x, y: traceEntry.metadata.click_y }
      : null);
  if (!at || !traceEntry?.before || !a.ref) return null;
  const el = observation(traceEntry.before)?.elements?.find((e: any) => e.ref === a.ref);
  return el?.at
    ? `position: { x: ${Math.round(at.x - el.at[0])}, y: ${Math.round(at.y - el.at[1])} }`
    : null;
}

/** One engine action as e2e code (its `screen`, `app` and `credentials`), or null when the agent should do it. */
function e2eActionCode(
  step: any,
  traceEntry: any,
  observation: ObservationById,
  baseURL?: string,
): string | null {
  const a = step.action ?? {};
  const found = step.target ? e2eLocatorCode(step.target) : null;
  const loc = found && nthAmong(found, step, traceEntry, observation);
  switch (a.type) {
    case 'fill':
      return loc && `await ${loc}.fill(${q(a.text ?? '')});`;
    case 'fill_credential':
      return (
        loc &&
        `await ${loc}.fill(credentials.user(${q(a.credential)}).${a.field === 'password' ? 'password' : 'username'});`
      );
    case 'select':
      return loc && `await ${loc}.selectOption({ label: ${q(a.option)} });`;
    case 'check':
      return loc && `await ${loc}.${a.checked === false ? 'uncheck' : 'check'}();`;
    case 'hover':
      return loc && `await ${loc}.hover();`;
    case 'press':
      return loc && `await ${loc}.press(${q(a.key)});`;
    case 'back':
      return `await app.back();`;
    case 'wait':
      return `await new Promise((done) => setTimeout(done, ${(a.seconds ?? 1) * 1000}));`;
    case 'open':
    case 'revisit':
      return `await app.open(${q(relativeUrl(a.url, baseURL))});`;
    case 'click_at':
      return `await screen.tapAt({ x: ${Math.round(a.x)}, y: ${Math.round(a.y)} });`;
    case 'click': {
      if (!loc || a.count === 3) return null;
      const opts: string[] = [];
      if (a.modifiers?.length) opts.push(`modifiers: ${JSON.stringify(a.modifiers)}`);
      const pos = clickPosition(step, traceEntry, observation);
      if (pos) opts.push(pos);
      const o = opts.length ? `{ ${opts.join(', ')} }` : '';
      const verb = a.button === 'right' ? 'secondaryTap' : a.count === 2 ? 'dblclick' : 'click';
      return `await ${loc}.${verb}(${o});`;
    }
    default:
      return null;
  }
}
