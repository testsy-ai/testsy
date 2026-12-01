/**
 * Which model client a run uses, chosen by the environment (docs/open-source-plan-2026-11-30.md, step 2a).
 *
 *   QA_MODEL_PROTOCOL   unset or `strict-schema`: the built-in client, exactly as before. `tools`: the tool-calling
 *                       client for any OpenAI-compatible provider (src/model/tools-ask.ts).
 *   QA_MODEL_BASE_URL   the provider's API root, for example https://api.openai.com/v1 or http://localhost:11434/v1
 *   QA_MODEL            the model name as the provider knows it
 *   QA_MODEL_API_KEY    the provider's key (a local server may need none)
 *   QA_MODEL_TOOLS      `split` (default): one tool per browser action. `grouped`: one `act` tool, action nested.
 *
 * With the tool-calling client the run's call limit still applies; its dollar limit does not, because prices differ
 * per provider: the result reports tokens, not cost.
 */
import type { Ask } from './ask.js';
import { toolsAsk } from './tools-ask.js';
import { v12DecisionSchema } from '../protocol/decision.js';

export function modelFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  options: { fetch?: typeof fetch; signal?: AbortSignal } = {},
): { ask: Ask; usage: () => Record<string, unknown> } | undefined {
  const protocol = env.QA_MODEL_PROTOCOL?.trim() || 'strict-schema';
  if (protocol === 'strict-schema') return undefined;
  if (protocol !== 'tools')
    throw Error(`QA_MODEL_PROTOCOL must be strict-schema or tools, not "${protocol}"`);
  const baseUrl = env.QA_MODEL_BASE_URL?.trim();
  const model = env.QA_MODEL?.trim();
  if (!baseUrl || !model)
    throw Error('QA_MODEL_PROTOCOL=tools needs QA_MODEL_BASE_URL and QA_MODEL');
  const shape = env.QA_MODEL_TOOLS?.trim() || 'split';
  if (shape !== 'split' && shape !== 'grouped')
    throw Error(`QA_MODEL_TOOLS must be split or grouped, not "${shape}"`);
  const client = toolsAsk({
    baseUrl,
    model,
    apiKey: env.QA_MODEL_API_KEY?.trim() || undefined,
    decisionSchema: v12DecisionSchema,
    split: shape === 'split',
    ...options,
  });
  return {
    ask: client.ask,
    usage: () => ({ protocol, model, tools: shape, ...client.usage(), knownCostUsd: null }),
  };
}
