/**
 * The testsy package. Test files use `test`, `expect` and `defineConfig` (src/project/): exact Playwright steps plus
 * `agent` steps that need judgment, run by `testsy run`. `run` is the engine itself: one test from plain words, planned,
 * acted and verified check by check (what `testsy explore` uses).
 *
 *   import { test } from '@testsy-ai/testsy';
 *   test('add a todo', async ({ page, agent, expect }) => {
 *     await page.goto('/');
 *     await agent.act('add a todo called Buy milk');
 *     await expect(page.getByTestId('todo-title')).toHaveText('Buy milk');
 *   });
 *
 * The browser is behind WebSurface and the model behind Ask; both can be replaced (docs/architecture.md).
 */
export * from './project/index.js';
export { runV12 as run } from './run.js';
export {
  v12Request as requestSchema,
  type V12Request as Request,
  type RunV12Options as RunOptions,
} from './engine/request.js';
export type { WebSurface } from './engine/surface.js';
export type { Ask } from './model/ask.js';
export { toolsAsk, type ToolsAskOptions } from './model/tools-ask.js';
export { decisionCodec } from './model/decision-tools.js';
export { modelFromEnv } from './model/select.js';
