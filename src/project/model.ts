/**
 * The model for agent steps in test files: the same choice the engine makes (src/model/select.ts), from `--model`,
 * TESTSY_MODEL or the config's `model`; the default OpenAI client otherwise, with the test's dollar and call caps. Every call is written under the test's results directory (model/).
 */
import { randomUUID } from 'node:crypto';
import type { Ask } from '../model/ask.js';
import { runModel } from '../model/run-model.js';
import { chooseModel, modelFor } from '../model/select.js';

export interface ModelHandle {
  ask: Ask;
  usage: () => { calls: number; costUsd: number | null; tokens?: number };
}

export function projectModel(
  out: string,
  caps: { maxCostUsd: number; maxModelCalls: number },
  signal: AbortSignal,
  config: { model?: string; modelBaseURL?: string } = {},
): ModelHandle {
  const other = modelFor(
    chooseModel({ config: config.model, baseURL: config.modelBaseURL }),
    process.env,
    { signal, capUsd: caps.maxCostUsd },
  );
  if (other)
    return {
      ask: other.ask,
      usage: () => {
        const u = other.usage() as any;
        return {
          calls: u.calls ?? 0,
          costUsd: u.knownCostUsd ?? null,
          tokens:
            (u.inputTokens ?? 0) +
            (u.cacheReadTokens ?? 0) +
            (u.cacheWriteTokens ?? 0) +
            (u.outputTokens ?? 0),
        };
      },
    };
  const m = runModel(out, 'testsy-' + randomUUID(), caps.maxCostUsd, caps.maxModelCalls, signal);
  return {
    ask: m.ask,
    usage: () => {
      const u = m.usage() as any;
      return { calls: u.calls ?? 0, costUsd: u.knownCostUsd ?? 0 };
    },
  };
}

/** A model stand-in for tests and for counting: wraps an Ask and counts its calls. */
export function scriptedModel(ask: Ask): ModelHandle {
  let calls = 0;
  return {
    ask: async (...a) => {
      calls++;
      return ask(...a);
    },
    usage: () => ({ calls, costUsd: 0 }),
  };
}
