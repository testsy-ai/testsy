/**
 * A model client for Anthropic's Messages API (`anthropic/<model>`, src/model/select.ts).
 *
 * The controller's decision is one forced tool call, as in the tool-calling client (src/model/decision-tools.ts); every other
 * call answers through a forced `answer` tool whose input schema is the call's response schema, so no structured-output
 * limits apply. The model is sent what the built-in client sends it (`modelMessages`).
 *
 * Prompt caching: the tool list, the system prompt and the conversation so far are marked for caching, so a run pays
 * the full input price for them once and the cache-read price (a tenth of it) on every later call. Without it the
 * tool definitions alone (about 29k tokens) are paid in full on every decision.
 *
 * Prices are known for the models below, so the run's dollar cap applies, as with the built-in client.
 */
import { z } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';
import type { Ask } from './ask.js';
import { decisionCodec, type ToolDecision } from './decision-tools.js';
import { modelMessages } from './run-model.js';
import { v10OutputRequest } from './structured-output.js';

/** USD per million tokens: input, output, cache read, cache write (5 minutes); `over` for prompts above `limit`. */
interface Price {
  input: number;
  output: number;
  read: number;
  write: number;
  limit?: number;
  over?: Omit<Price, 'limit' | 'over'>;
}
/** List prices, December 2026 (platform.claude.com/docs/en/about-claude/pricing). */
export const ANTHROPIC_PRICES: Record<string, Price> = {
  'claude-haiku-5-5': {
    input: 0.1,
    output: 0.5,
    read: 0.01,
    write: 0.125,
    limit: 100_000,
    over: { input: 0.5, output: 2.5, read: 0.05, write: 0.625 },
  },
  'claude-sonnet-5-5': { input: 2, output: 10, read: 0.1, write: 2.5 },
  'claude-opus-5-5': { input: 4, output: 20, read: 0.4, write: 5 },
};

export interface AnthropicUsage {
  calls: number;
  repairs: number;
  /** Input tokens billed at the full price (not read from or written to the cache). */
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  /** null when the model's prices are not known. */
  knownCostUsd: number | null;
}

/** What one call costs, from the usage block of the reply; null for a model without known prices. */
export function anthropicCost(model: string, u: any): number | null {
  const p = ANTHROPIC_PRICES[model];
  if (!p) return null;
  const input = u?.input_tokens ?? 0,
    read = u?.cache_read_input_tokens ?? 0,
    write = u?.cache_creation_input_tokens ?? 0,
    output = u?.output_tokens ?? 0;
  const rate = p.limit && p.over && input + read + write > p.limit ? p.over : p;
  return (input * rate.input + read * rate.read + write * rate.write + output * rate.output) / 1e6;
}

export interface AnthropicAskOptions {
  /** The API root (default https://api.anthropic.com). */
  baseUrl?: string;
  apiKey: string;
  model: string;
  decisionSchema: z.ZodTypeAny;
  /** One tool per browser action (default), or one `act` tool with the action nested. */
  split?: boolean;
  /** The run's dollar cap; a call is refused once the run has spent it (default $1). */
  capUsd?: number;
  maxRepairs?: number;
  maxTokens?: number;
  fetch?: typeof fetch;
  signal?: AbortSignal;
  /** Milliseconds before retrying a 429, 529 or 5xx answer (tests set 0). */
  retryDelayMs?: number;
}

const TOOL_RULE =
  '\nAnswer by calling exactly one tool. The tool is your decision; write nothing else.';
const ANSWER_RULE = '\nAnswer by calling the answer tool. Its input is your answer.';
const CACHE = { type: 'ephemeral' } as const;

/** The built-in messages (OpenAI chat shape) as Anthropic content: image URLs become base64 image blocks. */
export function anthropicContent(content: unknown): any[] {
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  return (content as any[]).map((part) => {
    if (part?.type !== 'image_url') return part;
    const m = /^data:([^;]+);base64,(.*)$/s.exec(String(part.image_url?.url ?? ''));
    if (!m) throw Error('Only inline (data:) images can be sent to Anthropic');
    return { type: 'image', source: { type: 'base64', media_type: m[1], data: m[2] } };
  });
}

/** The branches of a schema: itself, or each `anyOf` / `oneOf` alternative. */
const branches = (schema: any): any[] =>
  schema && typeof schema === 'object' ? (schema.anyOf ?? schema.oneOf ?? [schema]) : [];
const wants = (schema: any, type: string) =>
  branches(schema).some((b) => [b?.type].flat().includes(type));

/**
 * A value the model sent as a JSON string where the schema wants an object or array, parsed back, at any depth and
 * through `anyOf` / `oneOf` alternatives (Haiku 5.5 sometimes sends a nested object as a string).
 */
export function unstring(value: unknown, schema: any): unknown {
  if (!schema || typeof schema !== 'object') return value;
  if (typeof value === 'string' && (wants(schema, 'object') || wants(schema, 'array'))) {
    try {
      const parsed = JSON.parse(value);
      if (parsed && typeof parsed === 'object') value = parsed;
    } catch {
      return value;
    }
  }
  if (Array.isArray(value)) {
    const items = branches(schema).find((b) => b?.items)?.items;
    return items ? value.map((v) => unstring(v, items)) : value;
  }
  if (value && typeof value === 'object') {
    const properties: Record<string, any> = {};
    for (const b of branches(schema))
      for (const [k, v] of Object.entries(b?.properties ?? {})) properties[k] ??= v;
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, unstring(v, properties[k])]),
    );
  }
  return value;
}

export function anthropicAsk(options: AnthropicAskOptions): {
  ask: Ask;
  usage: () => AnthropicUsage;
} {
  const send = options.fetch ?? fetch;
  const base = (options.baseUrl ?? 'https://api.anthropic.com').replace(/\/+$/, '');
  const cap = options.capUsd ?? 1;
  const maxRepairs = options.maxRepairs ?? 1;
  const codec = decisionCodec(options.decisionSchema, { split: options.split ?? true });
  const decisionKey = JSON.stringify(zodToJsonSchema(options.decisionSchema));
  const decisionTools = codec.tools.map((t: any, i: number, all: any[]) => ({
    name: t.name,
    description: t.description,
    input_schema: t.parameters,
    // The last tool carries the cache mark: the whole tool list is cached with it.
    ...(i === all.length - 1 ? { cache_control: CACHE } : {}),
  }));
  const priced = !!ANTHROPIC_PRICES[options.model];
  const usage: AnthropicUsage = {
    calls: 0,
    repairs: 0,
    inputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    knownCostUsd: priced ? 0 : null,
  };
  // A model that refuses a forced tool choice (some do with thinking on) is asked with `auto` from then on.
  let forced = true;

  async function post(body: Record<string, any>): Promise<any> {
    if (usage.knownCostUsd !== null && usage.knownCostUsd >= cap)
      throw Error(
        `Run budget would be exceeded: $${usage.knownCostUsd.toFixed(4)} spent of the $${cap} cap`,
      );
    for (let attempt = 0; ; attempt++) {
      options.signal?.throwIfAborted();
      const response = await send(base + '/v1/messages', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': options.apiKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({
          model: options.model,
          max_tokens: options.maxTokens ?? 8192,
          ...body,
        }),
        signal: options.signal,
      });
      if (response.ok) {
        const reply = await response.json();
        const u = reply.usage ?? {};
        usage.calls++;
        usage.inputTokens += u.input_tokens ?? 0;
        usage.cacheReadTokens += u.cache_read_input_tokens ?? 0;
        usage.cacheWriteTokens += u.cache_creation_input_tokens ?? 0;
        usage.outputTokens += u.output_tokens ?? 0;
        if (usage.knownCostUsd !== null) usage.knownCostUsd += anthropicCost(options.model, u) ?? 0;
        return reply;
      }
      const text = (await response.text()).slice(0, 400);
      if (response.status === 400 && forced && body.tool_choice && /tool_choice/.test(text)) {
        forced = false;
        body = { ...body, tool_choice: { type: 'auto' } };
        continue;
      }
      if ((response.status === 429 || response.status >= 500) && attempt < 3) {
        const wait = options.retryDelayMs ?? 2000 * 2 ** attempt;
        if (wait) await new Promise((r) => setTimeout(r, wait));
        continue;
      }
      throw Error(`Model request failed (HTTP ${response.status}): ${text}`);
    }
  }

  /** Earlier turns plus the current one, with a cache mark on the last earlier turn so the history is cached too. */
  function conversation(prior: any[], content: any[]) {
    const messages = prior.map((m) => ({ role: m.role, content: anthropicContent(m.content) }));
    const last = messages.at(-1)?.content.at(-1);
    if (last) last.cache_control = CACHE;
    messages.push({ role: 'user', content: anthropicContent(content) });
    return messages;
  }

  const toolUse = (reply: any) => reply?.content?.find((b: any) => b.type === 'tool_use');

  function decisionOf(reply: any): ToolDecision {
    const call = toolUse(reply);
    if (!call)
      return { ok: false, error: 'No tool was called. Answer by calling exactly one tool.' };
    const tool = codec.tools.find((t: any) => t.name === call.name);
    return codec.toDecision({
      name: String(call.name),
      arguments: unstring(call.input ?? {}, tool?.parameters) as Record<string, unknown>,
    });
  }

  const ask: Ask = async (prompt, input, purpose, images = []) => {
    const isDecision =
      !!input && typeof input === 'object' && JSON.stringify(input.responseSchema) === decisionKey;
    if (!isDecision) {
      const prepared = v10OutputRequest(input, purpose);
      const { prior, content } = await modelMessages(prepared.input, images);
      const format: any = prepared.format;
      const schema = format?.type === 'json_schema' ? format.schema : { type: 'object' };
      const answer = {
        name: 'answer',
        description: 'Your answer, matching the requested response format.',
        input_schema: schema,
        cache_control: CACHE,
      };
      const reply = await post({
        system: [{ type: 'text', text: prompt + ANSWER_RULE, cache_control: CACHE }],
        messages: conversation(prior, content),
        tools: [answer],
        tool_choice: forced ? { type: 'tool', name: 'answer' } : { type: 'auto' },
      });
      const call = toolUse(reply);
      if (call) return prepared.decode(unstring(call.input, schema));
      // Without a forced tool a model may answer in text instead.
      const text = (reply?.content ?? []).map((b: any) => b.text ?? '').join('');
      const from = text.indexOf('{'),
        to = text.lastIndexOf('}');
      if (from < 0 || to <= from) throw Error(`Model output had no answer: ${text.slice(0, 200)}`);
      return prepared.decode(JSON.parse(text.slice(from, to + 1)));
    }
    // The tools carry the schema, so it is not sent a second time inside the input.
    const { responseSchema: _schema, ...rest } = input;
    const { prior, content } = await modelMessages(rest, images);
    const messages = conversation(prior, content);
    const system = [{ type: 'text', text: prompt + TOOL_RULE, cache_control: CACHE }];
    for (let attempt = 0; ; attempt++) {
      const reply = await post({
        system,
        messages,
        tools: decisionTools,
        tool_choice: forced ? { type: 'any' } : { type: 'auto' },
      });
      const result = decisionOf(reply);
      if (result.ok) return result.decision;
      if (attempt >= maxRepairs)
        throw Error(`Model answer rejected after ${attempt + 1} attempts: ${result.error}`);
      usage.repairs++;
      const call = toolUse(reply);
      const correction = `Rejected: ${result.error} Call one tool again with the correction.`;
      messages.push({ role: 'assistant', content: reply?.content ?? [] });
      messages.push({
        role: 'user',
        content: call
          ? [{ type: 'tool_result', tool_use_id: call.id, content: correction, is_error: true }]
          : [{ type: 'text', text: correction }],
      });
    }
  };
  return { ask, usage: () => ({ ...usage }) };
}
