// The mobile QA request. `scenario` is the natural-language request the brain plans from; a request with `script`
// steps and explicit `requirements` checks runs scripted instead (run/scripted.ts, no model).
import { z } from 'zod';

export const Find = z.object({
  any: z.string().optional(),
  id: z.string().optional(),
  name: z.string().optional(),
  role: z.string().optional(),
});
export type Find = z.infer<typeof Find>;

export const ScriptStep = z.discriminatedUnion('do', [
  z.object({ do: z.literal('launch'), reset: z.boolean().optional() }),
  z.object({ do: z.literal('terminate') }),
  z.object({ do: z.literal('tap'), find: Find, long: z.boolean().optional() }),
  z.object({ do: z.literal('type'), find: Find, text: z.string(), submit: z.boolean().optional() }),
  z.object({
    do: z.literal('swipe'),
    direction: z.enum(['up', 'down', 'left', 'right']),
    find: Find.optional(),
  }),
  z.object({ do: z.literal('back') }),
  z.object({ do: z.literal('wait'), ms: z.number().int().positive().max(30_000) }),
  /** Evaluate the named requirements now (fresh observation). */
  z.object({ do: z.literal('check'), requirements: z.array(z.string()).min(1) }),
]);
export type ScriptStep = z.infer<typeof ScriptStep>;

export const Requirement = z.object({
  id: z.string(),
  /** Plain-language expected behaviour (what the customer asked for). Never rewritten by observed behaviour. */
  requirement: z.string(),
  check: z.object({
    find: Find,
    textIncludes: z.string().optional(),
    textEquals: z.string().optional(),
    /** Expect the target to be absent. */
    absent: z.boolean().optional(),
  }),
});
export type Requirement = z.infer<typeof Requirement>;

export const MobileRequest = z.object({
  platform: z.enum(['ios', 'android']),
  appId: z.string(),
  /** Local build: a Simulator .app directory or an .apk. Installed before the run when present. */
  build: z.string().optional(),
  /** pool: Android warm pool (dedicated emulator, snapshot restores) — also on for every run when QA_DEVICE_POOL=1. */
  /** ios: the iOS version (major) the run must use: the slot's phone of that version (2026-10-28).
  /** android: the Android version (API level) the run must use; a runner slot starts its phone of that version, and the
   *  run stops before the app opens when the phone is another version (2026-10-28). */
  device: z
    .object({
      id: z.string().optional(),
      name: z.string().optional(),
      viewport: z
        .string()
        .regex(/^\d+x\d+@[\d.]+$/)
        .optional(),
      pool: z.boolean().optional(),
      android: z.number().int().min(21).max(99).optional(),
      form: z.enum(['phone', 'tablet']).optional(),
      ios: z.number().int().min(13).max(99).optional(),
      orientation: z.enum(['portrait', 'landscape']).optional(),
    })
    .default({}),
  adapter: z.enum(['axe', 'maestro', 'adb']).optional(),
  scenario: z.string(),
  launch: z
    .object({
      reset: z.boolean().default(true),
      args: z.array(z.string()).optional(),
      env: z.record(z.string()).optional(),
      extras: z.record(z.union([z.string(), z.number(), z.boolean()])).optional(),
      activity: z.string().optional(),
      permissions: z.record(z.enum(['allow', 'deny', 'unset'])).optional(),
      /** Android: shared-storage folders the app keeps outside its own data (e.g. /sdcard/AnkiDroid) that survive uninstall;
       *  removed on an app-only reset so every run starts from nothing. */
      wipePaths: z
        .array(z.string().regex(/^\/(sdcard|storage\/emulated\/0)\/[\w.-]+(\/[\w.-]+)*$/))
        .max(10)
        .optional(),
    })
    .default({ reset: true }),
  /** The request asks for the app to crash (crash reporting, a QA gate's crash test): a crash is then evidence for the
   *  verifier, not a failure of the run on its own. A hang still fails. */
  expectCrash: z.boolean().optional(),
  /** Scripted mode when present; otherwise the brain plans and drives from `scenario`. */
  script: z.array(ScriptStep).min(1).optional(),
  /** Explicit checks for scripted mode; the brain derives obligations from `scenario` (the planner), so this is optional there. */
  requirements: z.array(Requirement).min(1).optional(),
  limits: z
    .object({
      maxActions: z.number().int().positive().default(120),
      maxMs: z
        .number()
        .int()
        .positive()
        .default(15 * 60_000),
      maxModelCalls: z.number().int().positive().default(40),
      maxCostUsd: z.number().positive().default(0.25),
    })
    .default({}),
  /** Vision: send the current screenshot to the controller `always`, `never`, or `auto` (when the tree is thin or a step did not take effect). */
  vision: z.enum(['auto', 'always', 'never']).default('auto'),
  /** Android + Maestro: read debuggable WebViews through Chrome DevTools. Off by default: in measurements it added DOM noise
   *  (Joplin 49 → 79 calls) while screenshot captures already cover non-debuggable web content. */
  webViewHierarchy: z.boolean().optional(),
  video: z.boolean().default(true),
  /** Sign-in accounts the test may use: names and usernames only. Passwords reach the engine at run time (QA_CREDENTIALS_FILE
   *  written by the runner from the job's credentials endpoint) and are registered for redaction. */
  credentials: z
    .array(
      z.object({
        name: z.string().min(1).max(80),
        username: z.string().max(200),
        site: z.string().nullable().optional(),
      }),
    )
    .max(10)
    .optional(),
  /** V12 services the run may call (email, sms, call, http). The platform's catalog (QA_SERVICES_URL, set by the runner from the
   *  job claim) wins; this list is the offline/local fallback and names what the test expects. Same shape as the web engine's. */
  services: z
    .array(
      z
        .object({
          service: z.string().regex(/^[a-z][a-z0-9_-]{0,39}$/),
          actions: z
            .array(
              z
                .object({
                  name: z.string().regex(/^[a-z][a-z0-9_-]{0,39}$/),
                  description: z.string().min(1).max(600),
                })
                .strict(),
            )
            .min(1)
            .max(20),
          identity: z.record(z.string().max(80), z.string().max(300)).optional(),
        })
        .strict(),
    )
    .max(20)
    .optional(),
  /** Test files for upload steps (local paths; the runner downloads the test's files): placed on the device before the run. */
  files: z.array(z.string()).max(10).optional(),
  /** A checklist the customer approved (composer): used as the plan, validated like a planner's (quotes must be in the scenario). */
  contract: z
    .object({
      source: z.literal('approved'),
      obligations: z.array(z.record(z.unknown())).min(1).max(40),
    })
    .optional(),
});
export type MobileRequest = z.infer<typeof MobileRequest>;

export const DEFAULT_ADAPTER = { ios: 'axe', android: 'maestro' } as const;
export const DEFAULT_VIEWPORT = { ios: '402x874@3', android: '1080x2400@2.625' } as const;

export function parseViewport(v: string): { w: number; h: number; scale: number } {
  const m = /^(\d+)x(\d+)@([\d.]+)$/.exec(v)!;
  return { w: +m[1]!, h: +m[2]!, scale: +m[3]! };
}
