// Screen identity without URLs. A screen *template* is the set of structural parts of an observation — developer ids
// (package-qualified on Android, any accessibility identifier on iOS) and the labels of static controls — with the
// keyboard, system UI and content-derived ids left out. Observations match a known template by Jaccard similarity,
// so user data on buttons, transient controls (Undo, Clear) and overlays become states of one screen, not new screens.
// Validated offline on 2026-10-09: Joplin 41 observations → 9 screens, Breezy Weather 21 → 6, Wikipedia iOS 23 → 8.
import type { Observation, UiNode } from '../surface.js';

const SYSTEM_ID =
  /^(android|com\.android\.systemui|com\.google\.android\.apps\.nexuslauncher|com\.google\.android\.inputmethod[\w.]*):/;
const ANDROID_ID = /^[\w.]+:id\/[\w.]+$/;
const IME_IDS = new Set([
  'UIKeyboardLayoutStar Preview',
  'keyboard_area',
  'SystemInputAssistantView',
  'inputView',
]);
const STATIC_ROLES = new Set(['button', 'tab', 'textfield', 'securefield', 'switch', 'checkbox']);

export function screenParts(obs: Observation): Set<string> {
  const out = new Set<string>();
  const walk = (n: UiNode, ime: boolean) => {
    const id = n.id ?? '';
    const attrs = n.attrs ?? {};
    const inIme =
      ime ||
      /inputmethod/.test(String(attrs.pkg ?? '')) ||
      /inputmethod/.test(id) ||
      IME_IDS.has(id);
    if (!inIme) {
      const fromDesc = attrs.idFromDesc === true;
      if (
        id &&
        !fromDesc &&
        !SYSTEM_ID.test(id) &&
        obs.app.id.startsWith('') &&
        (ANDROID_ID.test(id) || !id.includes(':'))
      )
        out.add(`${n.role}#${id}`);
      const name = (n.name ?? '').trim();
      if (
        STATIC_ROLES.has(n.role) &&
        name.length > 2 &&
        name.length <= 24 &&
        !/\d|[^\w\s&/-]/.test(name)
      )
        out.add(`${n.role}:${name}`);
    }
    for (const c of n.children ?? []) walk(c, inIme);
  };
  walk(obs.tree, false);
  return out;
}

export function similarity(a: Set<string>, b: Set<string>): number {
  if (!a.size && !b.size) return 1;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  return inter / (a.size + b.size - inter);
}

export type ScreenTemplate = {
  id: string;
  parts: Set<string>;
  seen: number;
  names: string[];
  firstObservation: string;
};

/** Per-run index: assigns stable template ids (s1, s2, …) by nearest match ≥ threshold; new templates otherwise. */
/** Share of the smaller set that the larger one contains — a scrolled or keyboard-shortened view of a screen is a subset of its full view. */
export function containment(a: Set<string>, b: Set<string>): number {
  const small = a.size <= b.size ? a : b;
  const big = small === a ? b : a;
  if (small.size === 0) return 0;
  let inter = 0;
  for (const p of small) if (big.has(p)) inter++;
  return inter / small.size;
}
/** Jaccard, or — when the smaller side has at least 8 parts and ≥ 90 % of them are in the other — the containment score, so a partially scrolled screen joins its template while small generic dialogs do not. */
export function matchScore(a: Set<string>, b: Set<string>): number {
  const j = similarity(a, b);
  const c = Math.min(a.size, b.size) >= 8 ? containment(a, b) : 0;
  return c >= 0.9 ? Math.max(j, c) : j;
}

export class ScreenIndex {
  readonly templates: ScreenTemplate[] = [];
  constructor(private readonly threshold = 0.8) {}
  assign(
    obs: Observation,
    observationId: string,
  ): { template: ScreenTemplate; similarity: number; isNew: boolean; parts: Set<string> } {
    const parts = screenParts(obs);
    let best: ScreenTemplate | null = null;
    let bestSim = 0;
    for (const t of this.templates) {
      const s = matchScore(parts, t.parts);
      if (s > bestSim) {
        bestSim = s;
        best = t;
      }
    }
    if (best && bestSim >= this.threshold) {
      best.seen++;
      for (const p of parts) best.parts.add(p);
      return { template: best, similarity: bestSim, isNew: false, parts };
    }
    const t: ScreenTemplate = {
      id: `s${this.templates.length + 1}`,
      parts: new Set(parts),
      seen: 1,
      names: [],
      firstObservation: observationId,
    };
    this.templates.push(t);
    return { template: t, similarity: 1, isNew: true, parts };
  }
  /** Remember what the controller called this screen (first few distinct labels). */
  name(templateId: string, label: string | undefined): void {
    const t = this.templates.find((x) => x.id === templateId);
    if (!t || !label) return;
    if (!t.names.includes(label) && t.names.length < 3) t.names.push(label.slice(0, 80));
  }
  summary(): Array<{
    id: string;
    seen: number;
    names: string[];
    parts: string[];
    firstObservation: string;
  }> {
    return this.templates.map((t) => ({
      id: t.id,
      seen: t.seen,
      names: t.names,
      parts: [...t.parts].sort(),
      firstObservation: t.firstObservation,
    }));
  }
}
