/** The browser options a request may set, and the profile a run reports. Plain data: no browser here. */
import { z } from 'zod';

// Only expose options implemented by the installed browser-use adapter.
export const browserOptionsSchema = z
  .object({
    headless: z.literal(true).default(true),
    userAgent: z
      .string()
      .trim()
      .min(1)
      .max(1024)
      .regex(/^[\x20-\x7e]+$/, 'User-agent must contain printable ASCII only')
      .optional(),
    deviceScaleFactor: z.number().min(1).max(3).default(1),
  })
  .strict()
  .default({});
export type BrowserOptions = z.infer<typeof browserOptionsSchema>;
export interface BrowserRuntime {
  version: string;
  userAgent: string;
}
export type EffectiveBrowserProfile = BrowserOptions & {
  userAgent: string;
  browserVersion: string;
};

export function effectiveBrowserProfile(
  options: BrowserOptions,
  runtime: BrowserRuntime,
): EffectiveBrowserProfile {
  const userAgent = options.userAgent ?? runtime.userAgent.replace(/HeadlessChrome\//g, 'Chrome/');
  if (!options.userAgent && !/Chrome\//.test(userAgent))
    throw Error('Installed browser did not provide a Chrome user-agent');
  return { ...options, userAgent, browserVersion: runtime.version };
}
