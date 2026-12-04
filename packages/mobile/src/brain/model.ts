// Runtime bridge to the web engine's model client (ledger, receipts, structured output), loaded through kit.ts at run time so
// this package's typecheck never traverses the web engine's modules; the contract we rely on is typed in kit.ts.
import path from 'node:path';
import os from 'node:os';
import { closeSync, existsSync, mkdirSync, openSync, readSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { run } from '../util/exec.js';
import {
  STANDALONE,
  loadModelModule,
  repoRoot,
  type KitAsk,
  type KitModelHandle,
  type KitModelModule,
} from '../kit.js';

export type Ask = KitAsk;
export type ModelHandle = KitModelHandle;
type ModelModule = KitModelModule;

/** The published engine bundle (mobile/bundle/entry.ts) registers the web-engine modules it was built with here; otherwise
 * they come through kit.ts at run time. */
export const bundled = (): { model: unknown; report: unknown } | undefined =>
  (globalThis as { __qaMobile?: { model: unknown; report: unknown } }).__qaMobile;

export async function loadModel(): Promise<ModelModule> {
  const b = bundled();
  if (b) return b.model as ModelModule;
  return loadModelModule();
}

/** The shared ledger and the OpenAI key resolve relative to the repo root (`.qa/spend.json`, `.env*`). A bundled engine
 * runs in the runner's home instead (the runner sets the cwd; the model key is the job's gateway token), and the
 * open-source package runs from any folder (kit.ts STANDALONE: a ledger per run, the key from the environment). */
export function assertRepoRootCwd(): void {
  if (bundled() || STANDALONE) return;
  const root = repoRoot();
  if (path.resolve(process.cwd()) !== root)
    throw new Error(
      `brain runs must start with cwd = repo root (${root}) so the shared ledger and env files resolve; cwd is ${process.cwd()}`,
    );
}

/** Screenshots sent to the model are capped at MODEL_IMAGE_HEIGHT_DEFAULT pixels on their longest side (tall for a phone, wide for a landscape tablet; owner, 2026-10-23: a phone or iPad
 * screen does not need to be crystal clear for the model as long as its text is readable). Image tokens grow with
 * pixels: a 1206 × 2622 iPhone screenshot costs ~3,000–3,600 input tokens as captured and about a quarter of that at
 * 1400 px (644 × 1400), where 11 pt text is still 18 px tall; the verifier sends up to 8 images at once. The grid
 * close-up (a 2× crop, ~1311 px tall) stays under the cap. QA_MODEL_IMAGE_HEIGHT overrides it; 0 sends the images as
 * captured (bench arm "native"). Only the model's copies shrink — the run's evidence, OCR for tapText and the screen
 * diff keep the full-size PNGs. Copies go to a temp folder (never into the run's evidence); any failure sends the original.
 * The cap gives way to MIN_PX_PER_POINT (below): a tablet's screen, portrait or landscape, keeps its small text readable. */
export const MODEL_IMAGE_HEIGHT_DEFAULT = 1400;
/** The cap in effect: QA_MODEL_IMAGE_HEIGHT when it is a number (0 = no cap), else the default. */
export function modelImageHeight(env: NodeJS.ProcessEnv = process.env): number {
  const v = env.QA_MODEL_IMAGE_HEIGHT;
  if (v === undefined || v.trim() === '') return MODEL_IMAGE_HEIGHT_DEFAULT;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : MODEL_IMAGE_HEIGHT_DEFAULT;
}
/** The fewest image pixels per point (iOS) or dp (Android) a screen is sent at, whatever its shape. 11 pt is the
 *  smallest system text (iOS caption 2; Android's smallest is 10–12 sp); its x-height is about 5.5 pt, so 2 px per point
 *  keeps it ~11 px tall — above Tesseract's floor ("below an x-height of 10 pixels, you have very little chance of
 *  accurate results"). The 1,400 px cap alone left a landscape iPad at 1.19 px per point (2360 × 1640 → 1400 × 973:
 *  ~6.5 px x-height) and an iPhone at 1.64 (~9 px). Owner, 2026-11-02: the resize must not lose information on portrait
 *  or landscape screens. */
export const MIN_PX_PER_POINT = 2;
/** A tablet (600 points or more on its short side) is sent at 1.5 px per point: at 2 it went as captured (1640 × 2360,
 *  1600 × 2560: ~4,700 image tokens a screenshot, 2.6 times a phone's). Measured 2026-11-16 on saved tablet screens
 *  (docs/tablet-image-size-2026-11-16.md): the centre of the model's box inside the target 140 times of 147 at 1.5
 *  against 135 at 2 (icons 21 of 21 at both), and of 754 texts the element trees name it read 645 against 652 (the
 *  iPad's 28 of 28 at both) - for 43 % fewer image tokens. Phones stay at 2 (not measured). */
export const MIN_PX_PER_POINT_TABLET = 1.5,
  TABLET_SHORT_SIDE_PT = 600;
/** gpt-6-luna keeps an image as sent ('auto' detail = 'original') up to its patch budget: probe
 *  luna-image-tokens.ts (2026-11-02) counted ~1.2 tokens per 32 px patch for every size up to 3000 × 3000
 *  (8,836 patches), unchanged; 'high' would cap at ~2,500 patches. Images stay under 9,000 patches (OpenAI documents
 *  10,000 for 'original' on GPT-5.4/5.5), so the API never shrinks them again. */
export const MAX_PATCHES = 9000;
/** The scale a w × h image is sent at: the long-side cap (`max`, either orientation), but never below
 *  MIN_PX_PER_POINT (a tablet: MIN_PX_PER_POINT_TABLET) for a screen of `pointScale` pixels per point, never above 1 (no enlarging) and within MAX_PATCHES. */
export function modelImageScale(w: number, h: number, max: number, pointScale?: number): number {
  if (!(max > 0) || !(w > 0) || !(h > 0)) return 1;
  const tablet =
    !!pointScale && pointScale > 0 && Math.min(w, h) / pointScale >= TABLET_SHORT_SIDE_PT;
  const cap = max / Math.max(w, h),
    floor =
      pointScale && pointScale > 0
        ? (tablet ? MIN_PX_PER_POINT_TABLET : MIN_PX_PER_POINT) / pointScale
        : 0;
  const budget = Math.sqrt((MAX_PATCHES * 32 * 32) / (w * h));
  return Math.min(1, budget, Math.max(cap, floor));
}
/** A PNG's size from its header (no decode). */
function pngDims(file: string): { w: number; h: number } | null {
  try {
    const fd = openSync(file, 'r'),
      b = Buffer.alloc(24);
    readSync(fd, b, 0, 24, 0);
    closeSync(fd);
    return b.toString('ascii', 12, 16) === 'IHDR'
      ? { w: b.readUInt32BE(16), h: b.readUInt32BE(20) }
      : null;
  } catch {
    return null;
  }
}
let modelImageDir: string | undefined;
/** The pixel size of a screenshot as the model gets it (the copy modelImages makes, or the file itself when it is sent
 *  as it is): what a tapBox answer is measured in. Null when the file cannot be read. */
export async function modelImageSize(
  file: string,
  pointScale?: number,
): Promise<{ w: number; h: number } | null> {
  const [im] = await modelImages([{ id: 'size', path: file }], undefined, pointScale);
  return im ? pngDims(im.path) : null;
}
/** The model's copies of screenshots (see MODEL_IMAGE_HEIGHT_DEFAULT): each scaled by modelImageScale. `pointScale`:
 *  the device's pixels per point / dp (ReadyDevice viewport.scale); a close-up crop is already larger per point, so the
 *  floor never shrinks it. */
export async function modelImages(
  images: { id: string; path: string }[],
  max = modelImageHeight(),
  pointScale?: number,
): Promise<{ id: string; path: string }[]> {
  images = images.filter((im) => existsSync(im.path)); // a screenshot that failed (logged where it was taken) is left out, not a run error
  if (!(max > 0) || !images.length) return images;
  if (!modelImageDir) {
    modelImageDir = path.join(os.tmpdir(), 'qa-model-images', String(process.pid));
    mkdirSync(modelImageDir, { recursive: true });
  }
  return Promise.all(
    images.map(async (im) => {
      if (!im.path.endsWith('.png')) return im;
      const d = pngDims(im.path);
      if (!d) return im;
      const k = modelImageScale(d.w, d.h, max, pointScale);
      if (k >= 0.999) return im;
      const W = Math.max(1, Math.round(d.w * k)),
        H = Math.max(1, Math.round(d.h * k));
      // Named by the file's full path and its last change: one process runs many tests (a test file's agent steps), each
      // with its own evidence/o1.png, and a name from the folder and file alone sent one test's screen to the next (e2e's
      // mobile benchmark: the Bottom Tabs step was shown the Infinite Scroll List of the test before).
      const st = statSync(im.path),
        key = createHash('sha1')
          .update(`${path.resolve(im.path)}|${st.size}|${st.mtimeMs}`)
          .digest('hex')
          .slice(0, 16);
      const small = path.join(modelImageDir!, `${key}-${W}x${H}.png`);
      if (existsSync(small)) return { ...im, path: small };
      const r = await run(
        'ffmpeg',
        ['-y', '-v', 'error', '-i', im.path, '-vf', `scale=${W}:${H}:flags=lanczos`, small],
        { timeoutMs: 10_000 },
      ).catch(() => null);
      return r && r.code === 0 && existsSync(small) ? { ...im, path: small } : im;
    }),
  );
}
