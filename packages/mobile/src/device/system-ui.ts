// Device knowledge pack, step 2: the phone's own apps (Settings, Contacts, Calendar…) read with the same readers as the
// app under test, and walked by recorded paths — no model. Used by the mapper (scripts/device-map.ts), which writes
// device-packs/<pack>/ui-map/<app>.json, and by the recipes (step 3), which replay a path by element id / label.
import { createHash } from 'node:crypto';
import type { Observation, Platform, Surface, UiNode } from '../surface.js';
import { scrollBarOf, scrollBarPages } from '../adapters/axe/tree.js';

export type Target = {
  /** What a person would call it: the row's own label, else its title text. */
  label: string;
  /** Developer id when the platform gives one (iOS Settings rows: com.apple.settings.general). Matched first. */
  id?: string;
  /** nav: opens another screen · toggle: a switch (never tapped by the mapper) · select: picks a value in place (iOS rows
   *  without a chevron, radio rows) · action: does something (button) · field: text entry. */
  kind: 'nav' | 'tab' | 'toggle' | 'select' | 'action' | 'field';
  /** Secondary text (Android summary, iOS row value) or a switch's state. */
  value?: string;
  /** How many swipes down the screen it was first seen (0 = on the first view). */
  scroll: number;
};
export type ScreenRead = {
  title: string;
  app: string;
  screen?: string;
  outside?: string;
  targets: Target[];
  texts: string[];
};
export type PathStep = { id?: string; label: string };

const flat = (n: UiNode): UiNode[] => [n, ...(n.children ?? []).flatMap(flat)];
const attr = (n: UiNode, k: string) =>
  n.attrs?.[k] === undefined ? undefined : String(n.attrs[k]);
const clean = (s?: string) => (s ?? '').replace(/\s+/g, ' ').trim();

/** A row's label: its own name, else (Android) its title child, else its first named text. */
export function labelOf(n: UiNode): string {
  if (clean(n.name)) return clean(n.name);
  const kids = flat(n).slice(1);
  return (
    clean(kids.find((k) => /android:id\/title$/.test(k.id ?? '') && k.name)?.name) ||
    clean(kids.find((k) => k.role === 'text' && k.name)?.name)
  );
}
const summaryOf = (n: UiNode) =>
  clean(
    flat(n)
      .slice(1)
      .find((k) => /android:id\/summary$/.test(k.id ?? '') && k.name)?.name,
  ) || undefined;

/** iOS: the page's own back button (BackButton on 26/27; the top-left button on 17/18) — none on a first page. */
export function iosBackButton(o: Observation): UiNode | undefined {
  return flat(o.tree).find(
    (n) =>
      n.id === 'BackButton' ||
      (n.role === 'button' && attr(n, 'type') === 'Button' && n.bounds.y < 110 && n.bounds.x < 40),
  );
}
/** iOS Settings back to its first page: Settings comes back on the page it was left on, even after a relaunch, so a
 *  recipe whose path starts at the first page began on another one ("QA Lab is not on Developer", "Developer is not on
 *  Siri & Search": qg1102 iOS 17 os-settings, a second Settings step in the same run). Its back button, up to 6 times. */
export async function iosSettingsHome(s: Surface): Promise<void> {
  for (let i = 0; i < 6; i++) {
    const b = iosBackButton(await s.observe());
    if (!b) return;
    const r = await s.act({ kind: 'tap', ref: b.ref });
    if (!r.applied) return;
    await new Promise((res) => setTimeout(res, 900));
  }
}
export function titleOf(o: Observation, platform: Platform): string {
  const ns = flat(o.tree);
  if (platform === 'ios') {
    // A pushed page: its name is the heading next to the back button (the bar keeps it when the large title scrolls
    // away). The first page: its large title. Never a list's section letter ("A", "P") or a heading further down.
    const parentOf = new Map<UiNode, UiNode>();
    const index = (n: UiNode) =>
      n.children?.forEach((c) => {
        parentOf.set(c, n);
        index(c);
      });
    index(o.tree);
    const back = iosBackButton(o);
    const bar = back && parentOf.get(back),
      inBar = bar && flat(bar).find((n) => attr(n, 'type') === 'Heading' && clean(n.name));
    if (inBar) return clean(inBar.name);
    const heading = ns
      .filter((n) => attr(n, 'type') === 'Heading' && clean(n.name).length > 1 && n.bounds.y < 175)
      .sort((a, b) => a.bounds.y - b.bounds.y)[0];
    return clean(heading?.name) || (back ? `(below ${clean(back.name) || 'back'})` : '(untitled)');
  }
  const bar = ns.find(
    (n) => /:id\/collapsing_toolbar$/.test(n.id ?? '') && (n.name || attr(n, 'a11y')),
  );
  if (bar) return clean(bar.name ?? attr(bar, 'a11y'));
  const tb = ns.find((n) => /:id\/(action_bar|toolbar)$/.test(n.id ?? ''));
  const t = tb && flat(tb).find((k) => k.role === 'text' && k.name);
  if (t) return clean(t.name);
  const dlg = ns.find((n) => /:id\/(alertTitle|title_template)$/.test(n.id ?? '') && n.name);
  if (dlg) return `dialog: ${clean(dlg.name)}`;
  return o.app.screen?.split('/').pop() ?? '(untitled)';
}

const CHEVRON = /^(chevron(\.forward|\.right)?|disclosure.*)$/i;
const DANGER =
  /\b(forgot (your )?password|don.t have an apple account|create (an? )?(apple )?account|apple account|erase|reset|delete|remove|sign ?out|log ?out|shut ?down|restart|reboot|power off|transfer|format|factory|clear|uninstall|force stop|disable|turn off|deactivate|wipe|emergency|sos|call|dial|send|buy|purchase|pay|subscribe|install|download|update now|lockdown|block|report|end|add|switch to|guest|forget|disconnect|unpair|pair|sign in|turn on|enable|start|stop|apply|make default|set as|back up now|check for update|restore|archive|screen lock|private space|work profile|bug report|screenshot|free up|set up|try it|join|share|print)\b/i;
/** Inside an app on the mapping phone, opening a "New / Add / Share" sheet is safe (nothing is saved: the mapper never
 *  presses the sheet's save, send or done); in Settings "Add" can add a user or a guest, so there it stays off. */
const APP_SAFE = /^\s*(add|new|create|compose|share|start chat|start)\b/i;
export const isDangerousIn = (label: string, inApp: boolean) =>
  inApp &&
  APP_SAFE.test(label) &&
  !/\b(user|guest|account|profile|card|payment|pass)\b/i.test(label)
    ? false
    : DANGER.test(label);
/** System apps that hold pages of the phone's Settings (Android): the map follows Settings into them. */
export const SETTINGS_FAMILY =
  /^com\.(google\.)?android\.(permissioncontroller|settings\.intelligence|apps\.wellbeing|apps\.wallpaper|apps\.restore|providers\.media\.module|as|cellbroadcastreceiver|emergency|safetycenter)\b/;
/** Pages of legal text (licence lists open one external viewer per entry): recorded, not walked. */
const LOW_VALUE =
  /\b(licen[cs]es?|open[- ]source|third[- ]party notices|terms of (service|use)|privacy policy|legal (information|notices?)|regulatory labels?)\b/i; // (Legal Notices: one long text page, ~50 s of swipes on iOS 18, 2026-10-30)
export const isLowValue = (label: string) => LOW_VALUE.test(label);
/** Pages whose rows pick a value for the whole phone (language, region, time zone, keyboard, sounds, theme…): read,
 *  but nothing on them is tapped — one tap would change the phone the rest of the map is read on. */
const READ_ONLY =
  /\b(languages?|region|time ?zone|keyboards?|input|fonts?|wallpaper|ringtones?|sounds?|tones?|accent|colou?rs?|theme|display size|text size|font size|voices?|date & time|default apps?|units?|calendar type|number format)\b/i;
export const isReadOnlyPage = (label: string) => READ_ONLY.test(label);

/** The targets on one view of a screen. iOS: a row that opens a page has a chevron; Android: a clickable row, a switch
 *  inside it makes it a toggle (tapping the row flips it). */
export function targetsOf(o: Observation, platform: Platform, scroll: number): Target[] {
  const ns = flat(o.tree),
    out: Target[] = [],
    seen = new Set<string>();
  const chevrons = ns.filter((n) => CHEVRON.test(n.id ?? n.name ?? ''));
  const tabBars = ns.filter((n) => /^Tab Bar$/i.test(n.name ?? '') || /tabbar/i.test(n.id ?? ''));
  // Android: 3–6 clickable items side by side along the bottom are a tab bar (each opens a top-level page of the app).
  const low = ns.filter(
    (n) =>
      attr(n, 'clickable') === 'true' &&
      n.bounds.y > o.viewport.h * 0.86 &&
      n.bounds.w < o.viewport.w * 0.4 &&
      n.bounds.h < o.viewport.h * 0.12,
  );
  const bottomBar = new Set(
    platform === 'android' &&
      low.length >= 3 &&
      low.length <= 6 &&
      Math.max(...low.map((n) => n.bounds.y)) - Math.min(...low.map((n) => n.bounds.y)) < 40
      ? low
      : [],
  );
  const add = (t: Target) => {
    const k = `${t.kind}|${t.id ?? ''}|${t.label}`;
    if (t.label && !seen.has(k)) {
      seen.add(k);
      out.push(t);
    }
  };
  for (const n of ns) {
    if (n.bounds.w <= 0 || n.bounds.h <= 0) continue;
    if (platform === 'ios') {
      // The navigation bar: back is how the mapper leaves, not a target; its other buttons (More, Edit, +) are actions.
      if (n.bounds.y < 110 && n.role === 'button') {
        const l = labelOf(n);
        if (
          l &&
          !/^(Back|Dictate)$/.test(l) &&
          n.id !== 'BackButton' &&
          !/backInHistory|forwardInHistory/.test(n.id ?? '')
        )
          add({ label: l, id: n.id, kind: 'action', scroll });
        continue;
      }
      // A tab bar's items (iOS lists them as radio buttons in the "Tab Bar" group): the app's top-level pages.
      if (
        n.role === 'radio' &&
        (tabBars.some(
          (b) => n.bounds.y >= b.bounds.y - 2 && n.bounds.y < b.bounds.y + b.bounds.h,
        ) ||
          n.bounds.y > o.viewport.h * 0.85)
      ) {
        const l = labelOf(n);
        if (l) add({ label: l, id: n.id, kind: 'tab', scroll });
        continue;
      }
      // (iOS 17 and 18 Settings list a switch as a CheckBox with the switch subrole: ios-18 Keyboard 2026-10-30)
      if (n.role === 'switch' || n.role === 'checkbox') {
        add({ label: labelOf(n), id: n.id, kind: 'toggle', value: n.value, scroll });
        continue;
      }
      if (n.role === 'other' && n.attrs?.ocr) {
        add({ label: clean(n.name), id: n.id, kind: 'toggle', scroll });
        continue;
      }
      if (n.role === 'textfield' || n.role === 'securefield') {
        add({ label: labelOf(n), id: n.id, kind: 'field', scroll });
        continue;
      }
      if (n.role === 'tab') {
        const l = labelOf(n);
        if (l) add({ label: l, id: n.id, kind: 'tab', scroll });
        continue;
      }
      // Files' items (icons named "QA Notes, txt" / "QA Folder, Folder"): the first folder and the first file stand for
      // all (a folder opens its list, a file its preview).
      if (
        n.role === 'text' &&
        attr(n, 'type') === 'GenericElement' &&
        n.id &&
        /^.+, (Folder|[A-Za-z0-9]{1,5})$/.test(n.id) &&
        n.bounds.h >= 40
      ) {
        const folder = /, Folder$/.test(n.id),
          first = ns.find(
            (k) =>
              k.role === 'text' &&
              attr(k, 'type') === 'GenericElement' &&
              k.id &&
              /^.+, (Folder|[A-Za-z0-9]{1,5})$/.test(k.id) &&
              k.bounds.h >= 40 &&
              /, Folder$/.test(k.id) === folder,
          );
        if (first === n) add({ label: n.id, id: n.id, kind: 'nav', scroll });
        continue;
      }
      // A grid of pictures (Photos' library, an album): the first one stands for all (it opens the photo viewer).
      if (n.role === 'image' && n.id && n.bounds.w >= 60 && n.bounds.h >= 60 && n.bounds.y > 100) {
        const same = ns.filter((k) => k.role === 'image' && k.id === n.id && k.bounds.w >= 60);
        if (same.length >= 3 && same[0] === n && labelOf(n))
          add({ label: labelOf(n), id: n.id, kind: 'nav', scroll });
        continue;
      }
      // iOS 17 and 18 Settings (and their per-app pages): a row is a group holding its icon, its text and a "chevron"
      // button — not a button of its own, as on iOS 27. Read as a nav row named by the group (else its text), found again
      // by the text's id (ios-18 General, ios-17 first screen, 2026-10-30: every row read as a bare "chevron", so Settings
      // came out "complete" at 1 screen on iOS 17 and with no rows under any page on iOS 18).
      if (
        n.role !== 'button' &&
        n.role !== 'cell' &&
        n.bounds.h >= 30 &&
        n.bounds.h <= 120 &&
        n.bounds.w >= o.viewport.w * (o.viewport.w >= 700 ? 0.3 : 0.6)
      ) {
        const kids = n.children ?? [],
          txt = kids.find((k) => k.role === 'text' && clean(k.name));
        if (txt && kids.some((k) => CHEVRON.test(k.id ?? k.name ?? ''))) {
          add({ label: clean(n.name) || clean(txt.name), id: txt.id ?? n.id, kind: 'nav', scroll });
          continue;
        }
      }
      // iOS 26/27 per-app Siri / Search pages: a switch row is an empty group whose id is its title ("Show App in Search"),
      // the switch itself not in the tree (ios-27 Apps › Wallet › Search, 2026-10-30; the reviewed iOS 27 map had these
      // pages with no rows at all). Kept as toggles.
      if (
        n.role === 'other' &&
        !n.name &&
        !(n.children ?? []).length &&
        n.id &&
        /^[A-Z][^\s]*( [^\s]+){1,6}$/.test(n.id) &&
        n.bounds.h >= 40 &&
        n.bounds.h <= 90 &&
        n.bounds.w >= o.viewport.w * (o.viewport.w >= 700 ? 0.3 : 0.6)
      ) {
        add({ label: n.id, id: n.id, kind: 'toggle', scroll });
        continue;
      }
      // iPad: a sidebar beside the page (Settings, Files…): its rows are buttons without chevrons, each showing a page in
      // the pane on the right — read as tabs (one level, no back: the sidebar stays). iOS 18 iPad Settings 2026-10-31:
      // the rows were actions, so Settings came out "complete" at 5 screens.
      // (iOS 17: a sidebar row is a labelled group holding its text, not a button)
      if (
        (n.role === 'button' ||
          n.role === 'cell' ||
          ((n.role === 'text' || n.role === 'other') &&
            !!n.name &&
            (n.children ?? []).some((k) => k.role === 'text'))) &&
        o.viewport.w >= 700 &&
        n.bounds.x < o.viewport.w * 0.05 &&
        n.bounds.x + n.bounds.w <= o.viewport.w * 0.5 &&
        n.bounds.h >= 36 &&
        n.bounds.h <= 120 &&
        n.bounds.y > 110 &&
        !flat(n).some((k) => CHEVRON.test(k.id ?? k.name ?? '')) &&
        !chevrons.some((c) => {
          const cy = c.bounds.y + c.bounds.h / 2;
          return cy > n.bounds.y && cy < n.bounds.y + n.bounds.h && c.bounds.x < o.viewport.w * 0.5;
        })
      ) {
        const l = labelOf(n);
        if (l && l !== 'Dictate') {
          add({ label: l, id: n.id, kind: 'tab', scroll });
          continue;
        }
      }
      if (n.role !== 'button' && n.role !== 'cell') continue;
      const label = labelOf(n);
      if (!label || label === 'Dictate' || CHEVRON.test(n.id ?? label)) continue;
      // iOS 27 lists a row's chevron next to the row, not inside it: a chevron on the row's line makes it a nav row.
      const chevron =
        flat(n).some((k) => CHEVRON.test(k.id ?? k.name ?? '')) ||
        chevrons.some((c) => {
          const cy = c.bounds.y + c.bounds.h / 2;
          return (
            cy > n.bounds.y &&
            cy < n.bounds.y + n.bounds.h &&
            c.bounds.x > n.bounds.x + n.bounds.w * 0.6
          );
        });
      add({
        label,
        id: n.id && !/^(chevron|Dictate)/.test(n.id) ? n.id : undefined,
        kind: chevron ? 'nav' : n.role === 'cell' ? 'select' : 'action',
        scroll,
      });
    } else {
      const kids = flat(n).slice(1);
      if (attr(n, 'clickable') !== 'true' && n.role !== 'switch') continue;
      const label = labelOf(n);
      if (!label || /^(Navigate up|More options|Search settings|Search)$/i.test(label)) continue;
      const sw =
        n.role === 'switch' || n.role === 'checkbox'
          ? n
          : kids.find(
              (k) =>
                k.role === 'switch' ||
                k.role === 'checkbox' ||
                /Switch|CheckBox|CompoundButton/.test(attr(k, 'cls') ?? ''),
            );
      const radio =
        n.role === 'radio' ||
        kids.some((k) => k.role === 'radio' || /RadioButton/.test(attr(k, 'cls') ?? ''));
      if (sw)
        add({
          label,
          id: n.id,
          kind: 'toggle',
          value: sw.state.checked === undefined ? undefined : sw.state.checked ? 'on' : 'off',
          scroll,
        });
      else if (radio)
        add({
          label,
          kind: 'select',
          value: kids.some((k) => k.state.checked) ? 'selected' : undefined,
          scroll,
        });
      else if (n.role === 'textfield') add({ label, id: n.id, kind: 'field', scroll });
      else if (
        n.role === 'tab' ||
        /(navigation_bar_item|bottom_nav|tab_layout|:id\/tab)/i.test(n.id ?? '') ||
        /NavigationBarItemView|BottomNavigationItemView|TabView/.test(attr(n, 'cls') ?? '') ||
        bottomBar.has(n)
      )
        add({
          label,
          id: n.id && !/^android:id\//.test(n.id) ? n.id : undefined,
          kind: 'tab',
          scroll,
        });
      else
        add({
          label,
          id: n.id && !/^android:id\//.test(n.id) ? n.id : undefined,
          kind: n.role === 'button' && /Button$/.test(attr(n, 'cls') ?? '') ? 'action' : 'nav',
          value: summaryOf(n),
          scroll,
        });
    }
  }
  return out;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** The area to scroll: the largest scrollable element, else the screen. */
const scroller = (o: Observation) =>
  flat(o.tree)
    .filter((n) => n.scrollable)
    .sort((a, b) => b.bounds.w * b.bounds.h - a.bounds.w * a.bounds.h)[0];
/** What is on screen, for "did it change": every label in reading order. */
export const sig = (o: Observation) =>
  flat(o.tree)
    .map((n) => labelOf(n))
    .filter(Boolean)
    .join('|');
/** A hash of the screenshot: ~0.2 s against ~1–3 s for the element tree, so change / stillness is watched by pixels and
 *  the tree is read once the screen has stopped moving. (The mapper freezes the status bar clock.) */
export async function frame(s: Surface): Promise<string> {
  let bytes: Uint8Array | undefined;
  for (let i = 0; i < 3 && !bytes; i++)
    bytes = await s.screenshot().then(
      (x) => x.bytes,
      async () => {
        await sleep(500);
        return undefined;
      },
    );
  if (!bytes) bytes = (await s.screenshot()).bytes;
  return createHash('sha1').update(bytes).digest('hex');
}
/** Wait for the screen to change from `before` (up to 5 s; a frame hash) and then to stop moving (two equal frames). */
export async function settleFrames(
  s: Surface,
  before: string,
  firstWait = 300,
  changeWindow = 5000,
): Promise<string> {
  await sleep(firstWait);
  let f = await frame(s);
  const t = Date.now();
  while (f === before && Date.now() - t < changeWindow) {
    await sleep(150);
    f = await frame(s);
  }
  if (f === before) return f;
  for (let i = 0; i < 12; i++) {
    await sleep(120);
    const n = await frame(s);
    if (n === f) return n;
    f = n;
  }
  return f;
}
export async function settle(s: Surface, before?: string): Promise<Observation> {
  await settleFrames(s, before ?? (await frame(s)), 300);
  return s.observe();
}
/** iOS: the list's own scroll bar says it cannot move this way — one page ("Vertical scroll bar, 1 page"), or already at
 *  its end (100 % for a swipe up, 0 % for a swipe down); every vertical bar on the screen must agree. A page without a bar
 *  is swiped to find out, as before. Each swipe that would only prove it costs ~4 s (swipe, settle, read), and most pages
 *  are one screen (scroll-end-probe 2026-10-30, iOS 27 Settings: L4S "1 page" 3 of 3 swipes moved nothing; the first
 *  screen read 100 % after the swipe that reached its end). */
export function iosCannotScroll(o: Observation, direction: 'up' | 'down'): boolean {
  const bars = flat(o.tree).filter((n) => scrollBarOf(n) === 'vertical');
  return (
    bars.length > 0 &&
    bars.every((b) => {
      const pages = scrollBarPages(b),
        pct = /^(\d+(?:\.\d+)?)\s*%/.exec(b.value ?? '');
      return (
        pages === 1 || (!!pct && (direction === 'up' ? Number(pct[1]) >= 100 : Number(pct[1]) <= 0))
      );
    })
  );
}
/** iPad: a sidebar of rows down the left of the screen beside a page (Settings on iPadOS, 17 to 27): labelled rows from
 *  the left edge, at most half the width, three or more of them. */
export function iosSidebar(o: Observation): boolean {
  if (o.viewport.w < 700) return false;
  return (
    flat(o.tree).filter(
      (n) =>
        !!labelOf(n) &&
        n.bounds.x < o.viewport.w * 0.05 &&
        n.bounds.w >= o.viewport.w * 0.2 &&
        n.bounds.x + n.bounds.w <= o.viewport.w * 0.5 &&
        n.bounds.h >= 36 &&
        n.bounds.h <= 120 &&
        n.bounds.y > 100,
    ).length >= 3
  );
}
/** The rows on screen and where they are: equal before and after a swipe = the list did not move. */
const rowsAt = (o: Observation) =>
  flat(o.tree)
    .filter((n) => n.name && n.bounds.h > 0 && scrollBarOf(n) !== 'vertical')
    .map((n) => `${n.name}@${Math.round(n.bounds.y)}`)
    .join('|');
/** Swipe the list: the screen read after it, or null when it did not move (the end of the list). The frame says it moved
 *  only when the rows did too: a list at its end still changes the frame (the rubber-band bounce, the scroll bar
 *  flashing), on iOS 27 after every swipe — the mapper swiped each page to its 10-swipe limit and each missing row 24
 *  times, ~5 s a swipe (scroll-end-probe 2026-10-30: 9 of 10 swipes past the end "moved" the frame, not one the rows). */
async function swipe(
  s: Surface,
  o: Observation,
  direction: 'up' | 'down',
  side?: Box,
): Promise<Observation | null> {
  // (one side of an iPad's two panes: swiped on its element nearest the middle of the screen — the sidebar has no
  //  scrollable element in the tree)
  const inSide =
    side &&
    flat(o.tree)
      .filter(
        (n) =>
          n.bounds.w > 0 &&
          n.bounds.h > 0 &&
          n.bounds.w < o.viewport.w * 0.9 &&
          n.bounds.x >= side.x &&
          n.bounds.x + n.bounds.w <= side.x + side.w + 1 &&
          n.bounds.y > o.viewport.h * 0.15 &&
          n.bounds.y + n.bounds.h < o.viewport.h * 0.85,
      )
      .sort(
        (a, b) =>
          Math.abs(a.bounds.y + a.bounds.h / 2 - o.viewport.h / 2) -
          Math.abs(b.bounds.y + b.bounds.h / 2 - o.viewport.h / 2),
      )[0];
  if (side && !inSide) return null;
  const f0 = await frame(s),
    sc = inSide ?? scroller(o);
  await s.act({ kind: 'swipe', direction, ...(sc ? { ref: sc.ref } : {}) });
  if ((await settleFrames(s, f0, 200, 600)) !== f0) {
    const n = await s.observe();
    if (rowsAt(n) !== rowsAt(o)) return n;
  } // a list that moves, moves at once
  // iOS: the list says it has more pages ("Vertical scroll bar, 2 pages") but did not move — the kept-open AXe session
  // has gone stale (seen after WebDriverAgent used the simulator): it is restarted and the swipe sent once more.
  const bar = flat(o.tree).find((n) => scrollBarOf(n) === 'vertical'),
    pages = bar ? scrollBarPages(bar) : null;
  const atEnd =
    !bar || (direction === 'up' ? /^100/.test(bar.value ?? '') : /^0/.test(bar.value ?? ''));
  if (s.platform === 'ios' && pages && pages > 1 && !atEnd) {
    const { closeAxed } = await import('./axed.js');
    closeAxed(s.deviceId);
    scrollRetries++;
    console.log(`      swipe did not move a ${pages}-page list: AXe session restarted`);
    const f1 = await frame(s);
    await s.act({ kind: 'swipe', direction, ...(sc ? { ref: sc.ref } : {}) });
    if ((await settleFrames(s, f1, 200, 900)) !== f1) {
      const n = await s.observe();
      if (rowsAt(n) !== rowsAt(o)) return n;
    }
  }
  return null;
}
/** Android list swipe judged by the element tree (which the reader needs after each swipe anyway): ~0.3 s a read, where
 *  waiting for still pixels took 4–5 screenshots of ~0.2–0.4 s. Null at the end of the list (the rows did not change). */
/** Two-pane layouts (tablets: Settings on Android 12L+, list-detail apps): the scrollable lists side by side, the largest
 *  first, each only once (another scrollable over the same columns is nested in it). A phone has one. */
export const panes = (o: Observation) => {
  const out: UiNode[] = [];
  for (const n of flat(o.tree)
    .filter(
      (x) => x.scrollable && x.bounds.w >= o.viewport.w * 0.2 && x.bounds.h >= o.viewport.h * 0.3,
    )
    .sort((a, b) => b.bounds.w * b.bounds.h - a.bounds.w * a.bounds.h))
    if (
      !out.some(
        (p) => n.bounds.x < p.bounds.x + p.bounds.w - 8 && p.bounds.x < n.bounds.x + n.bounds.w - 8,
      )
    )
      out.push(n);
  return out;
};
type Box = { x: number; y: number; w: number; h: number };
async function swipeByTree(
  s: Surface,
  o: Observation,
  direction: 'up' | 'down' = 'up',
  at?: Box,
): Promise<Observation | null> {
  const sc =
      (at &&
        flat(o.tree).find(
          (n) =>
            n.scrollable &&
            Math.abs(n.bounds.x - at.x) < 6 &&
            Math.abs(n.bounds.y - at.y) < 6 &&
            Math.abs(n.bounds.w - at.w) < 6,
        )) ||
      scroller(o),
    before = sig(o);
  await s.act({ kind: 'swipe', direction, ...(sc ? { ref: sc.ref } : {}) });
  await sleep(300);
  let n = await s.observe();
  if (sig(n) !== before) return n;
  await sleep(400);
  n = await s.observe();
  return sig(n) !== before ? n : null;
}
/** How often a list swipe had to be retried (a stale AXe session): reported by the mapper. */
export let scrollRetries = 0;

/** iOS 27 Settings draws a switch row as an empty group (an id, no label, no value): its words are read off the screen
 *  (Apple's Vision text recognition) and given to the row, marked attrs.ocr, so the map can name it ("Increase Contrast"
 *  ↔ TEXT_COLORS_DARKEN). Only when such rows are on the screen. */
export async function labelSilentRows(s: Surface, o: Observation): Promise<number> {
  if (s.platform !== 'ios') return 0;
  const silent = flat(o.tree).filter(
    (n) =>
      n.role === 'other' &&
      n.id &&
      /^[A-Za-z][A-Za-z0-9_.]{3,}$/.test(n.id) &&
      !labelOf(n) &&
      n.bounds.w > o.viewport.w * 0.6 &&
      n.bounds.h >= 36 &&
      n.bounds.h <= 120 &&
      n.bounds.y > 90,
  );
  if (!silent.length) return 0;
  const { ocr } = await import('./ocr.js');
  const { writeFileSync, rmSync } = await import('node:fs');
  const os = await import('node:os');
  const pathM = await import('node:path');
  const file = pathM.join(os.tmpdir(), `qa-map-ocr-${Date.now()}.png`);
  writeFileSync(file, (await s.screenshot()).bytes);
  try {
    const lines = await ocr(file);
    let n = 0;
    for (const row of silent) {
      const inside = lines.filter((l) => {
        const cx = (l.x + l.w / 2) * o.viewport.w,
          cy = (l.y + l.h / 2) * o.viewport.h;
        return (
          cx > row.bounds.x &&
          cx < row.bounds.x + row.bounds.w * 0.75 &&
          cy > row.bounds.y &&
          cy < row.bounds.y + row.bounds.h
        );
      });
      const text = inside
        .sort((a, b) => a.y - b.y || a.x - b.x)
        .map((l) => l.text.trim())
        .join(' ')
        .trim();
      if (text) {
        row.name = text;
        row.attrs = { ...(row.attrs ?? {}), ocr: true };
        n++;
      }
    }
    return n;
  } catch {
    return 0;
  } finally {
    rmSync(file, { force: true });
  }
}

/** Android two-pane (tablet Settings from 12L, list-detail apps): the first screen's list stays on the left beside every
 *  page. sideList finds it (scrollable, at the left edge, up to half the width, most of the height); pageOf is the
 *  observation without it — what a page of its own shows. Phones and single-pane screens come back unchanged. */
export const sideList = (o: Observation) =>
  flat(o.tree).find(
    (n) =>
      n.scrollable &&
      n.bounds.x < o.viewport.w * 0.05 &&
      n.bounds.w >= o.viewport.w * 0.2 &&
      n.bounds.w <= o.viewport.w * 0.5 &&
      n.bounds.h >= o.viewport.h * 0.5,
  );
export function pageOf(o: Observation): Observation {
  const l = sideList(o);
  if (!l) return o;
  const x0 = l.bounds.x + l.bounds.w + 4;
  const keep = (n: UiNode): UiNode | null =>
    n.bounds.w > 0 && n.bounds.x + n.bounds.w <= x0
      ? null
      : { ...n, children: (n.children ?? []).map(keep).filter((c): c is UiNode => !!c) };
  return { ...o, tree: keep(o.tree) ?? o.tree };
}

/** Read a whole screen: every view down to the end of its list, then back to the top. */
export async function readScreen(
  s: Surface,
  maxSwipes = 10,
  current?: Observation,
  allPanes = false,
): Promise<ScreenRead & { obs: Observation }> {
  const first = current ?? (await s.observe());
  await labelSilentRows(s, first);
  // A page beside the first screen's list (Android two-pane) is read without that list: its rows are the first screen's,
  // and taken as the page's they sent the tablet mapper into every section from inside every other (android-33/34-tablet
  // 2026-10-30: ~250 pages each mapped twice under detours like "Mobile plan › Accessibility"). allPanes: the first screen.
  const page = (o: Observation) => (s.platform === 'android' && !allPanes ? pageOf(o) : o);
  const pageBox = (o: Observation): Box | undefined => {
    if (s.platform !== 'android' || allPanes || !sideList(o)) return undefined;
    const sc = flat(pageOf(o).tree)
      .filter((n) => n.scrollable && n.bounds.w > 0)
      .sort((a, b) => b.bounds.w * b.bounds.h - a.bounds.w * a.bounds.h)[0];
    return sc ? { ...sc.bounds } : undefined;
  };
  const targets = targetsOf(page(first), s.platform, 0),
    texts = new Set<string>();
  const keep = (o: Observation) =>
    flat(page(o).tree).forEach((n) => {
      if (n.role === 'text' && clean(n.name)) texts.add(clean(n.name));
    });
  keep(first);
  let o = first,
    swipes = 0;
  // allPanes (Android): each list side by side scrolled to its end in turn — for an app's first screen on a two-pane
  // tablet, whose own list is the left pane: scrolling only the page beside it left every row below the fold unread
  // (android-34-tablet 2026-10-30: no System, Security & privacy, Accessibility… in the map). Not for the pages under it:
  // there the left pane is the first screen's list again, and reading all of it put every one of its rows on each page.
  const sides: Array<Box | undefined> =
    s.platform === 'android' && allPanes && maxSwipes > 0
      ? panes(first)
          .slice(0, 3)
          .map((n) => ({ ...n.bounds }))
      : [];
  for (const side of sides.length > 1 ? sides : [pageBox(first)])
    for (let k = 0; k < maxSwipes; k++, swipes++) {
      if (s.platform === 'android') {
        const n = await swipeByTree(s, o, 'up', side);
        if (!n) break;
        o = n;
      } // the tree is read anyway: no screenshot loop
      else {
        if (iosCannotScroll(o, 'up')) break;
        const n = await swipe(s, o, 'up');
        if (!n) break;
        o = n;
      }
      await labelSilentRows(s, o);
      keep(o);
      for (const t of targetsOf(page(o), s.platform, swipes + 1))
        if (!targets.some((x) => x.kind === t.kind && x.label === t.label && x.id === t.id))
          targets.push(t);
    }
  // Left at the end of the list: the mapper opens the rows bottom-up from here (findRow looks both ways).
  return {
    title: titleOf(page(first), s.platform),
    app: first.app.id,
    screen: first.app.screen,
    outside: first.outside,
    targets,
    texts: [...texts].slice(0, 80),
    obs: first,
  };
}

/** Labels compared the way a person reads them: curly and straight quotes, the hyphens Android uses in "Wi‑Fi", case. */
export const sameText = (a: string, b: string) => {
  const n = (x: string) =>
    x
      .replace(/[\u2018\u2019\u02bc]/g, "'")
      .replace(/[\u201c\u201d]/g, '"')
      .replace(/[\u2010-\u2013\u00ad]/g, '-')
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase();
  return n(a) === n(b);
};
/** A step's label may end or start with * ("Location*" = a row that starts with Location, "*, Dark" = one that ends with ", Dark"):
 *  rows whose label carries a changing value (the current setting, a clock). */
// "*" at the start, the end, or once inside ("All * notifications": the app's name between the words).
export const labelMatches = (label: string, want: string) => {
  const i = want.indexOf('*');
  return i > 0 && i < want.length - 1
    ? label.length >= want.length - 1 &&
        sameText(label.slice(0, i), want.slice(0, i)) &&
        sameText(label.slice(label.length - (want.length - i - 1)), want.slice(i + 1))
    : labelMatchesEnds(label, want);
};
const labelMatchesEnds = (label: string, want: string) =>
  want.startsWith('*')
    ? sameText(label.slice(-(want.length - 1)), want.slice(1))
    : want.endsWith('*')
      ? sameText(label.slice(0, want.length - 1), want.slice(0, -1))
      : sameText(label, want);
const matches = (n: UiNode, step: PathStep) =>
  (step.id ? n.id === step.id : false) || labelMatches(labelOf(n), step.label);
/** Find a row by id / label on the current screen: on this view, else scrolling back towards the top, else on towards
 *  the end. Returns the element to tap (the row, or its title). */
export async function findRow(
  s: Surface,
  step: PathStep,
  maxSwipes = 12,
  current?: Observation,
): Promise<{ node: UiNode; obs: Observation } | null> {
  // Two-pane (Android): a row of the page before the list beside it — a page's "Notifications" row, not the first
  // screen's section of that name on the left (the list comes first in the tree); the list's rows stay reachable after.
  const look = (o: Observation) =>
    (s.platform === 'android' && sideList(o) ? lookIn(pageOf(o)) : null) ?? lookIn(o);
  const lookIn = (o: Observation) => {
    const ns = flat(o.tree).filter(
      (n) =>
        n.bounds.w > 0 &&
        n.bounds.h > 0 &&
        n.bounds.y > (s.platform === 'ios' ? 100 : 200) &&
        n.bounds.y + n.bounds.h / 2 < o.viewport.h * 0.975,
    ); // tab bars and toolbars sit low; the home indicator is below
    const hit =
      (step.id && ns.find((n) => n.id === step.id)) ||
      ns.find(
        (n) =>
          (attr(n, 'clickable') === 'true' ||
            n.role === 'button' ||
            n.role === 'cell' ||
            n.role === 'switch' ||
            n.role === 'tab') &&
          matches(n, step),
      ) ||
      // (iOS 17/18: the row is a group holding a chevron; a section heading with the same words comes first in the tree —
      //  recipe proof iOS 17, 2026-10-31: "Developer" tapped its heading twice and never opened)
      ns.find(
        (n) =>
          matches(n, step) && (n.children ?? []).some((k) => CHEVRON.test(k.id ?? k.name ?? '')),
      ) ||
      // (not a bare text flush with the left edge: iOS 17 Settings lists a hidden "Developer" at x 0 under its title, found
      //  before the real row — tap-probe 2026-10-31)
      ns.find(
        (n) =>
          matches(n, step) &&
          !(
            s.platform === 'ios' &&
            n.role === 'text' &&
            n.bounds.x <= 1 &&
            !(n.children ?? []).length
          ),
      );
    if (hit) return hit;
    // A button in the navigation bar (Calendar's Add, Search, the view switch): last, and never the back button
    // (whose label is the parent page's name).
    return (
      (s.platform === 'ios' &&
        flat(o.tree).find(
          (n) =>
            n.role === 'button' &&
            n.id !== 'BackButton' &&
            n.bounds.y > 40 &&
            n.bounds.y <= 100 &&
            n.bounds.w > 0 &&
            matches(n, step),
        )) ||
      // Android: the app bar / search bar (Phone's voice search, an overflow menu), never "Navigate up".
      (s.platform === 'android' &&
        flat(o.tree).find(
          (n) =>
            (attr(n, 'clickable') === 'true' || n.role === 'button') &&
            n.bounds.y > 60 &&
            n.bounds.y <= 200 &&
            n.bounds.w > 0 &&
            !/^Navigate up$/i.test(labelOf(n)) &&
            matches(n, step),
        )) ||
      null
    );
  };
  let o = current ?? (await s.observe()),
    hit = look(o);
  if (hit) return { node: hit, obs: o };
  // Android: each list side by side is scrolled in turn (two-pane Settings on tablets: a row of the first screen's list is
  // not found by scrolling the page beside it, android-34-tablet 2026-10-29: every flow failed to find "System").
  // iPad: the sidebar first, then the page beside it (qf1101, iPad 17 Settings: an app at the foot of the sidebar was
  // looked for by scrolling the General page on the right — "QA Lab is not on General").
  const sides: Array<Box | undefined> =
    s.platform === 'android'
      ? panes(o)
          .slice(0, 3)
          .map((n) => ({ ...n.bounds }))
      : iosSidebar(o)
        ? [
            { x: 0, y: 0, w: o.viewport.w * 0.4, h: o.viewport.h },
            { x: o.viewport.w * 0.4, y: 0, w: o.viewport.w * 0.6, h: o.viewport.h },
          ]
        : [];
  for (const side of sides.length > 1 ? sides : [undefined])
    for (const dir of ['down', 'up'] as const)
      for (let i = 0; i < maxSwipes; i++) {
        if (s.platform === 'android') {
          const n = await swipeByTree(s, o, dir, side);
          if (!n) break;
          o = n;
        } else {
          if (!side && iosCannotScroll(o, dir)) break;
          const n = await swipe(s, o, dir, side);
          if (!n) break;
          o = n;
        }
        hit = look(o);
        if (hit) return { node: hit, obs: o };
      }
  return null;
}

/** Tap a row (found by id / label, scrolling for it) and wait for the next screen. */
export async function tapRow(
  s: Surface,
  step: PathStep,
  current?: Observation,
  maxSwipes = 12,
): Promise<Observation> {
  for (let attempt = 0; ; attempt++) {
    const f = await findRow(s, step, maxSwipes, attempt ? undefined : current);
    if (!f)
      throw new Error(
        `"${step.label}"${step.id ? ` (#${step.id})` : ''} is not on ${titleOf(await s.observe(), s.platform)}`,
      );
    const f0 = await frame(s);
    const r = await s.act({ kind: 'tap', ref: f.node.ref });
    if (!r.applied) throw new Error(`tap "${step.label}": ${r.error ?? 'not applied'}`);
    // A page opens within ~1 s; a row that opens nothing (a switch, a radio, a dead row) is given 2 s, not 5.
    await settleFrames(s, f0, 300, 2000);
    const o = await s.observe();
    // The list moved between reading it and the tap (Android 10 Settings' suggestion card loading in above the rows):
    // the tap opened the row beside it. Its page is titled with that other row's name: back, and tap again once
    // (2026-10-30, Android 10 phone: "Display" opened "Apps & notifications", the dark-theme recipe failed).
    // (only a row the user taps, and only when the title changed: App permissions › Camera keeps the toolbar title
    // "Chrome", which the page before also showed — read as a sibling, the recipe went back, android-35 2026-10-30)
    const want = (step.label ?? '').trim().toLowerCase(),
      got = titleOf(o, s.platform).trim().toLowerCase(),
      before = titleOf(f.obs, s.platform).trim().toLowerCase();
    const sibling =
      !!want &&
      !!got &&
      got !== want &&
      got !== before &&
      !got.includes(want) &&
      flat(f.obs.tree).some(
        (n) =>
          n !== f.node &&
          (attr(n, 'clickable') === 'true' || n.role === 'cell' || n.role === 'button') &&
          labelOf(n).trim().toLowerCase() === got,
      );
    if (!sibling || attempt) return o;
    const f1 = await frame(s);
    await s.act({ kind: 'back' });
    await settleFrames(s, f1, 300, 2000);
  }
}

/** Tap a row that opens a page; iOS: once more when nothing new came up (see walk). Returns the screen after it. */
export async function openRow(s: Surface, step: PathStep): Promise<Observation> {
  const before = await s.observe();
  let o = await tapRow(s, step, before);
  // (a page slow to open — Settings › Apps lists every app — is given 1.5 s more before it counts as not opened)
  // (nothing new on the screen either: a sheet keeps the page's title but brings its own rows — Contacts' Add, 2026-10-30)
  const unchanged = (x: Observation) => {
    const a = new Set(targetsOf(before, s.platform, 0).map((t) => t.label)),
      b = targetsOf(x, s.platform, 0).map((t) => t.label);
    return (
      titleOf(x, s.platform) === titleOf(before, s.platform) &&
      b.filter((l) => !a.has(l)).length <= 1
    );
  };
  if (s.platform === 'ios' && unchanged(o)) {
    await sleep(1500);
    o = await s.observe();
  }
  if (s.platform === 'ios' && unchanged(o) && (await findRow(s, step, 0, o))) {
    console.log(`      walk: "${step.label}" opened nothing: tapped again`);
    o = await tapRow(s, step, o);
  }
  return o;
}

/** Open an app at its first screen (not wherever it was left). */
export type Shell = (cmd: string) => Promise<{ stdout: string }>;
export async function openFresh(
  s: Surface,
  appId: string,
  shell?: Shell,
  opts: { keepProcess?: boolean } = {},
): Promise<void> {
  if (s.platform === 'android' && shell) {
    // A new task at the launcher activity (-S stops the app first, CLEAR_TASK drops any page it was left on).
    // keepProcess (the device mapper): CLEAR_TASK only. Stopping the app leaves its render threads behind in the emulator
    // (2026-10-27, emulator 37.2: ~16 threads and ~130 MB per stop, never freed; with CLEAR_TASK alone none, and twice as fast).
    const comp = (
      await shell(
        `cmd package resolve-activity --brief -c android.intent.category.LAUNCHER ${appId}`,
      )
    ).stdout
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.startsWith(appId + '/'))
      .pop();
    // (the shade or Quick Settings left down by a system surface would be read as the app's first screen:
    // android-33-tablet 2026-10-29, Clock mapped from Quick Settings)
    if (comp) {
      await shell('cmd statusbar collapse').catch(() => undefined);
      await shell(`am start${opts.keepProcess ? '' : ' -S'} -W -f 0x10008000 -n ${comp}`);
      await settleFrames(s, '', 800);
      return;
    }
  }
  await s.act({ kind: 'launch', appId });
  await settleFrames(s, '', 800);
}

/** First-run prompts a fresh phone shows over its own apps (iOS 27 Settings asks the age range; welcome / what's-new
 *  sheets): answered with the plain choice so the app underneath can be read. Each answer is returned for the map. */
const FIRST_RUN = [
  /^Adult, 18 or older$/, // iOS 27 Settings asks the age range
  /without (an |a Google )?account|without signing in|sign in later|use without|skip sign.?in|continue as guest/i, // Google apps' sign-in walls
  /^(While using the app|Only this time|Allow|Allow all|Allow Full Access|Allow While Using App)$/i, // permission prompts of a first launch
  /^(Next page|Next|Got it|Skip|Not now|Not Now|No thanks|Maybe later|Later|Dismiss|Close|OK|Continue|Done|Get started|Start)$/i,
];
/** A fresh phone's apps open on welcome pages, sign-in walls and permission prompts before their own screens: each is
 *  answered with the plain choice (never signing in) so the app underneath can be read; an account sheet that opens
 *  anyway is backed out of. Each answer is returned for the map. */
export async function clearFirstRun(s: Surface, max = 10, patient = false): Promise<string[]> {
  const answered: string[] = [];
  let misses = 0;
  for (let i = 0; i < max; i++) {
    const o = await s.observe();
    if (/addaccount|AccountSetup|SignIn|accountsettings|minutemaid/i.test(o.app.screen ?? '')) {
      answered.push(`${o.app.screen}: back`);
      const f0 = await frame(s);
      await s.act({ kind: 'back' });
      await settleFrames(s, f0);
      continue;
    }
    const ns = flat(o.tree).filter(
      (n) =>
        n.bounds.w > 0 &&
        n.bounds.h > 0 &&
        (n.role === 'button' || n.role === 'cell' || attr(n, 'clickable') === 'true'),
    );
    // Android's dialog about another process over the app ("System UI isn't responding", "X keeps stopping"): Wait / Close
    // app, not an answer of the app's own (android-35-tablet, 2026-10-29: System UI's dialog was mapped as every app's
    // first screen, one screen each).
    const said = flat(o.tree)
        .map((n) => n.name ?? '')
        .join('\n'),
      anr = /isn[\u2019']t responding/i.test(said),
      crash = /keeps stopping|has stopped/i.test(said);
    const sysBtn =
      (anr || crash) && ns.find((n) => (anr ? /^wait$/i : /^close app$|^ok$/i).test(labelOf(n)));
    if (sysBtn) {
      misses = 0;
      const f0 = await frame(s);
      await s.act({ kind: 'tap', ref: sysBtn.ref });
      await settleFrames(s, f0);
      await sleep(2000);
      continue;
    }
    // The last match in the tree is the one drawn on top (a welcome sheet over the app). Never a suggestion card's own
    // button in the app (Health's "Get Started" cards each start a set-up flow).
    const top = ns.filter((n) => !/SuggestedAction/i.test(n.id ?? '')).reverse();
    let hit: UiNode | undefined;
    for (const re of FIRST_RUN) {
      hit = top.find((n) => re.test(labelOf(n)));
      if (hit) break;
    }
    // An app still loading shows its welcome page a moment later: looked at twice more before giving up.
    if (!hit) {
      if (patient && misses++ < 2) {
        await sleep(1500);
        continue;
      }
      break;
    }
    answered.push(`${titleOf(o, s.platform)}: ${labelOf(hit)}`);
    const f0 = await frame(s);
    await s.act({ kind: 'tap', ref: hit.ref });
    await settleFrames(s, f0);
  }
  return answered;
}

/** Walk a recorded path from the app's first screen. */
export async function walk(
  s: Surface,
  appId: string,
  path: PathStep[],
  shell?: Shell,
  opts: { keepProcess?: boolean } = {},
): Promise<void> {
  console.log(`      walk ${path.map((p) => p.label).join(' › ') || '(first screen)'}`);
  await openFresh(s, appId, shell, opts);
  await clearFirstRun(s);
  // A tap that opened nothing (the same title, the row still there: a dropped touch — the AXe daemon's touches land ~9 in
  // 10, ios-switch-flip-probe) is sent once more; without it the walk went on from the wrong page (iOS 17 Settings,
  // 2026-10-30: "Siri Responses is not on Settings").
  for (const step of path) await openRow(s, step);
}

/** A screen's identity for "seen it already": its title and the labels on its first view (different paths to the same
 *  page, and pages built from one template — every app's App info — share it). */
export const viewId = (o: Observation, platform: Platform) =>
  `${titleOf(o, platform)}|${targetsOf(o, platform, 0)
    .map((t) => t.label)
    .sort()
    .slice(0, 25)
    .join('|')}`;
