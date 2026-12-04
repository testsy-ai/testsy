// The observation as the model sees it: one line per meaningful element, refs first. Pure.
import type { Observation, UiNode } from '../surface.js';
import { occludedRefs, statusBarRefs } from './layers.js';

export type ElementLine = {
  ref: string;
  role: string;
  name?: string;
  value?: string;
  id?: string;
  state?: string;
  box: string;
  depth: number;
  holds?: string[];
};

const flat = (n: UiNode, depth = 0): Array<[UiNode, number]> => [
  [n, depth],
  ...(n.children ?? []).flatMap((c) => flat(c, depth + 1)),
];

/** Keep nodes a person could name or act on; drop anonymous containers. Cap the list, deepest-first survivors are the leaves. */
export function elementLines(obs: Observation, max = 160): ElementLine[] {
  const out: ElementLine[] = [];
  // (covered by a sheet, drawer, dialog or the keyboard: listed, but a tap there lands on what is on top)
  const behind = occludedRefs(obs);
  for (const [n, depth] of flat(obs.tree)) {
    if (n.ref === 'root') continue;
    const meaningful =
      n.name ||
      n.value !== undefined ||
      n.id ||
      (n.role !== 'other' && n.role !== 'text') ||
      n.scrollable;
    if (!meaningful) continue;
    const st = [
      n.state.enabled ? '' : 'disabled',
      n.state.selected ? 'selected' : '',
      n.state.checked ? 'checked' : '',
      n.state.focused ? 'focused' : '',
      n.scrollable ? 'scrollable' : '',
      behind.has(n.ref) ? 'behind' : '',
    ]
      .filter(Boolean)
      .join(',');
    // A control with no name of its own (a Compose list row: a clickable View around its texts) says which texts it holds:
    // listed flat, the row after "Item 75" read as Item 75's (gate-1028b-again compose-android-lists: it was Item 76's).
    const holds =
      !n.name && n.value === undefined && n.role !== 'other' && n.role !== 'text'
        ? flat(n)
            .slice(1)
            .map(([c]) => c.name ?? '')
            .filter(Boolean)
            .slice(0, 3)
        : [];
    out.push({
      ref: n.ref,
      role: n.role,
      name: n.name,
      value: n.value,
      id: n.id,
      state: st || undefined,
      box: `${n.bounds.x},${n.bounds.y} ${n.bounds.w}x${n.bounds.h}`,
      depth,
      ...(holds.length ? { holds } : {}),
    });
  }
  if (out.length <= max) return out;
  // Over the cap (dense screens, web content): never drop what can be acted on or is focused. Keep, in document order,
  // every actionable/focused/scrollable element, then fill with named elements, then the rest — so a field the user
  // must type into is never cut because a long list of decorative nodes came first.
  const ACT = new Set([
    'button',
    'textfield',
    'securefield',
    'switch',
    'checkbox',
    'radio',
    'slider',
    'tab',
    'cell',
    'link',
    'picker',
  ]);
  const rank = (l: ElementLine) =>
    ACT.has(l.role) || (l.state ?? '').includes('focused') || (l.state ?? '').includes('scrollable')
      ? 0
      : l.name || l.value !== undefined
        ? 1
        : 2;
  const keep = new Set<ElementLine>();
  for (const r of [0, 1, 2])
    for (const l of out) {
      if (keep.size >= max) break;
      if (rank(l) === r) keep.add(l);
    }
  return out.filter((l) => keep.has(l));
}

export function describeForModel(
  obs: Observation,
  max = 160,
): { summary: string; elements: string[]; count: number; truncated: boolean } {
  const lines = elementLines(obs, max + 1);
  const truncated = lines.length > max;
  const elements = lines
    .slice(0, max)
    .map(
      (l) =>
        `${l.ref} ${l.role}${l.name ? ` "${l.name}"` : ''}${l.holds ? ` (holds ${l.holds.map((h) => `"${h.slice(0, 40)}"`).join(', ')})` : ''}${l.value !== undefined ? ` = "${l.value}"` : ''}${l.id ? ` #${l.id}` : ''}${l.state ? ` [${l.state}]` : ''} @${l.box}`,
    );
  const summary = `${obs.app.foreground ? 'app in foreground' : 'app NOT in foreground'}${obs.app.screen ? ` (${obs.app.screen})` : ''}; keyboard ${obs.keyboardVisible ? 'visible' : 'hidden'}; ${elements.length} elements${truncated ? ' (truncated)' : ''}`;
  return { summary, elements, count: elements.length, truncated };
}

/** The readout labels a request quote names — "Camera photo" in "verify Camera photo: captured", "Rows", "Deleted" and
 *  "Refreshed" in "the header shows Rows: 99, Deleted: Item 3 and Refreshed: 1": a capitalised word and up to three
 *  lower-case words before a colon. */
export function quotedLabels(quote: string): string[] {
  return (
    [
      ...quote.matchAll(
        /(?<![\p{L}\p{N}])(\p{Lu}[\p{L}\p{N}'&/-]*(?:\s+[\p{Ll}\p{N}][\p{L}\p{N}'&/-]*){0,3})\s*:/gu,
      ),
    ]
      .map((m) => m[1]!.replace(/^(verify|check|confirm|expect|see|make sure)\s+/i, ''))
      // An instruction word before a colon names no readout ("Check: The app shows that the account is signed in." had
      // a capture refused for not showing "Check:" - j_mwergmx1817c559d42, 2026-11-13).
      .filter(
        (l) =>
          !/^(verify|check|confirm|expect|expected|see|make sure|note|then|and|given|when|result|goal|test|scenario|precondition|step(\s+\d+)?)$/i.test(
            l.trim(),
          ),
      )
  );
}
/** A capture for a requirement whose quote names readout labels, taken from an element that shows none of them, while
 *  the first label is nowhere in the tree: the named readout is off the screen and this element is a different one
 *  (gate-1029a expo/rn android-device: "Photo: none" captured for "verify Camera photo: captured", the Camera photo line
 *  below the fold; the run ended inconclusive). Returns that missing label, else undefined. */
export function offScreenLabel(
  quote: string,
  captured: string[],
  treeTexts: string[],
): string | undefined {
  // ("does not show Biometric: unlocked": the label's absence is what is asked)
  const labels = /\b(not|never|no longer|without)\b|n't\b/i.test(quote) ? [] : quotedLabels(quote);
  if (!labels.length) return undefined;
  const holds = (t: string, l: string) =>
    new RegExp(
      `(?<![\\p{L}\\p{N}])${l
        .toLowerCase()
        .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        .replace(/\s+/g, '\\s+')}(?![\\p{L}\\p{N}])`,
      'u',
    ).test(t.toLowerCase());
  if (captured.some((t) => labels.some((l) => holds(t, l)))) return undefined;
  return labels.find((l) => !treeTexts.some((t) => holds(t, l)));
}
/** Rough "is this tree informative" test for auto vision. */
/** The tree without the big empty containers: a group or text node with no value and no children covering half the
 *  screen or more. A system sheet presented over the app (EventKit's New Event, loading in another process) first adds
 *  only such empty containers ("Toolbar" groups) while the screenshot shows a blank sheet over the app; compared by
 *  this key the tree "did not change", so the screenshot decides (bench gate-1028b-again: the expo Calendar tap was
 *  judged to have done nothing, the tester granted Calendar access instead of answering the sheet, and the app was
 *  killed). */
export function treeContentKey(obs: Observation): string {
  const vpArea = obs.viewport.w * obs.viewport.h,
    out: string[] = [];
  const walk = (n: UiNode) => {
    const empty =
      (n.role === 'text' || n.role === 'other') &&
      n.value === undefined &&
      !(n.children ?? []).length &&
      n.bounds.w * n.bounds.h >= vpArea * 0.5;
    if (!empty && n.ref !== obs.tree.ref)
      out.push(
        [
          n.role,
          n.name ?? '',
          n.value ?? '',
          n.id ?? '',
          Math.round(n.bounds.x),
          Math.round(n.bounds.y),
          Math.round(n.bounds.w),
          Math.round(n.bounds.h),
        ].join('|'),
      );
    for (const c of n.children ?? []) walk(c);
  };
  walk(obs.tree);
  return out.join('\n');
}
export function treeIsThin(obs: Observation): boolean {
  const n = elementLines(obs, 400).filter((l) => l.name || l.value !== undefined).length;
  return n < 4;
}

/** Actionable elements whose boxes overlap substantially without being ancestor/descendant: a closed drawer's items over
 * the content list, or content behind an open drawer. The tree cannot say which is on top; the screenshot can. */
export function hasOverlappingActionables(obs: Observation, minPairs = 2): boolean {
  const items: Array<{ n: UiNode; path: Set<UiNode> }> = [];
  const walk = (n: UiNode, ancestors: UiNode[]) => {
    const actionable =
      ['button', 'textfield', 'securefield', 'switch', 'checkbox', 'cell', 'link', 'tab'].includes(
        n.role,
      ) &&
      n.bounds.w > 0 &&
      n.bounds.h > 0;
    if (actionable) items.push({ n, path: new Set(ancestors) });
    for (const c of n.children ?? []) walk(c, [...ancestors, n]);
  };
  walk(obs.tree, []);
  let pairs = 0;
  for (let i = 0; i < items.length && pairs < minPairs; i++)
    for (let j = i + 1; j < items.length && pairs < minPairs; j++) {
      const a = items[i]!,
        b = items[j]!;
      if (a.path.has(b.n) || b.path.has(a.n)) continue;
      const x = Math.max(
        0,
        Math.min(a.n.bounds.x + a.n.bounds.w, b.n.bounds.x + b.n.bounds.w) -
          Math.max(a.n.bounds.x, b.n.bounds.x),
      );
      const y = Math.max(
        0,
        Math.min(a.n.bounds.y + a.n.bounds.h, b.n.bounds.y + b.n.bounds.h) -
          Math.max(a.n.bounds.y, b.n.bounds.y),
      );
      const inter = x * y,
        smaller = Math.min(a.n.bounds.w * a.n.bounds.h, b.n.bounds.w * b.n.bounds.h);
      if (smaller > 0 && inter / smaller > 0.5) pairs++;
    }
  return pairs >= minPairs;
}

/** What an action changed on screen, from the trees before and after it (generic; no app knowledge): the screen it moved
 * to, elements that appeared or went away (by role and name), and values that changed on elements present in both. The
 * mobile counterpart of the web engine's src/evidence/changes.ts; fed back to the controller and kept on the step. */
export type TreeChanges = {
  screen: string | null;
  appeared: string[];
  disappeared: string[];
  values: Array<{ element: string; from: string; to: string }>;
  none: boolean;
  /** Elements on view before that are still listed but now sit behind something drawn over them (a sheet, a dialog). */
  covered?: number;
};
export function treeChanges(
  before: Observation,
  after: Observation,
  screens?: { before: string; after: string },
): TreeChanges {
  const all = (o: Observation) => {
    const out: UiNode[] = [];
    const walk = (n: UiNode) => {
      out.push(n);
      (n.children ?? []).forEach(walk);
    };
    walk(o.tree);
    return out;
  };
  const label = (n: UiNode) => `${n.role} "${(n.name ?? n.id ?? '').slice(0, 60)}"`;
  // Only what can be seen counts: the status bar's own text (the clock ticks) and elements covered by a sheet, drawer,
  // dialog or the keyboard are left out — the tree keeps listing them, and a check that counted them was fooled.
  const hidden = (o: Observation) => {
    const h = new Set([...statusBarRefs(o), ...occludedRefs(o)]);
    return (n: UiNode) => h.has(n.ref);
  };
  const hb = hidden(before),
    ha = hidden(after);
  const named = (o: Observation, h: (n: UiNode) => boolean) =>
    all(o).filter((n) => (n.name || n.id) && n.role !== 'other' && !h(n));
  const b = named(before, hb),
    a = named(after, ha);
  const key = (n: UiNode) => `${n.role}|${n.id ?? ''}|${n.name ?? ''}`;
  const bk = new Map(b.map((n) => [key(n), n])),
    ak = new Map(a.map((n) => [key(n), n]));
  const appeared = [...new Set(a.filter((n) => !bk.has(key(n))).map(label))].slice(0, 8);
  // (covered is not gone: it is counted apart below)
  const afterAll = new Set(all(after).map(key));
  const disappeared = [...new Set(b.filter((n) => !afterAll.has(key(n))).map(label))].slice(0, 8);
  const values: TreeChanges['values'] = [];
  for (const [k, n] of ak) {
    const p = bk.get(k);
    if (p && (p.value ?? '') !== (n.value ?? '') && values.length < 8)
      values.push({
        element: label(n),
        from: String(p.value ?? '').slice(0, 80),
        to: String(n.value ?? '').slice(0, 80),
      });
  }
  const screen =
    screens && screens.before !== screens.after ? `${screens.before} → ${screens.after}` : null;
  // (what was on view before and is now listed behind a new layer: present, not visible)
  const covered = all(after).filter(
    (n) => (n.name || n.id) && n.role !== 'other' && ha(n) && bk.has(key(n)),
  ).length;
  return {
    screen,
    appeared,
    disappeared,
    values,
    none: !screen && !appeared.length && !disappeared.length && !values.length && !covered,
    ...(covered ? { covered } : {}),
  };
}

/**
 * Element-first taps: a grid tap whose point lands inside a named, visible element of the tree is pressed as that element
 * (AXe resolves it wherever it is when the tap executes), the grid stays for what the tree does not list (map tiles, drawn
 * views, remote views). The innermost such element wins; "other"-role containers, the status bar and elements behind a
 * layer are skipped. Wikipedia's "Add to a reading list?" prompt sits on the article toolbar: a point tap went to the
 * toolbar and dismissed it, a press on the prompt opens its sheet (2026-10-22).
 * Never a slider: a tap is not how a slider is set, and a web view's scroll bar is listed as one down the whole edge of
 * the page - a box on the close X of an iPhone page, 1 pt inside that strip, was pressed as the scroll bar (its
 * middle: the page's next arrow), thirteen times in one run (j_mwii5mxnd398f160c3, 2026-11-16).
 */
export function elementAtPoint(obs: Observation, p: { x: number; y: number }): UiNode | null {
  const skip = new Set([...statusBarRefs(obs), ...occludedRefs(obs)]);
  const hits: UiNode[] = [];
  const walk = (n: UiNode) => {
    const b = n.bounds;
    if (
      b &&
      b.w > 0 &&
      b.h > 0 &&
      p.x >= b.x &&
      p.x <= b.x + b.w &&
      p.y >= b.y &&
      p.y <= b.y + b.h &&
      (n.name ?? '').trim() &&
      n.role !== 'other' &&
      n.role !== 'slider' &&
      !skip.has(n.ref)
    )
      hits.push(n);
    (n.children ?? []).forEach(walk);
  };
  walk(obs.tree);
  // full-screen and near-full-screen elements (a web view's body, a scroll area) are not what a person aims a tap at
  const vp = obs.viewport;
  const small = hits.filter((n) => n.bounds.w * n.bounds.h < vp.w * vp.h * 0.5);
  return small.sort((a, b) => a.bounds.w * a.bounds.h - b.bounds.w * b.bounds.h)[0] ?? null;
}

/** True when other controls lie inside `node`'s bounds (a merged container: Flutter folds a card's field, label and
 *  button into one node). Pure. */
export function holdsControls(node: UiNode, all: UiNode[]): boolean {
  const b = node.bounds;
  const roles = new Set([
    'button',
    'textfield',
    'securefield',
    'switch',
    'checkbox',
    'radio',
    'slider',
    'picker',
    'link',
    'tab',
  ]);
  return all.some(
    (n) =>
      n.ref !== node.ref &&
      roles.has(n.role) &&
      n.bounds.w > 0 &&
      n.bounds.h > 0 &&
      n.bounds.x >= b.x - 1 &&
      n.bounds.y >= b.y - 1 &&
      n.bounds.x + n.bounds.w <= b.x + b.w + 1 &&
      n.bounds.y + n.bounds.h <= b.y + b.h + 1 &&
      n.bounds.w * n.bounds.h < b.w * b.h * 0.6 &&
      n.bounds.w >= b.w * 0.25,
  );
}

/** After an action that serves checklist items and visibly changed the screen: the items whose new state is on view now
 *  and has no capture yet. The engine tells the controller to capture them before its next action changes them — a
 *  state passed through on the way ("dark, then back to light") cannot be evidenced later without repeating the action,
 *  and a repeated action is one the request did not ask for (bench platform-1025: iOS device). Only for a state that
 *  changed in place — the same screen, a few elements changed (a readout, a setting's value): navigation to another
 *  screen, a sheet or a drawer is not a state to evidence, and nudging there added capture turns everywhere
 *  (flutter-1026-check: Wikipedia iOS 22 → 32 calls; the device runs' nudges all pass this test).
 *  QUALITY WATCH (owner, 2026-10-26: trimmed for cost, "in case worse quality"): the trim saves ~70% of the nudge's
 *  added cost on ordinary requests (≈ 4.3 → 1.9 capture turns per run). If runs start failing because an action's
 *  outcome on a NEW screen was not evidenced — verifier `missing` / `agent_error` on action items after navigation, or
 *  the controller repeating steps at the end to evidence them — set QA_CAPTURE_NUDGE=all to nudge after every visible
 *  change again (the fix-1026 behaviour) and compare on a bench. Pure. */
export function captureNudge(
  requirements: string[],
  captured: Set<string>,
  changes: TreeChanges | undefined,
  env: NodeJS.ProcessEnv = process.env,
): { ids: string[]; shown: string[] } | null {
  if (!changes || changes.none) return null;
  if (
    env.QA_CAPTURE_NUDGE !== 'all' &&
    (changes.screen || changes.appeared.length + changes.values.length > 3)
  )
    return null;
  const ids = requirements.filter((id) => !captured.has(id));
  if (!ids.length) return null;
  const shown = [
    ...changes.values.map((v) => `${v.element} = "${v.to}"`),
    ...changes.appeared,
  ].slice(0, 6);
  return shown.length ? { ids, shown } : null;
}
