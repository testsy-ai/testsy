// `adb shell uiautomator dump` XML → UiNode. A tiny tokenizer: the dump is flat, well-formed <node .../> markup.
import { createHash } from 'node:crypto';
import type { UiNode, UiRole } from '../../surface.js';
import { clipToScrollers } from '../../surface.js';

export type UiaNode = { attrs: Record<string, string>; children: UiaNode[] };

const ENT: Record<string, string> = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&apos;': "'",
};
function unescape(s: string): string {
  return s.replace(
    /&(amp|lt|gt|quot|apos);|&#(\d+);|&#x([0-9a-f]+);/gi,
    (m, _n, d, h) => ENT[m] ?? String.fromCodePoint(d ? Number(d) : parseInt(h, 16)),
  );
}

export function parseUiautomatorXml(xml: string): UiaNode[] {
  const roots: UiaNode[] = [];
  const stack: UiaNode[] = [];
  const re = /<(\/?)(node|hierarchy)\b([^>]*?)(\/?)>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml))) {
    const [, close, tag, rawAttrs, selfClose] = m;
    if (tag === 'hierarchy') continue;
    if (close) {
      stack.pop();
      continue;
    }
    const attrs: Record<string, string> = {};
    const ar = /([\w:-]+)="([^"]*)"/g;
    let a: RegExpExecArray | null;
    while ((a = ar.exec(rawAttrs!))) attrs[a[1]!] = unescape(a[2]!);
    const node: UiaNode = { attrs, children: [] };
    (stack.length ? stack[stack.length - 1]!.children : roots).push(node);
    if (!selfClose) stack.push(node);
  }
  return roots;
}

export function roleOf(a: Record<string, string>): UiRole {
  const cls = (a.class ?? '').toLowerCase();
  const has = (...p: string[]) => p.some((x) => cls.includes(x));
  if (a.password === 'true') return 'securefield';
  if (has('edittext', 'autocomplete', 'searchview')) return 'textfield';
  if (has('switch', 'toggle')) return 'switch';
  if (has('checkbox')) return 'checkbox';
  if (has('radio')) return 'radio';
  if (has('seekbar', 'slider')) return 'slider';
  if (has('tab')) return 'tab';
  if (has('spinner', 'picker')) return 'picker';
  if (has('recyclerview', 'listview', 'gridview')) return 'list';
  if (a.scrollable === 'true' || has('scrollview', 'viewpager')) return 'scroll';
  if (has('imagebutton', 'button')) return 'button';
  if (has('imageview')) return 'image';
  if (a.clickable === 'true') return 'button';
  if (a.text || a['content-desc']) return 'text';
  return 'other';
}

function bounds(b: string | undefined) {
  const m = b ? /\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]/.exec(b) : null;
  return m
    ? { x: +m[1]!, y: +m[2]!, w: +m[3]! - +m[1]!, h: +m[4]! - +m[2]! }
    : { x: 0, y: 0, w: 0, h: 0 };
}

const IDENTIFIER_LIKE = /^[A-Za-z0-9_.:/-]+$/;

/**
 * name = what a person sees (visible text, else content-desc, else hint); fields keep their typed text in `value`.
 * A content-desc that looks like an identifier (this fixture's `qa_*`) also serves as `id` when there is no resource-id,
 * because teams use content-desc as a test id on Android.
 */
export function nameFields(
  role: UiRole,
  text?: string,
  desc?: string,
  hint?: string,
  rid?: string,
): { name?: string; value?: string; id?: string } {
  const field = role === 'textfield' || role === 'securefield';
  const name = field ? desc || hint || undefined : text || desc || undefined;
  const value = field ? text || undefined : undefined;
  const id = rid || (desc && IDENTIFIER_LIKE.test(desc) && desc !== text ? desc : undefined);
  return { name, value, id };
}

export type AdbMapped = {
  root: UiNode;
  count: number;
  treeHash: string;
  keyboardVisible: boolean;
  pkg?: string;
};

export function mapUiautomator(xml: string, viewport: { w: number; h: number }): AdbMapped {
  const roots = parseUiautomatorXml(xml);
  let n = 0;
  const hashParts: string[] = [];
  let keyboard = false;
  let pkg: string | undefined;
  const convert = (u: UiaNode): UiNode[] => {
    const a = u.attrs;
    const b = bounds(a.bounds);
    const role = roleOf(a);
    if (a.package?.includes('inputmethod')) keyboard = true;
    const children = u.children.flatMap(convert);
    const meaningful =
      !!(a.text || a['content-desc'] || a['resource-id']) ||
      a.clickable === 'true' ||
      a.scrollable === 'true' ||
      a.focused === 'true' ||
      a.enabled === 'false' ||
      a.checked === 'true';
    if (b.w === 0 || b.h === 0 || !meaningful) return children;
    if (
      !pkg &&
      a.package &&
      !a.package.includes('inputmethod') &&
      a.package !== 'com.android.systemui'
    )
      pkg = a.package;
    const ref = `r${n++}`;
    hashParts.push(
      [role, a['resource-id'] ?? '', a.text ?? '', a['content-desc'] ?? '', a.bounds ?? ''].join(
        '|',
      ),
    );
    const node: UiNode = {
      ref,
      role,
      ...nameFields(role, a.text, a['content-desc'], a.hint, a['resource-id']),
      state: {
        enabled: a.enabled !== 'false',
        ...(a.selected === 'true' ? { selected: true } : {}),
        ...(a.checked === 'true' ? { checked: true } : {}),
        ...(a.focused === 'true' ? { focused: true } : {}),
      },
      bounds: b,
      ...(a.scrollable === 'true' ? { scrollable: true } : {}),
      attrs: {
        cls: a.class ?? '',
        ...(a.clickable === 'true' ? { clickable: true } : {}),
        ...(a.package ? { pkg: a.package } : {}),
        ...(a['content-desc'] && a['content-desc'] !== a.text ? { a11y: a['content-desc'] } : {}),
        ...(!a['resource-id'] && a['content-desc'] ? { idFromDesc: true } : {}),
      },
    };
    if (children.length) node.children = children;
    return [node];
  };
  const tops = roots.flatMap(convert);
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
    keyboardVisible: keyboard,
    pkg,
  };
}
