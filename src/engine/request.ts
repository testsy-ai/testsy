/** The request a run is given: its schema and defaults. */
import type { Ask } from '../model/ask.js';
import { z } from 'zod';
import { browserOptionsSchema } from '../data/browser-options.js';
import { deviceSchema } from '../data/device.js';
import { requestContractSchema } from '../protocol/planning.js';
import { serviceCatalogSchema } from '../services/client.js';

/** a user-declared actor; the planner may also derive actors from the request text. Recorded, not yet used. */
export const actorSchema = z
  .object({
    name: z.string().regex(/^[a-z][a-z0-9_-]{0,39}$/, 'actor name'),
    role: z.string().min(1).max(300),
    startUrl: z.string().url().optional(),
    isolation: z.enum(['tab', 'context']).default('tab'),
  })
  .strict();

export const v12Request = z
  .object({
    url: z
      .string()
      .url()
      .refine((v) => /^https?:/.test(v), 'HTTP(S) URL required'),
    scenario: z.string().min(1).max(20000),
    maxCostUsd: z.number().positive().max(5).default(1),
    maxModelCalls: z.number().int().min(1).max(300).default(200),
    maxActions: z.number().int().min(1).max(200).default(120),
    timeoutMs: z.number().int().min(1000).max(3600000).default(1200000),
    browser: browserOptionsSchema,
    recordVideo: z.boolean().default(true),
    screenshotPolicy: z.enum(['on-demand', 'always']).default('on-demand'),
    observationChars: z.number().int().min(2000).max(60000).default(18000),
    uploads: z.array(z.string()).default([]),
    vision: z.enum(['auto', 'always', 'never']).default('auto'),
    controllerMemory: z.literal('journal').optional(),
    device: deviceSchema,
    uiInspection: z.enum(['on', 'off']).default('on'),
    trackers: z.enum(['block', 'allow']).default('block'),
    contract: requestContractSchema.optional(),
    credentials: z
      .array(
        z
          .object({
            name: z.string().min(1).max(80),
            username: z.string().max(200),
            site: z.string().max(500).nullable().optional(),
          })
          .strict(),
      )
      .max(10)
      .default([]),
    // the run's service catalog (the platform's catalog wins when QA_SERVICES_URL is set) and declared actors.
    services: serviceCatalogSchema.default([]),
    actors: z.array(actorSchema).max(6).default([]),
    // page errors of the site's own code — 'report' (default: fail only when one broke a step the test needed) or 'fail' (any).
    jsErrors: z.enum(['report', 'fail']).default('report'),
    // `act` (an agent.act step of a test): the run ends when the controller says the goal is reached or cannot be,
    // with no verifier pass; the step's test checks the outcome. `test` (default): every check is verified with proof.
    mode: z.enum(['test', 'act']).default('test'),
  })
  .strict();

/** A run's request, as parsed (defaults filled in). */
export type V12Request = z.infer<typeof v12Request>;

/** One controller exchange kept for conversation memory. */
export type ControllerTurn = { observation: string; user: any; assistant: any };

/** How a run is started: where it writes, and what stands in for the model or the network in tests. */
export interface RunV12Options {
  out: string;
  ask?: Ask;
  usage?: () => any;
  headless?: boolean;
  warm?: unknown;
  policy?: 'strict' | 'adaptive' | 'guided';
  signal?: AbortSignal;
  fetch?: typeof fetch;
  /**
   * Run in a browser the caller already has open (an agent.act step of a test): on this page, from where it is, with
   * no navigation to the request's url. The page and its context stay open and keep no listener of the run's.
   */
  attach?: { context: import('playwright').BrowserContext; page: import('playwright').Page };
  /** Sign-in accounts given in memory: the controller sees name and username, types the password with fill_credential. */
  secrets?: { name: string; username: string; password: string }[];
}
