/**
 * Which model a run uses. A model is named `provider/model`. The first of these that is set wins: the `--model` flag,
 * TESTSY_MODEL, the config's `model`, the older QA_MODEL_PROTOCOL=tools variables; otherwise OpenAI's gpt-6-luna
 * through the built-in client.
 *
 *   openai/gpt-6-luna          the built-in client (OPENAI_API_KEY), the model the engine's prompts are tuned on
 *   openai/<other model>       OpenAI chat completions through the tool-calling client (src/model/tools-ask.ts)
 *   anthropic/<model>          Anthropic's Messages API (ANTHROPIC_API_KEY), with prompt caching (src/model/anthropic-ask.ts)
 *   openrouter/<vendor/model>  OpenRouter (OPENROUTER_API_KEY) through the tool-calling client
 *   ollama/<model>             a local Ollama server (OLLAMA_HOST, default http://localhost:11434)
 *   compatible/<model>         any OpenAI-compatible API at the config's `modelBaseURL` or QA_MODEL_BASE_URL, with
 *                              QA_MODEL_API_KEY
 *
 * QA_MODEL_TOOLS (`split`, the default: one tool per browser action; `grouped`: one `act` tool) shapes the tool list.
 * The run's call cap always applies; its dollar cap applies where prices are known (the built-in client, and Anthropic
 * models in src/model/anthropic-ask.ts).
 */
import type { Ask } from './ask.js';
import { toolsAsk } from './tools-ask.js';
import { anthropicAsk, ANTHROPIC_PRICES } from './anthropic-ask.js';
import { v12DecisionSchema } from '../protocol/decision.js';

export const DEFAULT_MODEL = 'openai/gpt-6-luna';
export const PROVIDERS = ['openai', 'anthropic', 'openrouter', 'ollama', 'compatible'] as const;
export type Provider = (typeof PROVIDERS)[number];

export interface ModelChoice {
  /** As given, `provider/model`. */
  name: string;
  provider: Provider;
  model: string;
  /** built-in: the tuned OpenAI client; anthropic: the native Messages client; tools: the tool-calling client. */
  client: 'built-in' | 'anthropic' | 'tools';
  baseUrl?: string;
  /** The variable that holds the key, when the provider needs one. */
  keyVar?: string;
  /** Where the name came from: flag, TESTSY_MODEL, config, QA_MODEL, default. */
  source: string;
  /** Whether the run's dollar cap applies (prices known). */
  priced: boolean;
  /** How repeated prompt starts are cached: by the provider on its own, by request (marked), or not known. */
  caching: 'automatic' | 'marked' | 'provider-dependent';
}

export interface ModelSpec {
  /** The --model flag. */
  flag?: string;
  /** The config's `model`. */
  config?: string;
  /** The config's `modelBaseURL`, for compatible/ (and to point ollama/ elsewhere). */
  baseURL?: string;
}

const env_ = (env: NodeJS.ProcessEnv, k: string) => env[k]?.trim() || undefined;

/** Resolves the model a run uses. Throws "Model setting: ..." for a name that cannot be used. */
export function chooseModel(
  spec: ModelSpec = {},
  env: NodeJS.ProcessEnv = process.env,
): ModelChoice {
  let name = spec.flag?.trim() || undefined,
    source = 'flag';
  if (!name && (name = env_(env, 'TESTSY_MODEL'))) source = 'TESTSY_MODEL';
  if (!name && (name = spec.config?.trim() || undefined)) source = 'config';
  if (!name) {
    const protocol = env_(env, 'QA_MODEL_PROTOCOL') ?? 'strict-schema';
    if (protocol === 'tools') {
      const baseUrl = env_(env, 'QA_MODEL_BASE_URL'),
        model = env_(env, 'QA_MODEL');
      if (!baseUrl || !model)
        throw Error('QA_MODEL_PROTOCOL=tools needs QA_MODEL_BASE_URL and QA_MODEL');
      return {
        name: 'compatible/' + model,
        provider: 'compatible',
        model,
        client: 'tools',
        baseUrl,
        keyVar: 'QA_MODEL_API_KEY',
        source: 'QA_MODEL',
        priced: false,
        caching: 'provider-dependent',
      };
    }
    if (protocol !== 'strict-schema')
      throw Error(`QA_MODEL_PROTOCOL must be strict-schema or tools, not "${protocol}"`);
    name = DEFAULT_MODEL;
    source = 'default';
  }
  const slash = name.indexOf('/');
  const provider = name.slice(0, Math.max(slash, 0)) as Provider,
    model = name.slice(slash + 1);
  if (slash <= 0 || !model)
    throw Error(
      `Model setting: "${name}" must be provider/model, for example anthropic/claude-haiku-5-5 (providers: ${PROVIDERS.join(', ')})`,
    );
  if (!PROVIDERS.includes(provider))
    throw Error(
      `Model setting: unknown provider "${provider}" in "${name}" (providers: ${PROVIDERS.join(', ')})`,
    );
  const base = { name, provider, model, source };
  switch (provider) {
    case 'openai':
      return model === 'gpt-6-luna'
        ? {
            ...base,
            client: 'built-in',
            keyVar: 'OPENAI_API_KEY',
            priced: true,
            caching: 'automatic',
          }
        : {
            ...base,
            client: 'tools',
            baseUrl: env_(env, 'OPENAI_BASE_URL') ?? 'https://api.openai.com/v1',
            keyVar: 'OPENAI_API_KEY',
            priced: false,
            caching: 'automatic',
          };
    case 'anthropic':
      return {
        ...base,
        client: 'anthropic',
        baseUrl: env_(env, 'ANTHROPIC_BASE_URL') ?? 'https://api.anthropic.com',
        keyVar: 'ANTHROPIC_API_KEY',
        priced: !!ANTHROPIC_PRICES[model],
        caching: 'marked',
      };
    case 'openrouter':
      return {
        ...base,
        client: 'tools',
        baseUrl: 'https://openrouter.ai/api/v1',
        keyVar: 'OPENROUTER_API_KEY',
        priced: false,
        caching: 'provider-dependent',
      };
    case 'ollama':
      return {
        ...base,
        client: 'tools',
        baseUrl:
          spec.baseURL ??
          (env_(env, 'OLLAMA_HOST') ?? 'http://localhost:11434').replace(/\/+$/, '') + '/v1',
        priced: false,
        caching: 'provider-dependent',
      };
    case 'compatible': {
      const baseUrl = spec.baseURL ?? env_(env, 'QA_MODEL_BASE_URL');
      if (!baseUrl)
        throw Error(
          `Model setting: ${name} needs modelBaseURL in the config, or QA_MODEL_BASE_URL`,
        );
      return {
        ...base,
        client: 'tools',
        baseUrl,
        keyVar: 'QA_MODEL_API_KEY',
        priced: false,
        caching: 'provider-dependent',
      };
    }
  }
}

/**
 * The client for a model choice, or undefined for the built-in client (the engine's default). Throws
 * "<KEY> missing" when the provider needs a key that is not set.
 */
export function modelFor(
  choice: ModelChoice,
  env: NodeJS.ProcessEnv = process.env,
  options: { fetch?: typeof fetch; signal?: AbortSignal; capUsd?: number } = {},
): { ask: Ask; usage: () => Record<string, unknown> } | undefined {
  if (choice.client === 'built-in') return undefined;
  const shape = env_(env, 'QA_MODEL_TOOLS') ?? 'split';
  if (shape !== 'split' && shape !== 'grouped')
    throw Error(`QA_MODEL_TOOLS must be split or grouped, not "${shape}"`);
  const apiKey = choice.keyVar ? env_(env, choice.keyVar) : undefined;
  // A compatible server (a local one especially) may need no key; the hosted providers do.
  if (!apiKey && choice.keyVar && choice.provider !== 'compatible')
    throw Error(`${choice.keyVar} missing: the model ${choice.name} needs it`);
  const { capUsd, ...transport } = options;
  if (choice.client === 'anthropic') {
    const client = anthropicAsk({
      baseUrl: choice.baseUrl,
      apiKey: apiKey!,
      model: choice.model,
      decisionSchema: v12DecisionSchema,
      split: shape === 'split',
      capUsd,
      ...transport,
    });
    return {
      ask: client.ask,
      usage: () => ({
        provider: 'anthropic',
        model: choice.model,
        tools: shape,
        ...client.usage(),
      }),
    };
  }
  const client = toolsAsk({
    baseUrl: choice.baseUrl!,
    model: choice.model,
    apiKey,
    decisionSchema: v12DecisionSchema,
    split: shape === 'split',
    ...transport,
  });
  return {
    ask: client.ask,
    usage: () => ({
      protocol: 'tools',
      provider: choice.provider,
      model: choice.model,
      tools: shape,
      ...client.usage(),
      knownCostUsd: null,
    }),
  };
}

/** The model the environment names (TESTSY_MODEL or the QA_MODEL_* variables): see `chooseModel`. */
export function modelFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  options: { fetch?: typeof fetch; signal?: AbortSignal; capUsd?: number } = {},
) {
  return modelFor(chooseModel({}, env), env, options);
}
