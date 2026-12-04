// Screen queries of a device test (`screen` in a test from @testsy-ai/mobile), as in e2e and Playwright: getByTestId,
// getByRole, getByText and getByLabel return a locator that finds its element again each time it is used, on the screen
// as it is then (the accessibility tree), and waits for it. Actions go through the device's Surface; a locator matches
// one element (strict), or the one .first() / .nth(i) picks.
import type { Action, Observation, Surface, UiNode, UiRole } from '../surface.js';

export type TextMatch = string | RegExp;
type Query =
  | { by: 'testId'; id: TextMatch }
  | { by: 'role'; role: string; name?: TextMatch; exact?: boolean }
  | { by: 'text'; text: TextMatch; exact?: boolean }
  | { by: 'label'; label: TextMatch; exact?: boolean };

/** e2e's and the web's role names → the tree's roles. */
const ROLES: Record<string, UiRole[]> = {
  button: ['button'],
  link: ['link'],
  text: ['text'],
  heading: ['text'],
  statictext: ['text'],
  textbox: ['textfield', 'securefield'],
  textfield: ['textfield', 'securefield'],
  searchbox: ['textfield'],
  securefield: ['securefield'],
  image: ['image'],
  img: ['image'],
  switch: ['switch'],
  checkbox: ['checkbox'],
  radio: ['radio'],
  slider: ['slider'],
  tab: ['tab'],
  listitem: ['cell'],
  cell: ['cell'],
  list: ['list'],
  scrollview: ['scroll', 'list'],
  picker: ['picker'],
  alert: ['alert'],
  dialog: ['dialog', 'alert'],
  keyboard: ['keyboard'],
};

const norm = (s: string) => s.replace(/\s+/g, ' ').trim();
/** Like Playwright: a string matches anywhere, ignoring case and runs of spaces, unless exact; a RegExp is tested as is. */
export function textMatches(actual: string | undefined, want: TextMatch, exact = false): boolean {
  if (actual === undefined) return false;
  if (want instanceof RegExp) return want.test(actual);
  return exact
    ? norm(actual) === norm(want)
    : norm(actual).toLowerCase().includes(norm(want).toLowerCase());
}
/** A test id as the app set it: iOS accessibilityIdentifier, Android resource-id with or without `<package>:id/`. */
export function idMatches(id: string | undefined, want: TextMatch): boolean {
  if (!id) return false;
  if (want instanceof RegExp) return want.test(id) || want.test(id.replace(/^[\w.]+:id\//, ''));
  return id === want || id.endsWith(`:id/${want}`);
}
const flat = (n: UiNode): UiNode[] => [n, ...(n.children ?? []).flatMap(flat)];
/** What a person reads on the element: its text or label, else its value. */
export const textOf = (n: UiNode): string => n.name ?? n.value ?? '';

export function queryMatches(q: Query, n: UiNode): boolean {
  switch (q.by) {
    case 'testId':
      return idMatches(n.id, q.id);
    case 'role': {
      const roles = ROLES[q.role.toLowerCase()] ?? [q.role as UiRole];
      return (
        roles.includes(n.role) &&
        (q.name === undefined ||
          textMatches(n.name, q.name, q.exact) ||
          textMatches(n.value, q.name, q.exact))
      );
    }
    case 'text':
      return (
        n.role !== 'textfield' &&
        n.role !== 'securefield' &&
        (textMatches(n.name, q.text, q.exact) || textMatches(n.value, q.text, q.exact))
      );
    case 'label':
      return textMatches(n.name, q.label, q.exact ?? true);
  }
}
export function describeQuery(q: Query): string {
  const t = (v: TextMatch) => (v instanceof RegExp ? String(v) : JSON.stringify(v));
  switch (q.by) {
    case 'testId':
      return `getByTestId(${t(q.id)})`;
    case 'role':
      return `getByRole(${JSON.stringify(q.role)}${q.name !== undefined ? `, ${t(q.name)}` : ''})`;
    case 'text':
      return `getByText(${t(q.text)})`;
    case 'label':
      return `getByLabel(${t(q.label)})`;
  }
}

/** What a locator needs from its test: the device surface, the action timeout, a way to log and to close the keyboard. */
export interface ScreenSession {
  surface: () => Surface;
  actionTimeout: number;
  log: (m: string) => void;
  /** The text is a password handed out by credential(): typed as a secret (never logged). */
  isSecret?: (text: string) => boolean;
}

const visible = (n: UiNode, obs: Observation) => {
  const b = n.bounds,
    cx = b.x + b.w / 2,
    cy = b.y + b.h / 2;
  return b.w > 0 && b.h > 0 && cx >= 0 && cy >= 0 && cx <= obs.viewport.w && cy <= obs.viewport.h;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const focusedField = (n: UiNode): boolean =>
  ((n.role === 'textfield' || n.role === 'securefield') && !!n.state.focused) ||
  (n.children ?? []).some(focusedField);

const KEYS: Record<string, string> = {
  enter: 'enter',
  return: 'enter',
  tab: 'tab',
  escape: 'escape',
  backspace: 'delete',
  delete: 'delete',
  space: 'space',
};

export class MobileLocator {
  constructor(
    private s: ScreenSession,
    private q: Query,
    private pick: { index?: number; last?: boolean; hasText?: TextMatch } = {},
  ) {}
  toString() {
    const p = this.pick;
    return `screen.${describeQuery(this.q)}${p.hasText !== undefined ? `.filter({ hasText: ${String(p.hasText)} })` : ''}${p.last ? '.last()' : p.index !== undefined ? (p.index === 0 ? '.first()' : `.nth(${p.index})`) : ''}`;
  }
  nth(i: number) {
    return new MobileLocator(this.s, this.q, { ...this.pick, index: i, last: false });
  }
  first() {
    return this.nth(0);
  }
  last() {
    return new MobileLocator(this.s, this.q, { ...this.pick, last: true, index: undefined });
  }
  filter(o: { hasText?: TextMatch }) {
    return new MobileLocator(this.s, this.q, {
      ...this.pick,
      ...(o.hasText !== undefined ? { hasText: o.hasText } : {}),
    });
  }

  /** Every element on the screen now that matches, in tree order (visible ones only). */
  private all(obs: Observation): UiNode[] {
    let ns = flat(obs.tree).filter((n) => queryMatches(this.q, n) && visible(n, obs));
    const ht = this.pick.hasText;
    if (ht !== undefined)
      ns = ns.filter((n) => [n, ...flat(n)].some((m) => textMatches(textOf(m), ht)));
    return ns;
  }
  private chosen(obs: Observation): { node: UiNode | null; count: number } {
    const ns = this.all(obs);
    if (this.pick.last) return { node: ns[ns.length - 1] ?? null, count: ns.length };
    if (this.pick.index !== undefined)
      return { node: ns[this.pick.index] ?? null, count: ns.length };
    return { node: ns.length === 1 ? ns[0]! : null, count: ns.length };
  }
  /** The one element, waiting for it; with the keyboard up and no match, the keyboard is closed once and the screen read again. */
  private async element(
    o: { timeout?: number; enabled?: boolean } = {},
  ): Promise<{ node: UiNode; obs: Observation }> {
    const end = Date.now() + (o.timeout ?? this.s.actionTimeout);
    let closedKeyboard = false,
      last = { count: 0, enabled: true };
    for (;;) {
      const obs = await this.s.surface().observe();
      const { node, count } = this.chosen(obs);
      last = { count, enabled: node?.state.enabled ?? true };
      if (node && (!o.enabled || node.state.enabled)) return { node, obs };
      if (count > 1 && this.pick.index === undefined && !this.pick.last)
        throw new Error(
          `${this} matches ${count} elements: pick one with .first(), .nth(i) or a narrower query`,
        );
      if (!node && !closedKeyboard && (obs.keyboardVisible || focusedField(obs.tree))) {
        closedKeyboard = true;
        this.s.log(`${this}: not on screen while the keyboard is up; closing the keyboard`);
        await this.s
          .surface()
          .act({ kind: 'device', op: 'hideKeyboard' })
          .catch(() => undefined);
        continue;
      }
      if (Date.now() >= end) break;
      await sleep(300);
    }
    throw new Error(
      last.count && !last.enabled ? `${this} stayed disabled` : `${this} is not on the screen`,
    );
  }
  private async act(a: Action, what: string) {
    const r = await this.s.surface().act(a);
    if (!r.applied) throw new Error(`${this}.${what}: ${r.error ?? 'not applied'}`);
  }

  async tap(o: { timeout?: number } = {}) {
    const { node } = await this.element({ ...o, enabled: true });
    await this.act({ kind: 'tap', ref: node.ref }, 'tap()');
  }
  async longPress(o: { timeout?: number } = {}) {
    const { node } = await this.element({ ...o, enabled: true });
    await this.act({ kind: 'tap', ref: node.ref, long: true }, 'longPress()');
  }
  async doubleTap(o: { timeout?: number } = {}) {
    const { node } = await this.element({ ...o, enabled: true });
    await this.act({ kind: 'tap', ref: node.ref, double: true }, 'doubleTap()');
  }
  /** Replaces the field's text: cleared, then typed. A password from credential() is typed as a secret. */
  async fill(text: string, o: { timeout?: number } = {}) {
    let { node } = await this.element({ ...o, enabled: true });
    if (node.value) {
      await this.act({ kind: 'clear', ref: node.ref }, 'fill()');
      node = (await this.element(o)).node;
    }
    await this.act(
      { kind: 'type', ref: node.ref, text, ...(this.s.isSecret?.(text) ? { secret: true } : {}) },
      'fill()',
    );
  }
  async clear(o: { timeout?: number } = {}) {
    const { node } = await this.element(o);
    await this.act({ kind: 'clear', ref: node.ref }, 'clear()');
  }
  /** A key on the keyboard, with this element's field focused: Enter, Tab, Escape, Backspace, Space. */
  async press(key: string, o: { timeout?: number } = {}) {
    await this.element(o);
    const k = KEYS[key.toLowerCase()];
    if (!k)
      throw new Error(
        `${this}.press(${JSON.stringify(key)}): keys are Enter, Tab, Escape, Backspace, Space`,
      );
    await this.act({ kind: 'device', op: 'pressKey', value: k }, `press(${JSON.stringify(key)})`);
  }
  async swipe(direction: 'up' | 'down' | 'left' | 'right', o: { timeout?: number } = {}) {
    const { node } = await this.element(o);
    await this.act({ kind: 'swipe', ref: node.ref, direction }, `swipe(${direction})`);
  }
  /** Scrolls until this element's text is on the screen (getByText / getByLabel / a role with a name). */
  async scrollIntoView(o: { direction?: 'up' | 'down' } = {}) {
    if ((await this.count()) > 0) return;
    const q = this.q,
      t =
        q.by === 'text'
          ? q.text
          : q.by === 'label'
            ? q.label
            : q.by === 'role'
              ? q.name
              : undefined;
    if (typeof t !== 'string')
      throw new Error(
        `${this}.scrollIntoView(): needs a text to look for (getByText, getByLabel, getByRole with a name)`,
      );
    await this.act(
      { kind: 'scrollTo', text: t, ...(o.direction ? { direction: o.direction } : {}) },
      'scrollIntoView()',
    );
  }

  async count() {
    return this.all(await this.s.surface().observe()).length;
  }
  async isVisible() {
    return !!this.chosen(await this.s.surface().observe()).node;
  }
  async isHidden() {
    return !(await this.isVisible());
  }
  async waitFor(o: { state?: 'visible' | 'hidden'; timeout?: number } = {}) {
    const end = Date.now() + (o.timeout ?? this.s.actionTimeout),
      want = (o.state ?? 'visible') === 'visible';
    for (;;) {
      if ((await this.isVisible()) === want) return;
      if (Date.now() >= end)
        throw new Error(
          `${this} did not become ${want ? 'visible' : 'hidden'} in ${o.timeout ?? this.s.actionTimeout} ms`,
        );
      await sleep(300);
    }
  }
  async textContent() {
    return textOf((await this.element()).node);
  }
  async innerText() {
    return this.textContent();
  }
  async allInnerTexts() {
    return this.all(await this.s.surface().observe()).map(textOf);
  }
  async allTextContents() {
    return this.allInnerTexts();
  }
  async inputValue() {
    const n = (await this.element()).node;
    return n.value ?? '';
  }
  async isChecked() {
    const n = (await this.element()).node;
    return !!(n.state.checked ?? n.state.selected ?? /^(on|1|true|checked)$/i.test(n.value ?? ''));
  }
  async isEnabled() {
    return (await this.element()).node.state.enabled;
  }
  async isDisabled() {
    return !(await this.isEnabled());
  }
  /** id, role, name, value, or a platform attribute (Android: cls, pkg; iOS: traits). */
  async getAttribute(name: string) {
    const n = (await this.element()).node;
    const v =
      name === 'id'
        ? n.id
        : name === 'role'
          ? n.role
          : name === 'name'
            ? n.name
            : name === 'value'
              ? n.value
              : n.attrs?.[name];
    return v === undefined ? null : String(v);
  }
}

/** `screen` of a device test. */
export class MobileScreen {
  constructor(private s: ScreenSession) {}
  getByTestId(id: TextMatch) {
    return new MobileLocator(this.s, { by: 'testId', id });
  }
  getByRole(role: string, name?: TextMatch | { name?: TextMatch; exact?: boolean }) {
    const o =
      name === undefined || typeof name === 'string' || name instanceof RegExp ? { name } : name;
    return new MobileLocator(this.s, {
      by: 'role',
      role,
      ...(o.name !== undefined ? { name: o.name } : {}),
      ...('exact' in o ? { exact: o.exact } : {}),
    });
  }
  getByText(text: TextMatch, o: { exact?: boolean } = {}) {
    return new MobileLocator(this.s, { by: 'text', text, ...o });
  }
  getByLabel(label: TextMatch, o: { exact?: boolean } = {}) {
    return new MobileLocator(this.s, { by: 'label', label, ...o });
  }
  /** The screen as the model sees it: one line per element (role, name, value, id, state, place). */
  async describe(): Promise<string> {
    const { describeForModel } = await import('../brain/observe.js');
    const d = describeForModel(await this.s.surface().observe());
    return [d.summary, ...d.elements].join('\n');
  }
}
