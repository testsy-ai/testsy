// Maestro `inspect_screen` compact JSON → UiNode, plus the ref → Maestro selector map.
// Pure functions; tested with recorded fixtures.
import { createHash } from 'node:crypto';
import type { Platform, UiNode, UiRole } from '../../surface.js';
import { clipToScrollers } from '../../surface.js';
import { freeBand } from '../geometry.js';
export { freeBand } from '../geometry.js';

/** One element as `inspect_screen` emits it (abbreviated keys; booleans only when non-default). */
export type MaestroElement = {
  b?: string;
  txt?: string;
  rid?: string;
  a11y?: string;
  hint?: string;
  cls?: string;
  val?: string;
  scroll?: boolean;
  clickable?: boolean;
  checked?: boolean;
  enabled?: boolean;
  focused?: boolean;
  selected?: boolean;
  c?: MaestroElement[];
};
export type MaestroInspect = { ui_schema?: unknown; elements: MaestroElement[] };

/** Maestro selector for an element. `index` disambiguates duplicates; `point` is the bounds-centre fallback. */
export type MaestroSelector = {
  /** A password field: what is typed reads back masked. */ secure?: boolean;
  id?: string;
  text?: string;
  index?: number;
  point: string;
  /** A point near the element's right edge: tapping there puts the caret at the end of a text field (a centre tap lands mid-text and backspaces erase only what is before the caret). */ pointEnd?: string;
  /** Length of the element's current text, for `eraseText`. */ valueLen?: number;
  /** Tap `point`, never the id/text match (the match's centre is the wrong spot). */ pointOnly?: boolean;
  /** Observed bounds (device px / points), for element-relative swipes. */ box?: {
    x: number;
    y: number;
    w: number;
    h: number;
  };
};

export type MappedTree = {
  root: UiNode;
  selectors: Map<string, MaestroSelector>;
  count: number;
  treeHash: string;
};

export function parseBounds(b: string | undefined): { x: number; y: number; w: number; h: number } {
  const m = b ? /\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]/.exec(b) : null;
  if (!m) return { x: 0, y: 0, w: 0, h: 0 };
  const [x1, y1, x2, y2] = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
  return { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
}

export function roleOf(e: MaestroElement, platform: Platform): UiRole {
  const cls = (e.cls ?? '').toLowerCase();
  const has = (...parts: string[]) => parts.some((p) => cls.includes(p));
  if (has('securetextfield', 'password')) return 'securefield';
  if (has('edittext', 'textfield', 'searchfield', 'textinput', 'autocomplete')) return 'textfield';
  if (has('textview')) return platform === 'ios' ? 'textfield' : 'text'; // XCUIElementTypeTextView is editable; android.widget.TextView is static
  if (has('switch', 'toggle')) return 'switch';
  if (has('checkbox')) return 'checkbox';
  if (has('radio')) return 'radio';
  if (has('seekbar', 'slider')) return 'slider';
  if (has('tab')) return 'tab';
  if (has('alert', 'dialog')) return 'alert';
  if (has('picker', 'spinner', 'datepicker')) return 'picker';
  if (has('keyboard')) return 'keyboard';
  // Android's input method draws its keyboard in its own window, listed in the tree with the app's: its holder view
  // (Gboard: …inputmethod.latin:id/keyboard_holder) is the surface that hides what it covers. a1103 RN Android forms: the
  // Search field under the keyboard's top row was tapped 12 times (the taps landed on keys) because nothing marked it
  // [behind]; the adb tree marks the window by package, this tree has no package.
  if (
    /\.inputmethod\.[^:]*:id\/(keyboard_holder|keyboard_area|keyboard_view|input_area)$/.test(
      e.rid ?? '',
    )
  )
    return 'keyboard';
  if (has('recyclerview', 'listview', 'table', 'collectionview', 'list')) return 'list';
  if (has('scrollview', 'viewpager', 'pager') || e.scroll) return 'scroll';
  if (has('imagebutton', 'button')) return 'button';
  if (has('imageview', 'image')) return 'image';
  if (has('cell', 'row')) return 'cell';
  if (has('link')) return 'link';
  if (e.hint !== undefined && platform === 'android') return 'textfield';
  if (e.clickable) return 'button';
  if (e.txt || e.a11y) return 'text';
  return 'other';
}

const ROLE_FOR_SELECTOR_TEXT = new Set<UiRole>(['textfield', 'securefield']);
const IDENTIFIER_LIKE = /^[A-Za-z0-9_.:/-]+$/;

export function mapInspect(
  inspect: MaestroInspect,
  platform: Platform,
  viewport: { w: number; h: number },
): MappedTree {
  const selectors = new Map<string, MaestroSelector>();
  const idCount = new Map<string, number>();
  const textCount = new Map<string, number>();
  const walkCount = (els: MaestroElement[]) => {
    for (const e of els) {
      if (e.rid) idCount.set(e.rid, (idCount.get(e.rid) ?? 0) + 1);
      const t = e.txt ?? e.a11y;
      if (t) textCount.set(t, (textCount.get(t) ?? 0) + 1);
      if (e.c) walkCount(e.c);
    }
  };
  walkCount(inspect.elements);
  const idSeen = new Map<string, number>();
  const textSeen = new Map<string, number>();
  let n = 0;
  const hashParts: string[] = [];

  const convert = (e: MaestroElement): UiNode => {
    const ref = `r${n++}`;
    const bounds = parseBounds(e.b);
    const role = roleOf(e, platform);
    const field = ROLE_FOR_SELECTOR_TEXT.has(role);
    // Visible text is the name; a11y (content-desc / accessibilityLabel) names fields and icon buttons, and doubles as an id when it looks like one.
    const name = field ? (e.a11y ?? e.hint ?? e.txt) : (e.txt ?? e.a11y);
    // A field whose text equals its hint is empty (the hint is what is drawn); the brain must not read "Hour" as a value.
    const value = field ? (e.val ?? (e.txt !== undefined && e.txt === e.hint ? '' : e.txt)) : e.val;
    const id =
      e.rid ?? (e.a11y && IDENTIFIER_LIKE.test(e.a11y) && e.a11y !== e.txt ? e.a11y : undefined);
    const sel: MaestroSelector = {
      point: `${Math.round(bounds.x + bounds.w / 2)},${Math.round(bounds.y + bounds.h / 2)}`,
      pointEnd: `${Math.round(bounds.x + Math.max(bounds.w - 16, bounds.w / 2))},${Math.round(bounds.y + bounds.h / 2)}`,
      valueLen: (e.val ?? e.txt ?? '').length,
      box: bounds,
    };
    if (e.rid) {
      const k = idSeen.get(e.rid) ?? 0;
      idSeen.set(e.rid, k + 1);
      sel.id = e.rid;
      if ((idCount.get(e.rid) ?? 0) > 1) sel.index = k;
    } else {
      const t = e.txt ?? e.a11y;
      if (t) {
        const k = textSeen.get(t) ?? 0;
        textSeen.set(t, k + 1);
        sel.text = t;
        if ((textCount.get(t) ?? 0) > 1) sel.index = k;
      }
    }
    if (role === 'securefield') sel.secure = true;
    selectors.set(ref, sel);
    // The value (a field's current text) is part of the hash: a Save that clears the form is a visible effect.
    hashParts.push(
      [role, e.rid ?? '', e.txt ?? '', e.a11y ?? '', e.val ?? '', e.b ?? ''].join('|'),
    );
    const node: UiNode = {
      ref,
      role,
      name: name || undefined,
      value: value || undefined,
      id: id || undefined,
      state: {
        enabled: e.enabled !== false,
        ...(e.selected ? { selected: true } : {}),
        ...(e.checked ? { checked: true } : {}),
        ...(e.focused ? { focused: true } : {}),
      },
      bounds,
      ...(e.scroll ? { scrollable: true } : {}),
    };
    const attrs: Record<string, string | number | boolean> = {};
    if (e.cls) attrs.cls = e.cls;
    if (e.hint) attrs.hint = e.hint;
    if (e.clickable) attrs.clickable = true;
    if (e.a11y && e.a11y !== name && e.a11y !== id) attrs.a11y = e.a11y;
    if (id && !e.rid) attrs.idFromDesc = true;
    if (Object.keys(attrs).length) node.attrs = attrs;
    if (e.c?.length) node.children = e.c.map(convert);
    return node;
  };

  const children = inspect.elements.map(convert);
  const root: UiNode =
    children.length === 1 && children[0]
      ? children[0]
      : {
          ref: 'root',
          role: 'other',
          state: { enabled: true },
          bounds: { x: 0, y: 0, w: viewport.w, h: viewport.h },
          children,
        };
  if (!selectors.has('root'))
    selectors.set('root', { point: `${Math.round(viewport.w / 2)},${Math.round(viewport.h / 2)}` });
  // A text field's end point must not land on an icon drawn over its right end (Material end icons: a mic, a clear ×,
  // a password eye, a dropdown arrow) — Organic Maps' "Voice search" button sits there, and every type opened Google
  // voice typing (bench img-1023, 2026-10-23). The point moves left of such an element, or to the centre.
  const all: UiNode[] = [];
  const collect = (x: UiNode) => {
    all.push(x);
    x.children?.forEach(collect);
  };
  collect(root);
  for (const nd of all) {
    const sel = selectors.get(nd.ref);
    if (!sel?.pointEnd || (nd.role !== 'textfield' && nd.role !== 'securefield')) continue;
    // A field node that also holds other controls (Flutter merges a card's label, input and button into the field's node)
    // is tapped in its largest band free of them — its centre may be the gap above the button — and by point, since a
    // text selector would tap that centre again (bench flutter-1026: Settings nickname never focused).
    const band = freeBand(nd, all);
    if (band) {
      sel.point = `${Math.round(nd.bounds.x + nd.bounds.w / 2)},${band}`;
      sel.pointOnly = true;
    }
    const p = caretEndPoint(nd, all, band ?? undefined);
    sel.pointEnd = `${p.x},${p.y}`;
  }
  // (a node cut to its list's visible part is tapped where it shows: Maestro's own matcher would aim at its full centre)
  clipToScrollers(root, (nd) => {
    const sel = selectors.get(nd.ref);
    if (sel) {
      sel.point = `${Math.round(nd.bounds.x + nd.bounds.w / 2)},${Math.round(nd.bounds.y + nd.bounds.h / 2)}`;
      sel.pointOnly = true;
    }
  });
  return {
    root,
    selectors,
    count: n,
    treeHash: createHash('sha1').update(hashParts.join('\n')).digest('hex').slice(0, 12),
  };
}

/** Where to tap a text field so the caret lands after its text: near the right edge, unless another element (an icon
 *  button drawn over the field's end) covers that spot — then just left of it, and the centre when nothing is left of it. */
export function caretEndPoint(
  field: UiNode,
  all: UiNode[],
  atY?: number,
): { x: number; y: number } {
  const b = field.bounds,
    y = atY ?? Math.round(b.y + b.h / 2),
    centre = Math.round(b.x + b.w / 2);
  let x = Math.round(b.x + Math.max(b.w - 16, b.w / 2));
  const inside = (n: UiNode) =>
    n.bounds.w > 0 &&
    n.bounds.h > 0 &&
    n.bounds.x >= b.x &&
    n.bounds.x + n.bounds.w <= b.x + b.w + 1 &&
    n.bounds.y + n.bounds.h / 2 >= b.y &&
    n.bounds.y + n.bounds.h / 2 <= b.y + b.h;
  const covers = (n: UiNode) =>
    n.ref !== field.ref &&
    n.role !== 'other' &&
    n.role !== 'text' &&
    inside(n) &&
    n.bounds.w < b.w / 2 &&
    x >= n.bounds.x &&
    x <= n.bounds.x + n.bounds.w;
  for (let k = 0; k < 4; k++) {
    const hit = all.find(covers);
    if (!hit) break;
    x = hit.bounds.x - 12;
  }
  return { x: x > centre ? x : centre, y };
}

/** Escape a string for Maestro's `text:` matcher (full-string regex, ignore-case). */
export function regexLiteral(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Maestro YAML for a selector. `mode: 'selector'` prefers id/text (+index); `'point'` always taps the centre. */
export function selectorYaml(sel: MaestroSelector, mode: 'selector' | 'point'): string {
  if (mode === 'point' || sel.pointOnly) return `point: "${sel.point}"`;
  // Maestro's id/text matchers are regex-based and not anchored (`qa_login` also matched `qa_login_hint`), so anchor both.
  if (sel.id)
    return `id: ${yamlStr('^' + regexLiteral(sel.id) + '$')}${sel.index !== undefined ? `, index: ${sel.index}` : ''}`;
  // Repeated words are tapped where they were seen: Maestro's text matcher counts a button and its own label (and rows
  // hidden behind others) differently from the tree, so `index` picked another row's Delete (bench qalab-1026, Expo list).
  if (sel.text)
    return sel.index !== undefined
      ? `point: "${sel.point}"`
      : `text: ${yamlStr('^' + regexLiteral(sel.text) + '$')}`;
  return `point: "${sel.point}"`;
}

export function yamlStr(s: string): string {
  return JSON.stringify(s);
}

/** Maestro's inspect_screen as uiautomator dump XML (text, content-desc, resource-id, class, clickable, enabled, bounds),
 *  every element given the app's package: for checks written against a dump (the Android accessibility audit), when
 *  Maestro's server holds the device's UiAutomation and neither `uiautomator dump` nor QaTree can read the screen
 *  (gate-1028b: the audit failed "could not read the app's screen" on every Android variant). */
export function inspectXml(inspect: MaestroInspect, pkg: string): string {
  const esc = (v: string) =>
    v.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const node = (e: MaestroElement): string => {
    const attrs = `text="${esc(e.txt ?? '')}" content-desc="${esc(e.a11y ?? '')}" resource-id="${esc(e.rid ?? '')}" class="${esc(e.cls ?? '')}" package="${esc(pkg)}" clickable="${e.clickable ? 'true' : 'false'}" enabled="${e.enabled === false ? 'false' : 'true'}" bounds="${e.b ?? '[0,0][0,0]'}"`;
    return e.c?.length ? `<node ${attrs}>${e.c.map(node).join('')}</node>` : `<node ${attrs} />`;
  };
  return `<?xml version="1.0" encoding="UTF-8"?><hierarchy rotation="0">${inspect.elements.map(node).join('')}</hierarchy>`;
}
