// @testsy-ai/mobile as a library: `test` and `expect` for device tests (run by `testsy run` on the config's `app`), and
// the types of the fixtures a test receives.
export { test, type MobileTestContext, type MobileTestFn } from './project/test.js';
export { expect } from './kit.js';
export type { MobileAgent } from './project/agent.js';
export type { MobileApp, MobileDevice } from './project/device.js';
export type { MobileLocator, MobileScreen, TextMatch } from './project/screen.js';
