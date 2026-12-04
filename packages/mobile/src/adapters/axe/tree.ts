// AXe `describe-ui` JSON (idb-style keys, nested `children`) → UiNode. Frames are in points.
import { createHash } from 'node:crypto';
import type { UiNode, UiRole } from '../../surface.js';
import { clipToScrollers } from '../../surface.js';

export type AxeElement = {
  type?: string;
  role?: string;
  AXLabel?: string;
  AXValue?: string | number;
  AXUniqueId?: string;
  AXIdentifier?: string;
  title?: string;
  frame?: { x: number; y: number; width: number; height: number };
  AXFrame?: string;
  enabled?: boolean;
  traits?: string[];
  children?: AxeElement[];
};

const TYPE_ROLE: Record<string, UiRole> = {
  Button: 'button',
  TabBarButton: 'tab',
  Tab: 'tab',
  Link: 'link',
  StaticText: 'text',
  TextField: 'textfield',
  SearchField: 'textfield',
  TextView: 'textfield',
  SecureTextField: 'securefield',
  Image: 'image',
  Switch: 'switch',
  Toggle: 'switch',
  CheckBox: 'checkbox',
  RadioButton: 'radio',
  Slider: 'slider',
  Cell: 'cell',
  Table: 'list',
  CollectionView: 'list',
  ScrollView: 'scroll',
  Picker: 'picker',
  PickerWheel: 'picker',
  DatePicker: 'picker',
  Alert: 'alert',
  Sheet: 'dialog',
  Keyboard: 'keyboard',
  SegmentedControl: 'tab',
  MenuItem: 'button',
  PopUpButton: 'button',
};

export function roleOf(e: AxeElement): UiRole {
  // A picker wheel (UIPickerView, SwiftUI .wheel) reports itself as an adjustable "Slider" whose value is the selected
  // row's index (a number) and is tall; a real slider's value is a percentage string and it is ~30 pt tall.
  if (
    e.type === 'Slider' &&
    typeof e.AXValue === 'number' &&
    Number.isInteger(e.AXValue) &&
    frameOf(e).h >= 60
  )
    return 'picker';
  if (e.type && TYPE_ROLE[e.type]) return TYPE_ROLE[e.type]!;
  const r = (e.role ?? '').replace(/^AX/, '');
  if (TYPE_ROLE[r]) return TYPE_ROLE[r]!;
  if (e.traits?.includes('Button')) return 'button';
  if (e.AXLabel || e.AXValue) return 'text';
  return 'other';
}

function frameOf(e: AxeElement): { x: number; y: number; w: number; h: number } {
  if (e.frame)
    return {
      x: Math.round(e.frame.x),
      y: Math.round(e.frame.y),
      w: Math.round(e.frame.width),
      h: Math.round(e.frame.height),
    };
  const m = e.AXFrame
    ? /\{\{(-?[\d.]+), (-?[\d.]+)\}, \{(-?[\d.]+), (-?[\d.]+)\}\}/.exec(e.AXFrame)
    : null;
  return m
    ? { x: Math.round(+m[1]!), y: Math.round(+m[2]!), w: Math.round(+m[3]!), h: Math.round(+m[4]!) }
    : { x: 0, y: 0, w: 0, h: 0 };
}

/** A scroll view's scroll bar (UIScrollView / WKWebView indicator), told by its shape, not its words: a slider whose
 *  only children are unlabelled indicators a few points thick. Its label is in the APP's language ("Vertical scroll bar,
 *  1 page" / "Barre de défilement verticale, 1 page" under -AppleLanguages (fr), probe 2026-10-28). */
export function scrollBarOf(n: UiNode): 'vertical' | 'horizontal' | null {
  const tagged = n.attrs?.scrollBar;
  if (tagged === 'vertical' || tagged === 'horizontal') return tagged;
  const m = n.role === 'slider' ? /^(Vertical|Horizontal) scroll bar\b/i.exec(n.name ?? '') : null;
  return m ? (m[1]!.toLowerCase() as 'vertical' | 'horizontal') : null;
}
/** The page count a scroll bar reads ("…, 3 pages" in any language: the last number). */
export const scrollBarPages = (n: UiNode) => {
  const m = /(\d+)\D*$/.exec(n.name ?? '');
  return m ? Number(m[1]) : null;
};

export type AxeMapped = { root: UiNode; count: number; treeHash: string; keyboardVisible: boolean };

/** Drop zero-size nodes and unlabeled groups (keep their children), like Maestro's compact view. */
export function mapAxe(
  input: AxeElement | AxeElement[],
  viewport: { w: number; h: number },
): AxeMapped {
  let n = 0;
  let keyboard = false;
  const hashParts: string[] = [];
  const keys = new Set<string>();
  const convert = (e: AxeElement): UiNode[] => {
    const bounds = frameOf(e);
    const role = roleOf(e);
    if (role === 'keyboard') keyboard = true;
    // iOS 26+ lists the software keyboard with no Keyboard element: its keys sit in a group with id "UIKeyboardLayoutStar
    // Preview" (space, delete, shift … as plain buttons). gate-1027/1028b: keyboardVisible was false on every iOS tree,
    // so the controller read "keyboard hidden" with the keyboard up and could not type into the focused field. A dismissed
    // keyboard stays in the tree below the screen (keys at y ≥ the screen height): only keys on the screen count.
    const id = e.AXUniqueId ?? '';
    if (
      (id === 'UIKeyboardLayoutStar Preview' || id === 'space' || id === 'delete') &&
      bounds.h > 0 &&
      bounds.y < viewport.h &&
      bounds.y + bounds.h > 0
    )
      keys.add(id);
    const name = e.AXLabel ?? e.title;
    const meaningful =
      !!(name || e.AXValue || e.AXUniqueId || e.AXIdentifier) ||
      (role !== 'other' && role !== 'text');
    const children = (e.children ?? []).flatMap(convert);
    if (bounds.w === 0 || bounds.h === 0 || !meaningful) return children;
    const ref = `r${n++}`;
    hashParts.push(
      [
        role,
        e.AXUniqueId ?? '',
        name ?? '',
        e.AXValue ?? '',
        `${bounds.x},${bounds.y},${bounds.w},${bounds.h}`,
      ].join('|'),
    );
    const node: UiNode = {
      ref,
      role,
      name: name || undefined,
      value: e.AXValue ? String(e.AXValue) : undefined,
      id: e.AXUniqueId || e.AXIdentifier || undefined,
      state: {
        enabled: e.enabled !== false,
        ...(e.traits?.includes('Selected') ? { selected: true } : {}),
      },
      bounds,
      ...(role === 'scroll' || role === 'list' ? { scrollable: true } : {}),
      ...(e.type ? { attrs: { type: e.type } } : {}),
    };
    const kids = e.children ?? [];
    if (
      role === 'slider' &&
      kids.length &&
      kids.every((c) => {
        const f = frameOf(c);
        return !c.AXLabel && Math.min(f.w, f.h) <= 8;
      })
    )
      node.attrs = { ...node.attrs, scrollBar: bounds.h > bounds.w ? 'vertical' : 'horizontal' };
    if (children.length) node.children = children;
    return [node];
  };
  const tops = (Array.isArray(input) ? input : [input]).flatMap(convert);
  const root: UiNode =
    tops.length === 1 && tops[0]
      ? tops[0]
      : {
          ref: 'root',
          role: 'other',
          state: { enabled: true },
          bounds: { x: 0, y: 0, w: viewport.w, h: viewport.h },
          children: tops,
        };
  clipToScrollers(root);
  return {
    root,
    count: n,
    treeHash: createHash('sha1').update(hashParts.join('\n')).digest('hex').slice(0, 12),
    keyboardVisible:
      keyboard ||
      keys.has('UIKeyboardLayoutStar Preview') ||
      (keys.has('space') && keys.has('delete')),
  };
}
