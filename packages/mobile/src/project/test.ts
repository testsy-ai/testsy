// `test` for device tests: the same registry, options, describe blocks, skip and only as the web package's `test`, with
// the device fixtures. Importing it registers the device runner, so `testsy run` runs these tests on the config's app.
//
//   import { test, expect } from '@testsy-ai/mobile';
//   test('log in', async ({ app, screen, agent }) => {
//     await app.open();
//     await agent.act('log in with the demo account');
//     await expect(screen.getByTestId('success-message')).toHaveText('Logged in successfully');
//   });
import { DEVICE_RUNNER, testFor, type Expect, type TestOptions } from '../kit.js';
import type { MobileAgent } from './agent.js';
import type { MobileApp, MobileDevice } from './device.js';
import type { MobileScreen } from './screen.js';
import { runner } from './runner.js';

/** What a device test's function receives. */
export interface MobileTestContext {
  app: MobileApp;
  device: MobileDevice;
  screen: MobileScreen;
  agent: MobileAgent;
  expect: Expect;
  platform: 'android' | 'ios';
  /** The data the test was given (`options.params`). */
  params: Record<string, string>;
  /** A value unique to this run (`unique('order')` → `order-k3x9a`). */
  unique: (prefix?: string) => string;
  /** A sign-in account from QA_CREDENTIALS_FILE; its password is typed as a secret and redacted everywhere. */
  credential: (name: string) => { username: string; password: string };
  /** A named step: shown in trace.md; a failure inside it names the step. */
  step: <T>(name: string, fn: () => Promise<T>) => Promise<T>;
}
export type MobileTestFn = (ctx: MobileTestContext) => Promise<void> | void;

type MobileTestApi = {
  (title: string, fn: MobileTestFn): void;
  (title: string, options: TestOptions, fn: MobileTestFn): void;
  /** A test in plain words: the engine opens the app fresh, works through it and checks each item. */
  (title: string, plainWords: string, options?: TestOptions): void;
  only: MobileTestApi;
  skip: MobileTestApi;
  describe: (title: string, a: TestOptions | (() => void), b?: () => void) => void;
};

(globalThis as Record<symbol, unknown>)[DEVICE_RUNNER] = runner;

/** Declare a device test. */
export const test = testFor('mobile') as unknown as MobileTestApi;
