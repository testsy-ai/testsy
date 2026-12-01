/**
 * Which test a check belongs to. Tests can run side by side (workers), so the runner runs each test's function inside
 * its own context here; a passing `expect` or `agent.assert` tells that test's cache that what came before is confirmed.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

const current = new AsyncLocalStorage<{ checkPassed: () => void }>();
export const runWithChecks = <T>(onPass: () => void, fn: () => Promise<T>): Promise<T> =>
  current.run({ checkPassed: onPass }, fn);
export const checkPassed = () => current.getStore()?.checkPassed();
