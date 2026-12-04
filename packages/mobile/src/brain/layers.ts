// What is on top. Lessons from mapping the phones' own apps (device packs, 2026-10-21): the tree keeps listing what a
// sheet, a drawer or a dialog covers, and the status bar's own text (the clock, a "◀ App" breadcrumb) changes on its
// own; checks that counted either as the screen were fooled. Pure, platform-neutral.
import type { Observation, UiNode } from '../surface.js';

type Pre = { n: UiNode; order: number; ancestors: Set<string> };
function preorder(root: UiNode): Pre[] {
  const out: Pre[] = [];
  let k = 0;
  const walk = (n: UiNode, anc: string[]) => {
    out.push({ n, order: k++, ancestors: new Set(anc) });
    for (const c of n.children ?? []) walk(c, [...anc, n.ref]);
  };
  walk(root, []);
  return out;
}
const centre = (n: UiNode) => ({ x: n.bounds.x + n.bounds.w / 2, y: n.bounds.y + n.bounds.h / 2 });
const contains = (m: UiNode, p: { x: number; y: number }) =>
  p.x >= m.bounds.x &&
  p.x <= m.bounds.x + m.bounds.w &&
  p.y >= m.bounds.y &&
  p.y <= m.bounds.y + m.bounds.h;
/** A surface that hides what is under it: a dialog / alert / keyboard, a sheet / drawer / popup by its class or id. */
// As a word of the name, not any substring: a class's CamelCase word (BottomSheetDialog, ModalBottomSheet) or an id's
// word (design_bottom_sheet, bottomSheet, dialog_root) — "spreadsheet_view" / SpreadsheetView is not a sheet, and taps
// on what it was taken to cover were refused.
const SURFACE_CLS = /(BottomSheet|Dialog|Drawer|Popup|Sheet|Modal|Snackbar)(?![a-z])/;
const SURFACE_ID =
  /(?:^|[^a-zA-Z])(?:[Bb]ottom_?[Ss]heet|[Ss]heet|[Dd]ialog|[Dd]rawer|[Pp]opup|[Mm]odal|[Ss]nackbar)(?![a-z])|[a-z](?:Sheet|Dialog|Drawer|Popup|Modal|Snackbar)(?![a-z])/;
export function surfaceName(cls: string, id: string): boolean {
  return SURFACE_CLS.test(cls) || SURFACE_ID.test(id);
}
function isSurface(n: UiNode, vpArea: number): boolean {
  if (n.bounds.w <= 0 || n.bounds.h <= 0 || n.bounds.w * n.bounds.h < vpArea * 0.08) return false;
  if (n.role === 'dialog' || n.role === 'alert' || n.role === 'keyboard') return true;
  return surfaceName(String(n.attrs?.cls ?? ''), n.id ?? '');
}

/** Elements listed in the tree but covered by something drawn above them: a later surface (dialog, sheet, drawer,
 *  keyboard) that is not their ancestor, or — Android, every window read (topmost first) — a window above theirs. */
export function occludedRefs(obs: Observation): Set<string> {
  const vp = obs.viewport,
    vpArea = vp.w * vp.h,
    all = preorder(obs.tree),
    out = new Set<string>();
  const surfaces = all.filter((p) => p.n.ref !== obs.tree.ref && isSurface(p.n, vpArea));
  // Android's windows (topmost first): the root's children carry their package; a later window is under an earlier one.
  // Only a root the mapper made to hold several windows (ref "root"): one window's own content frame as the root has
  // children that carry their package too, and they are side by side, not stacked (e2e's Modal Flow: the modal's
  // card took its Continue button for a window drawn under it).
  const wins = obs.tree.children ?? [];
  const windowed =
    obs.tree.ref === 'root' &&
    wins.length > 1 &&
    wins.every(
      (w) =>
        w.attrs?.pkg !== undefined || (w.children ?? []).some((c) => c.attrs?.pkg !== undefined),
    );
  const winOf = new Map<string, number>();
  if (windowed)
    wins.forEach((w, i) => {
      for (const p of preorder(w)) winOf.set(p.n.ref, i);
    });
  for (const p of all) {
    if (p.n.bounds.w <= 0 || p.n.bounds.h <= 0 || p.n.ref === obs.tree.ref) continue;
    const c = centre(p.n);
    if (
      surfaces.some(
        (s) =>
          s.order > p.order && !p.ancestors.has(s.n.ref) && s.n.ref !== p.n.ref && contains(s.n, c),
      )
    ) {
      out.add(p.n.ref);
      continue;
    }
    if (windowed) {
      const mine = winOf.get(p.n.ref);
      if (
        mine !== undefined &&
        wins.slice(0, mine).some((w) => w.bounds.w * w.bounds.h >= vpArea * 0.08 && contains(w, c))
      )
        out.add(p.n.ref);
    }
  }
  return out;
}

/** The status bar's own elements (clock, battery, signal, a "◀ App" breadcrumb): they change by themselves. */
export function statusBarRefs(obs: Observation): Set<string> {
  const band = obs.viewport.h * 0.06,
    out = new Set<string>();
  for (const p of preorder(obs.tree)) {
    const n = p.n;
    if (n.ref === obs.tree.ref || n.bounds.h <= 0 || n.bounds.y + n.bounds.h > band) continue;
    const name = `${n.name ?? ''} ${n.value ?? ''}`;
    if (
      String(n.attrs?.pkg ?? '') === 'com.android.systemui' ||
      /^\s*\d{1,2}[:.]\d{2}\b|battery|charging|wi-?fi|signal|bars|no sim|◀|^return to |^back to /i.test(
        name,
      )
    )
      out.add(n.ref);
  }
  return out;
}
