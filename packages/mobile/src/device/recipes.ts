// Device knowledge pack, step 3: recipes — the phone's own screens walked step by step with no model, so a device
// action can be shown on the video (Settings opened, the row tapped, the switch flipped) instead of done silently.
// Recipes live in device-packs/recipes.json (paths read off the pack's ui-map); any other Settings screen is
// reached by name through the map itself (navigate). How the AI finds one: the controller's prompt lists the recipes
// for its platform (brain/prompts.ts recipePrompt: id, what it does, its parameters) whenever the request reaches the
// phone's own screens; for anything else it names a screen and findScreen() searches the map (titles, path labels,
// rows) for the best match.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Observation, Platform, Surface, UiNode } from '../surface.js';
import { run, runBinary } from '../util/exec.js';
import { rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as android from './android.js';
import { axedCall } from './axed.js';
import { wdaBuilt, wdaFor } from './wda.js';
import {
  findRow,
  labelMatches,
  labelOf,
  openFresh,
  sameText,
  settle,
  frame,
  tapRow,
  titleOf,
  walk,
  type PathStep,
  type Shell,
  openRow,
  iosSettingsHome,
} from './system-ui.js';

// QA_PACKS_DIR: a training server's pack being built (the runner's bundled scripts sit elsewhere than the engine).
const PACKS =
  process.env.QA_PACKS_DIR ??
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../device-packs');

export type RecipeStep =
  | { open: string } // the app (bundle id / package), at its first screen
  | { intent: string; data?: string; extras?: Record<string, string> } // Android: am start -a <intent> [-d <data>] [--es k v] (straight to a Settings page)
  | { path: string[] } // rows tapped in order (labels, read off the ui-map)
  | { tap: string } // one row / button by its label
  | { tapIf: string } // a button that shows only sometimes (a confirmation alert): tapped when it is on screen
  | { toggle: string; id?: string; to: string } // a switch row set to on / off (left alone when it already is); id when the row has no label (iOS 27 Settings)
  | { expect: string } // this label must be on screen (the recipe is on the right page)
  | { back: true }
  | { home: true };
export type Recipe = {
  id: string;
  platform: Platform;
  intent: string;
  keywords?: string[];
  /** Parameter → what it is (shown to the model); steps use {name}. */
  params?: Record<string, string>;
  steps: RecipeStep[];
  /** The direct device op (DEVICE_OPS) with the same effect: what conformance checks it against, the silent alternative. */
  sameAs?: string;
  /** Packs it was proven on (conformance). */
  proven?: string[];
  /** Android versions whose Settings differ (2026-10-28, packs 10-16): the steps for those API levels, and the labels a
   *  version shows instead of the ones the caller names ("Deny" for "Don't allow" before Android 12). */
  variants?: Array<{
    apis?: number[];
    steps?: RecipeStep[];
    labels?: Record<string, string>;
    /** iOS versions (majors) whose Settings differ: iOS 27 moved Appearance to the first screen; iOS 17 lists the apps at
     *  the bottom of the first screen (no Apps page). recipe proof on iOS 17 / 26, 2026-10-31. */ ios?: number[];
  }>;
};
/** The steps and label changes of a recipe on a phone of API level `api` (the default steps when no variant names it). */
export function recipeFor(
  recipe: Recipe,
  api: number | null,
  iosMajor: number | null = null,
): { steps: RecipeStep[]; labels: Record<string, string> } {
  const v = api
    ? recipe.variants?.find((x) => x.apis?.includes(api))
    : iosMajor
      ? recipe.variants?.find((x) => x.ios?.includes(iosMajor))
      : undefined;
  return { steps: v?.steps ?? recipe.steps, labels: v?.labels ?? {} };
}

let cache: Recipe[] | null = null;
export function recipes(platform?: Platform): Recipe[] {
  cache ??= existsSync(path.join(PACKS, 'recipes.json'))
    ? (JSON.parse(readFileSync(path.join(PACKS, 'recipes.json'), 'utf8')) as { recipes: Recipe[] })
        .recipes
    : [];
  return platform ? cache.filter((r) => r.platform === platform) : cache;
}

/** Words of a request or a label: quotes and hyphens folded ("Wi‑Fi" = "wifi"), a few everyday names mapped to the ones
 *  Settings uses. The model does the real matching; this only has to put the right screen in the top few. */
const SYNONYMS: Array<[RegExp, string]> = [
  [/\bdark mode\b/g, 'dark theme'],
  [/\bflight mode\b/g, 'airplane mode'],
  [/\bfont size\b/g, 'text size display size'],
  [/\breduce motion\b/g, 'remove animations motion'],
  [/\bwifi\b/g, 'wifi internet'],
  [/\bmobile data\b/g, 'mobile data sims'],
  [/\bdo not disturb\b/g, 'do not disturb modes'],
  [/\bpermissions?\b/g, 'permission permissions'],
];
const words = (s: string) => {
  let t = s
    .toLowerCase()
    .replace(/[\u2018\u2019']/g, '')
    .replace(/[\u2010-\u2013-]/g, '');
  for (const [re, to] of SYNONYMS) t = t.replace(re, to);
  return t
    .replace(/[^a-z0-9& ]+/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 1);
};
const score = (query: string[], hay: string) => {
  const h = ` ${words(hay).join(' ')} `;
  return query.reduce((n, w) => n + (h.includes(` ${w} `) ? 2 : h.includes(w) ? 1 : 0), 0);
};

/** Recipes ranked for a request in plain words ("turn off camera access for Chrome on video"). */
export function findRecipes(
  query: string,
  platform: Platform,
  top = 5,
): Array<{ recipe: Recipe; score: number }> {
  const q = words(query);
  return recipes(platform)
    .map((recipe) => ({
      recipe,
      score: score(
        q,
        [recipe.id.replace(/[._]/g, ' '), recipe.intent, ...(recipe.keywords ?? [])].join(' '),
      ),
    }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, top);
}

type MapScreen = {
  path: PathStep[];
  title?: string;
  intent?: string;
  targets?: Array<{ label: string; kind: string }>;
  external?: string;
  error?: string;
  same?: string;
};
/** Screens of the pack's map that match a name ("color and motion", "remove animations"): the path to walk, best first.
 *  A row's label matches too (the screen that holds a "Remove animations" switch). */
export function findScreen(
  query: string,
  pack: string,
  app: string,
  top = 5,
): Array<{
  key: string;
  path: PathStep[];
  title?: string;
  score: number;
  via?: string;
  intent?: string;
}> {
  const file = path.join(PACKS, pack, 'ui-map', `${app}.json`);
  if (!existsSync(file)) return [];
  const screens = (JSON.parse(readFileSync(file, 'utf8')) as { screens: Record<string, MapScreen> })
      .screens,
    q = words(query);
  // Android Settings pages the tap map does not reach, kept with the android.settings.* action that opens them.
  const extra = path.join(PACKS, pack, 'ui-map', 'settings-intents.json');
  if (app === 'com.android.settings' && existsSync(extra))
    for (const [k, v] of Object.entries(
      (JSON.parse(readFileSync(extra, 'utf8')) as { screens: Record<string, MapScreen> }).screens,
    ))
      screens[`intent:${k}`] ??= v;
  const out: Array<{
    key: string;
    path: PathStep[];
    title?: string;
    score: number;
    via?: string;
    intent?: string;
  }> = [];
  for (const [key, s] of Object.entries(screens)) {
    if (s.external || s.error || s.same || !s.title) continue;
    // Every word of the request (one may be missing from four on) on the page's title or one row: a page with one of two
    // words is another page ("notification history" on Android 10, which has none, opened Notification vibration).
    const covers = (hay: string) => {
      const h = ` ${words(hay).join(' ')} `;
      return q.filter((w) => h.includes(w)).length >= q.length - (q.length >= 4 ? 1 : 0);
    };
    const ownHay = `${s.title} ${s.path.at(-1)?.label ?? ''}`,
      rows = (s.targets ?? []).filter((t) => covers(t.label));
    const own = covers(ownHay) ? score(q, ownHay) * 2 : 0,
      row = Math.max(0, ...rows.map((t) => score(q, t.label)));
    const best = Math.max(own, row);
    if (!best || best < q.length * 1.2) continue; // most of the request's words, whole (2 each)
    out.push({
      key,
      path: s.path,
      title: s.title,
      score: best - s.path.length * 0.1 - (s.intent ? 0.5 : 0),
      ...(s.intent ? { intent: s.intent } : {}),
      ...(row > own
        ? { via: (s.targets ?? []).find((t) => score(q, t.label) === row)?.label }
        : {}),
    });
  }
  return out.sort((a, b) => b.score - a.score).slice(0, top);
}

const fillParams = (s: string, p: Record<string, string>) =>
  s.replace(/\{(\w+)\}/g, (_, k: string) => {
    if (p[k] === undefined) throw new Error(`recipe parameter ${k} missing`);
    return p[k]!;
  });

/** A switch's state on its row (the row itself, or a switch inside it). */
function switchState(n: UiNode, platform: Platform = 'android'): boolean | undefined {
  const all: UiNode[] = [];
  const walkN = (x: UiNode) => {
    all.push(x);
    x.children?.forEach(walkN);
  };
  walkN(n);
  const sw = all.find((x) => x.role === 'switch' || x.role === 'checkbox');
  if (!sw) return undefined;
  if (sw.value === '1' || /^on$/i.test(sw.value ?? '')) return true;
  if (sw.value === '0' || /^off$/i.test(sw.value ?? '')) return false;
  if (platform === 'android') return sw.state.checked === true; // Android lists only checked="true"
  return sw.state.checked; // iOS without a value: unknown (read off the screen)
}

/** Whether an iOS switch drawn at the right end of a row is on: the mean colour of that spot on a screenshot is green. */
async function switchLit(s: Surface, row: UiNode): Promise<boolean | undefined> {
  const shot = await s.screenshot(),
    file = path.join(tmpdir(), `qa-switch-${Date.now()}.png`);
  writeFileSync(file, shot.bytes);
  try {
    const vp = (await s.observe()).viewport,
      k = (shot.w ?? vp.w * vp.scale) / vp.w || vp.scale;
    const x = Math.round((row.bounds.x + row.bounds.w - 64) * k),
      y = Math.round((row.bounds.y + row.bounds.h / 2 - 10) * k),
      w = Math.round(52 * k),
      h = Math.round(20 * k);
    const r = await runBinary(
      'ffmpeg',
      [
        '-v',
        'error',
        '-i',
        file,
        '-vf',
        `crop=${w}:${h}:${x}:${y},scale=1:1:flags=area`,
        '-f',
        'rawvideo',
        '-pix_fmt',
        'rgb24',
        '-',
      ],
      { timeoutMs: 15_000 },
    );
    if (r.bytes.length < 3) return undefined;
    const [R, G, B] = [r.bytes[0]!, r.bytes[1]!, r.bytes[2]!];
    if (process.env.QA_RECIPE_DEBUG)
      console.log(`      switch spot rgb(${R},${G},${B}) crop ${w}x${h}+${x}+${y} k=${k}`);
    return G > R + 35 && G > B + 25;
  } finally {
    rmSync(file, { force: true });
  }
}

export type RecipeRun = { id: string; steps: string[]; ms: number };
/** Run a recipe on the surface. Throws "step N (…): why" — the caller (the model) can then take over from the screen. */
export async function runRecipe(
  s: Surface,
  recipe: Recipe,
  params: Record<string, string>,
  shell?: Shell,
  open?: (appId: string) => Promise<void>,
): Promise<RecipeRun> {
  const t0 = Date.now(),
    done: string[] = [];
  // An Android phone's version picks the recipe's variant (its own path through that version's Settings).
  const api =
    recipe.variants?.length && shell
      ? Number((await shell('getprop ro.build.version.sdk')).stdout.trim()) || null
      : null;
  const iosMajor =
    recipe.variants?.length && s.platform === 'ios'
      ? await (await import('./ios-sim.js')).iosMajorOf(s.deviceId)
      : null;
  const { steps, labels } = recipeFor(recipe, api, iosMajor);
  const fill = (x: string, p: Record<string, string>) => {
    const v = fillParams(x, p);
    return labels[v] ?? v;
  };
  for (const [i, step] of steps.entries()) {
    const what = JSON.stringify(step).replace(/[{}"]/g, '').replace(/:/g, ' ');
    try {
      if ('open' in step) {
        if (open) {
          const f0 = await frame(s),
            app = fill(step.open, params);
          await open(app);
          await settle(s, f0);
          if (s.platform === 'ios' && app === 'com.apple.Preferences') await iosSettingsHome(s);
        } else await openFresh(s, fill(step.open, params), shell, { keepProcess: true });
      } // system apps: CLEAR_TASK only (a stop leaks emulator render threads)
      else if ('intent' in step) {
        if (!shell) throw new Error('Android only');
        const f0 = await frame(s);
        await shell(
          `am start -W -f 0x10008000 -a ${fill(step.intent, params)}${step.data ? ` -d ${fill(step.data, params)}` : ''}${Object.entries(
            step.extras ?? {},
          )
            .map(([k, v]) => ` --es ${k} ${fill(v, params)}`)
            .join('')}`,
        );
        await settle(s, f0);
      } // a fresh task (CLEAR_TASK): never on top of a page left open
      // (iOS: a row that opened nothing is tapped once more — recipe proof iOS 17/26, 2026-10-31: Settings › Developer at the
      //  bottom of the first screen did not open on the first try)
      else if ('path' in step) {
        for (const l of step.path)
          await (s.platform === 'ios'
            ? openRow(s, { label: fill(l, params) })
            : tapRow(s, { label: fill(l, params) }));
      } else if ('tap' in step) {
        await tapRow(s, { label: fill(step.tap, params) });
      } else if ('tapIf' in step) {
        await new Promise((r) => setTimeout(r, 800));
        const f = await findRow(s, { label: fill(step.tapIf, params) }, 0);
        if (f) {
          const r = await s.act({ kind: 'tap', ref: f.node.ref });
          if (!r.applied) throw new Error(r.error ?? 'tap not applied');
          await new Promise((res) => setTimeout(res, 1200));
        }
      } else if ('toggle' in step) {
        const label = fill(step.toggle, params),
          want = /^(on|true|1|allow)$/i.test(fill(step.to, params));
        // The row that holds the switch (a page can also show the same words as a heading or a link to its own page).
        const pick = (o: Observation) => {
          const all: UiNode[] = [];
          const w = (x: UiNode) => {
            all.push(x);
            x.children?.forEach(w);
          };
          w(o.tree);
          // (iOS 17/18 put the id on the row's text, beside the switch in the row's group: the group that holds both —
          //  recipe proof on iOS 17, 2026-10-31: the touch went to the text's right end, the switch never flipped)
          if (step.id) {
            const byId = all.find((n) => n.id === step.id);
            if (byId)
              return switchState(byId, s.platform) === undefined
                ? (all.find(
                    (n) =>
                      n.children?.includes(byId) &&
                      n.children.some((c) => c.role === 'switch' || c.role === 'checkbox'),
                  ) ?? byId)
                : byId;
          }
          return all
            .filter(
              (n) => labelMatches(labelOf(n), label) && switchState(n, s.platform) !== undefined,
            )
            .sort((a, b) => (a.role === 'switch' ? 1 : 0) - (b.role === 'switch' ? 1 : 0))[0];
        };
        const f = await findRow(s, { label, ...(step.id ? { id: step.id } : {}) });
        if (!f) throw new Error(`no "${label}" on ${titleOf(await s.observe(), s.platform)}`);
        const row = pick(f.obs);
        if (!row) throw new Error(`"${label}" has no switch on ${titleOf(f.obs, s.platform)}`);
        // iOS 27 Settings lists a switch row as an empty group: its state is read off the screen (the switch's green).
        const state = async (n: UiNode) =>
          switchState(n, s.platform) ?? (s.platform === 'ios' ? switchLit(s, n) : undefined);
        if ((await state(row)) !== want) {
          const all: UiNode[] = [];
          const w = (x: UiNode) => {
            all.push(x);
            x.children?.forEach(w);
          };
          w(row);
          const sw = all.find((x) => x.role === 'switch' || x.role === 'checkbox');
          const f0 = await frame(s);
          // The switch itself: on a row with a link and a switch ("Dark theme" ⟩ its page | switch) the row's text opens the page.
          if (sw && s.platform === 'android') {
            const r = await s.act({ kind: 'tap', ref: sw.ref });
            if (!r.applied) throw new Error(r.error ?? 'tap not applied');
          } else {
            // A switch drawn without an element (iOS 27 Settings): touched at its spot through WebDriverAgent. On a healthy
            // simulator (ios-switch-flip-probe, Bold Text) WDA flipped it 6/6, the qa-axed daemon's touches 6/10, the AXe CLI's
            // physical tap 0/6 (the same AXe taps open QA Lab's and Settings' rows: ios-hid-clients-probe).
            const b =
              sw && sw.bounds.w > 0 && sw.bounds.w < 120
                ? sw.bounds
                : { x: row.bounds.x + row.bounds.w - 64, y: row.bounds.y, w: 64, h: row.bounds.h };
            const x = Math.round(b.x + b.w / 2),
              y = Math.round(b.y + b.h / 2);
            if (process.env.QA_RECIPE_DEBUG)
              console.log(
                `      switch touch ${x},${y} via ${wdaBuilt() ? 'WebDriverAgent' : 'AXe'}`,
              );
            if (wdaBuilt())
              await wdaFor(s.deviceId).perform([{ start: { x, y }, moves: [], holdMs: 80 }]);
            else {
              const args = [
                'touch',
                '-x',
                String(x),
                '-y',
                String(y),
                '--down',
                '--up',
                '--delay',
                '0.12',
              ];
              const r =
                (await axedCall(s.deviceId, args, 15_000)) ??
                (await run('axe', [...args, '--udid', s.deviceId], { timeoutMs: 15_000 }));
              if (r.code !== 0)
                throw new Error(`touch: ${(r.stderr || r.stdout).trim().slice(0, 200)}`);
            }
          }
          // (a switch that changes the theme makes Settings draw the page again from its top: the row is looked for again)
          const o = await settle(s, f0);
          let after = pick(o);
          for (let k = 0; k < 3 && !after; k++) {
            // A notice the change shows first and applies on its button: Android 10's "Dark theme … Got it" on a phone that
            // never had dark theme on (every job device; 2026-10-30, the dark-theme recipe failed "no longer on screen").
            const cur = await s.observe(),
              all2: UiNode[] = [];
            const w2 = (x: UiNode) => {
              all2.push(x);
              x.children?.forEach(w2);
            };
            w2(cur.tree);
            const ok = all2.find(
              (n) =>
                n.bounds.w > 0 &&
                /^(got it|ok)$/i.test(labelOf(n)) &&
                (n.role === 'button' ||
                  n.attrs?.clickable === 'true' ||
                  n.attrs?.clickable === true),
            );
            if (ok) {
              const f1 = await frame(s);
              await s.act({ kind: 'tap', ref: ok.ref });
              await settle(s, f1);
            } else await new Promise((r) => setTimeout(r, 1500));
            const f2 = await findRow(s, { label, ...(step.id ? { id: step.id } : {}) }).catch(
              () => null,
            );
            if (f2) after = pick(f2.obs);
          }
          const now = after ? await state(after) : undefined;
          if (now !== want)
            throw new Error(
              `"${label}" is ${now === undefined ? 'no longer on screen' : now ? 'still on' : 'still off'} after the tap`,
            );
        }
      } else if ('expect' in step) {
        const want = fill(step.expect, params);
        if (!(await findRow(s, { label: want }, 3)))
          throw new Error(`expected "${want}" on ${titleOf(await s.observe(), s.platform)}`);
      } else if ('back' in step) {
        const f0 = await frame(s);
        await s.act({ kind: 'back' });
        await settle(s, f0);
      } else if ('home' in step) {
        await s.act({ kind: 'home' });
      }
      done.push(what);
    } catch (e) {
      throw new Error(`recipe ${recipe.id} step ${i + 1} (${what}): ${(e as Error).message}`);
    }
  }
  return { id: recipe.id, steps: done, ms: Date.now() - t0 };
}

/** Walk to a Settings screen found by name in the pack's map (navigate). */
export async function navigateTo(
  s: Surface,
  query: string,
  pack: string,
  settingsApp: string,
  shell?: Shell,
): Promise<string> {
  const hits = findScreen(query, pack, settingsApp);
  if (!hits.length) throw new Error(`no Settings screen in the ${pack} map matches "${query}"`);
  const h = hits[0]!;
  if (h.intent && shell) {
    await shell(`am start -W -f 0x10008000 -a ${h.intent}`);
    await new Promise((r) => setTimeout(r, 1200));
    return `Opened ${h.title} (Settings page opened directly: ${h.intent})${h.via ? ` (has "${h.via}")` : ''}`;
  }
  await walk(s, settingsApp, h.path, shell);
  return `Opened ${hits[0]!.key.replace(/^\/ › /, 'Settings › ')}${hits[0]!.via ? ` (has "${hits[0]!.via}")` : ''}`;
}

/** The pack for an Android device: the reviewed android-<sdk> when there is one, else the training server's
 *  android-<sdk>-phone (2026-10-28: training packs are named per form). */
export function androidPack(sdk: string, form: 'phone' | 'tablet' = 'phone'): string {
  const has = (p: string) => existsSync(path.join(PACKS, p, 'ui-map'));
  // A tablet's own pack first (its Settings is two-pane, its pages have other paths; 2026-10-30), else the phone's.
  if (form === 'tablet' && has(`android-${sdk}-tablet`)) return `android-${sdk}-tablet`;
  return has(`android-${sdk}`)
    ? `android-${sdk}`
    : has(`android-${sdk}-phone`)
      ? `android-${sdk}-phone`
      : `android-${sdk}`;
}
/** The pack for this Android device: its version and form (a tablet: smallest width 600 dp and up). */
const formOf = new Map<string, 'phone' | 'tablet'>();
export async function androidPackOf(serial: string): Promise<string> {
  const sdk = (
    await android.adb(serial, ['shell', 'getprop ro.build.version.sdk'], 20_000)
  ).stdout.trim();
  if (!formOf.has(serial)) {
    const v = await android.viewportOf(serial).catch(() => null),
      m = v && /^(\d+)x(\d+)@([\d.]+)$/.exec(v);
    formOf.set(serial, m && Math.min(+m[1]!, +m[2]!) / +m[3]! >= 600 ? 'tablet' : 'phone');
  }
  return androidPack(sdk, formOf.get(serial));
}

/** The pack for an iOS simulator of this runtime version ("27.0") and form: an iPad's own ios-<major>-tablet first (its
 *  Settings is a sidebar beside the page, its paths differ — qf1101: iPads navigated with the iPhone's map), else the
 *  reviewed ios-<major>-<minor>, else a reviewed pack of the same major, else the training Mac's ios-<major>-phone
 *  (2026-10-28), else the newest reviewed pack (as before). */
export function iosPack(version: string, form: 'phone' | 'tablet' = 'phone'): string | undefined {
  const has = (p: string) => existsSync(path.join(PACKS, p, 'ui-map'));
  const [maj, min = '0'] = version.split('.'),
    reviewed = packsFor('ios');
  if (form === 'tablet' && has(`ios-${maj}-tablet`)) return `ios-${maj}-tablet`;
  return (
    [`ios-${maj}-${min}`].find(has) ??
    reviewed.find((p) => p.startsWith(`ios-${maj}-`)) ??
    (has(`ios-${maj}-phone`) ? `ios-${maj}-phone` : reviewed[0])
  );
}
/** iosPack for a simulator by its UDID (its runtime from simctl). */
export async function iosPackOf(udid: string): Promise<string | undefined> {
  const r = await run('xcrun', ['simctl', 'list', 'devices', '-j'], { timeoutMs: 20_000 }).catch(
    () => null,
  );
  let rt = '',
    type = '';
  try {
    for (const [r2, ds] of Object.entries(JSON.parse(r?.stdout ?? '{}').devices ?? {}) as Array<
      [string, Array<{ udid: string; name?: string; deviceTypeIdentifier?: string }>]
    >) {
      const d = ds.find((x) => x.udid === udid);
      if (d) {
        rt = r2;
        type = d.deviceTypeIdentifier ?? d.name ?? '';
        break;
      }
    }
  } catch {
    /* none */
  }
  const m = /iOS-(\d+)-(\d+)/.exec(rt);
  return m
    ? iosPack(`${m[1]}.${m[2]}`, /iPad/i.test(type) ? 'tablet' : 'phone')
    : packsFor('ios')[0];
}

/** Packs that have a map for this platform (newest first; working copies like "ios-27-0-prev" are not packs). */
export function packsFor(platform: Platform): string[] {
  const re = platform === 'ios' ? /^ios-\d+-\d+$/ : /^android-\d+(-phone|-tablet)?$/;
  return existsSync(PACKS)
    ? readdirSync(PACKS)
        .filter((d) => re.test(d) && existsSync(path.join(PACKS, d, 'ui-map')))
        .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))
    : [];
}

type AnyScreen = MapScreen & { texts?: string[]; done?: boolean };
const STOP = new Set([
  'the',
  'a',
  'an',
  'to',
  'in',
  'on',
  'of',
  'from',
  'for',
  'and',
  'or',
  'with',
  'my',
  'it',
  'its',
  'phone',
  'phones',
  'open',
  'go',
  'use',
  'using',
  'turn',
  'change',
  'set',
  'make',
  'how',
  'do',
  'then',
  'there',
  'app',
]);
/** Words for the surface search: no filler words, endings folded ("recording" = "record", "centre" = "center"). */
const stems = (t: string) =>
  words(t.replace(/centre/gi, 'center').replace(/\bPiP\b/g, 'picture in picture'))
    .filter((w) => !STOP.has(w))
    .map((w) =>
      w.length > 5 ? w.replace(/(ings?|ed|es|s)$/, '') : w.length > 3 ? w.replace(/s$/, '') : w,
    );
/** What the pack's maps know about a surface outside the app (howTo): the phone's own screens, panels and flows recorded
 *  while mapping — Home Screen edit mode, widget gallery, Control Center, Quick Settings tiles, the shade, other apps'
 *  pages — with how each was reached and what it shows. Settings pages are left to navigate / the recipes. */
export function findSurface(
  query: string,
  pack: string,
  top = 3,
): Array<{ map: string; name: string; how: string; shows: string[]; score: number }> {
  const dir = path.join(PACKS, pack, 'ui-map');
  if (!existsSync(dir)) return [];
  const q = [...new Set(stems(query))];
  if (!q.length) return [];
  // Rare words weigh more (log inverse frequency over every record): "widget" beats "home" and "screen".
  const recs: Array<{ app: string; name: string; sc: AnyScreen; how: string; bag: Set<string> }> =
    [];
  for (const f of readdirSync(dir).filter(
    (x) => x.endsWith('.json') && x !== 'settings-intents.json',
  )) {
    const app = f.replace(/\.json$/, '');
    if (app === 'com.apple.Preferences' || app === 'com.android.settings') continue;
    let screens: Record<string, AnyScreen>;
    try {
      screens = (
        JSON.parse(readFileSync(path.join(dir, f), 'utf8')) as {
          screens: Record<string, AnyScreen>;
        }
      ).screens;
    } catch {
      continue;
    }
    for (const [name, sc] of Object.entries(screens)) {
      if (sc.error || sc.same || (!sc.done && !sc.title)) continue;
      const how = (sc.path ?? [])
        .map((p) => p.label ?? '')
        .filter(Boolean)
        .join(' › ');
      recs.push({ app, name, sc, how, bag: new Set(stems(`${name} ${how}`)) });
    }
  }
  const has = (bag: Set<string>, w: string) =>
    bag.has(w) ||
    [...bag].some((x) => x.length > 3 && w.length > 3 && (x.startsWith(w) || w.startsWith(x)));
  const idf = new Map(
    q.map((w) => [w, Math.log((recs.length + 1) / (1 + recs.filter((r) => has(r.bag, w)).length))]),
  );
  const weigh = (hay: string) => {
    const b = new Set(stems(hay));
    return q.reduce((n, w) => n + (has(b, w) ? idf.get(w)! : 0), 0);
  };
  const total = q.reduce((n, w) => n + idf.get(w)!, 0);
  const out: Array<{ map: string; name: string; how: string; shows: string[]; score: number }> = [];
  for (const r of recs) {
    // the record's name says what it is (×3); how it was reached (×1); its best row (×1)
    const nameW = weigh(r.name.replace(/^(Flow|Extra|App|Sheet|Intent): /, ''));
    if (nameW === 0) continue;
    const rows = (r.sc.targets ?? []).slice(0, 60).map((t) => t.label);
    // how much of the request the record covers at all (name, path or a row), rare words first: squared, so a record
    // missing the request's rarest word ("widget") falls behind one that has every word
    const covered = weigh(`${r.name} ${r.how} ${rows.join(' ')}`) / total;
    const score =
      (nameW * 3 + weigh(r.how) + Math.max(0, ...rows.map((t) => weigh(t)))) * covered * covered;
    if (covered < 0.6) continue;
    out.push({
      map: r.app,
      name: r.name,
      how: r.how || r.name,
      shows: [...new Set([...(r.sc.targets ?? []).map((t) => t.label), ...(r.sc.texts ?? [])])]
        .filter((t) => t && t.length < 80)
        .slice(0, 14),
      score: score + (r.app === 'system' ? 0.5 : 0),
    });
  }
  return out.sort((a, b) => b.score - a.score).slice(0, top);
}
export type { Observation };

/** Parse "id key=value; key=value" (the device op's text). */
export function parseRecipeCall(text: string): { id: string; params: Record<string, string> } {
  const [head, ...rest] = text.split(';');
  const [id, ...first] = head!.trim().split(/\s+/);
  const params: Record<string, string> = {};
  for (const part of [first.join(' '), ...rest]) {
    const m = /^\s*(\w+)\s*=\s*(.+?)\s*$/.exec(part);
    if (m) params[m[1]!] = m[2]!;
  }
  return { id: id ?? '', params };
}

/** The device ops "recipe" and "navigate" (every surface sends its device ops here first; others go to the hardware). */
export async function recipeOr(
  s: Surface,
  act: { op: string; value?: string },
  hw: () => Promise<string | void>,
): Promise<string | void> {
  if (act.op === 'howTo') {
    if (!act.value)
      throw new Error(
        'howTo needs the surface or task in words ("add a widget to the Home Screen")',
      );
    const pack =
      s.platform === 'android' ? await androidPackOf(s.deviceId) : await iosPackOf(s.deviceId);
    const hits = pack ? findSurface(act.value, pack) : [];
    if (!hits.length)
      return `The ${pack ?? s.platform} map has nothing recorded for "${act.value}": work it out from the screen.`;
    // (iOS's Home Screen edit mode ends by itself within a minute of the long press that opened it (15–60 s, probes 2026-10-22 and 10-27) — probe 2026-10-22: one model
    // turn per step is too slow for Edit → Add Widget; the chained tapText does both in one turn)
    const chainTip =
      s.platform === 'ios' && hits.some((h) => /edit mode/i.test(h.how))
        ? '\nHome Screen edit mode ends by itself within a minute of the long press: right after it, tap the menu steps as one chain in a single turn — tapText "Edit > Add Widget" — not one per turn.'
        : '';
    return `Recorded on this phone image (${pack}; a guide, not a replay — the screen decides):\n${hits.map((h, i) => `${i + 1}. ${h.name} — reached: ${h.how}${h.shows.length ? `; shows: ${h.shows.join(' · ')}` : ''}`).join('\n')}${chainTip}`;
  }
  // iOS Location Services (the whole phone's): no command exists (simctl / devicectl have none); it is set the way a
  // person does, in Settings (recipe locationServices.ui, the switch then the "Turn Off" confirmation).
  if (act.op === 'locationServices' && s.platform === 'ios') {
    const to = /^(on|true|1|enable\w*)$/i.test(act.value ?? '')
      ? 'on'
      : /^(off|false|0|disable\w*)$/i.test(act.value ?? '')
        ? 'off'
        : null;
    if (!to) throw new Error('locationServices needs text on or off');
    const recipe = recipes('ios').find((r) => r.id === 'locationServices.ui');
    if (!recipe) return hw();
    const open = async (appId: string) => {
      await run('xcrun', ['simctl', 'launch', '--terminate-running-process', s.deviceId, appId], {
        timeoutMs: 30_000,
      });
    };
    await runRecipe(s, recipe, { to }, undefined, open);
    return `Location Services turned ${to} in Settings › Privacy & Security › Location Services. Settings is in front: launch the app to go back.`;
  }
  // A Settings page whose action this Android version lacks (Color and motion has no action before Android 14) is
  // reached through the Settings map instead, by its name (2026-10-28, conformance on Android 10-16).
  if (
    act.op === 'openSettings' &&
    s.platform === 'android' &&
    act.value &&
    !/^(android|com\.android)\.settings\./.test(act.value)
  ) {
    try {
      return await hw();
    } catch (e) {
      if (!/^no Settings screen for /.test((e as Error).message)) throw e;
    }
    const sdk = (
      await android.adb(s.deviceId, ['shell', 'getprop ro.build.version.sdk'], 20_000)
    ).stdout.trim();
    if (!findScreen(act.value, await androidPackOf(s.deviceId), 'com.android.settings', 1).length)
      throw new Error(
        `"${act.value}" is not a Settings page on this Android version (API ${sdk}): neither its action nor its name is there`,
      );
    act = { op: 'navigate', value: act.value };
  }
  // Android 10 keeps night mode from the shell (UiModeManager mNightModeLocked: `cmd uimode night yes` changes nothing —
  // probe on qa_29_phone, run a1101 2026-11-01: the app kept "Appearance: light" on every Android 10 run). When the silent
  // switch did not take, Settings' own Dark theme switch (recipe darkTheme.ui), then the app back in front, state kept.
  if (
    act.op === 'appearance' &&
    s.platform === 'android' &&
    (act.value === 'dark' || act.value === 'light')
  ) {
    const out = await hw(),
      dark = act.value === 'dark';
    const sh = async (c: string) => ({
      stdout: (await android.adb(s.deviceId, ['shell', c], 20_000)).stdout,
    });
    if (/yes/i.test((await sh('cmd uimode night')).stdout) === dark) return out;
    const recipe = recipes('android').find((r) => r.id === 'darkTheme.ui');
    if (!recipe) return out;
    await runRecipe(s, recipe, { to: dark ? 'on' : 'off' }, sh);
    await s.act({ kind: 'device', op: 'activate' });
    return `Dark theme turned ${dark ? 'on' : 'off'} in Settings (this Android version keeps night mode from the shell); the app is back in front with its state kept.`;
  }
  if (act.op !== 'recipe' && act.op !== 'navigate') return hw();
  let a = { op: act.op, value: act.value };
  const shell: Shell | undefined =
    s.platform === 'android'
      ? async (c) => ({ stdout: (await android.adb(s.deviceId, ['shell', c], 20_000)).stdout })
      : undefined;
  // iOS: the phone's apps are opened with simctl (the surface's own launch is for the app under test).
  const open =
    s.platform === 'ios'
      ? async (appId: string) => {
          await run(
            'xcrun',
            ['simctl', 'launch', '--terminate-running-process', s.deviceId, appId],
            { timeoutMs: 30_000 },
          );
        }
      : undefined;
  const settingsApp = s.platform === 'ios' ? 'com.apple.Preferences' : 'com.android.settings';
  // A recipe named where a screen was expected (or the reverse) is taken for what it is.
  const named = parseRecipeCall(a.value ?? ''),
    asRecipe = recipes(s.platform).find((r) => r.id === named.id);
  if (a.op === 'navigate' && asRecipe) a = { op: 'recipe', value: a.value };
  if (a.op === 'navigate') {
    if (!a.value) throw new Error('navigate needs the Settings screen or setting, by name');
    const pack =
      s.platform === 'android' ? await androidPackOf(s.deviceId) : await iosPackOf(s.deviceId);
    if (!pack) throw new Error('no map for this phone yet');
    const hits = findScreen(a.value, pack, settingsApp);
    if (!hits.length) throw new Error(`no Settings screen matches "${a.value}" in the ${pack} map`);
    if (open) {
      await open(settingsApp);
      if (s.platform === 'ios') {
        await new Promise((r) => setTimeout(r, 1200));
        await iosSettingsHome(s);
      }
    } else await openFresh(s, settingsApp, shell, { keepProcess: true });
    for (const st of hits[0]!.path) await tapRow(s, st);
    const others = hits
      .slice(1, 4)
      .map((h) => h.key.replace(/^\/ › /, 'Settings › '))
      .join('; ');
    return `Opened ${hits[0]!.key.replace(/^\/ › /, 'Settings › ')}${hits[0]!.via ? ` (it has "${hits[0]!.via}")` : ''}. Settings is in front: launch the app to go back.${others ? ` Other matches: ${others}` : ''}`;
  }
  const call = parseRecipeCall(a.value ?? ''),
    recipe = recipes(s.platform).find((r) => r.id === call.id);
  if (!recipe)
    throw new Error(
      `no recipe "${call.id}" for ${s.platform}; closest: ${
        findRecipes(call.id, s.platform, 3)
          .map((h) => h.recipe.id)
          .join(', ') || '(none)'
      }`,
    );
  // An app named as the tester knows it ("QA Lab", the app's own title) is the name Settings lists ("QALab", its
  // CFBundleDisplayName) when they differ only in spaces, case or punctuation (bench verify-1028d os-settings: the recipe
  // failed on "QA Lab", the tester then turned off Wallet's notifications instead).
  if (call.params.app && s.platform === 'ios' && s.appId) {
    const norm = (x: string) => x.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
    const shown = (
      await (
        await import('./ios-sim.js')
      )
        .bundleNames(s.deviceId, s.appId)
        .catch(() => [] as string[])
    ).find((n) => norm(n) === norm(call.params.app!));
    if (shown && shown !== call.params.app) call.params.app = shown;
  }
  const r = await runRecipe(s, recipe, call.params, shell, open);
  return `Recipe ${recipe.id} done in ${(r.ms / 1000).toFixed(1)} s (${r.steps.length} steps). The phone's own screen is in front: launch the app to go back.`;
}
