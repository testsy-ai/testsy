/**
 * A model client for any provider with an OpenAI-compatible chat API and tool calling
 * (docs/open-source-plan-2026-11-30.md, step 2a): OpenAI, gateways, OpenRouter, a local server.
 *
 * The controller's decision is asked for as one tool call (src/model/decision-tools.ts) and every other call as JSON. The
 * model is sent what the built-in client sends it (`modelMessages`); only the way it answers differs. A call the
 * decision schema rejects goes back to the model as the tool's result, once, so it can correct it.
 *
 * This is a second client beside the built-in one, which is unchanged. It keeps its own token count and does not use
 * the budget ledger.
 */
import { z } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';
import type { Ask } from './ask.js';
import { decisionCodec, type ToolDecision } from './decision-tools.js';
import { modelMessages } from './run-model.js';
import { v10OutputRequest } from './structured-output.js';

export interface ToolsAskOptions {
  /** The API root, for example https://api.openai.com/v1 or http://localhost:11434/v1. */
  baseUrl: string;
  apiKey?: string;
  model: string;
  /** The controller's decision schema: a call whose `responseSchema` is this schema is answered by a tool call. */
  decisionSchema: z.ZodTypeAny;
  /** One tool per browser action (default), or one `act` tool with the action nested. */
  split?: boolean;
  /** How many times a rejected tool call is sent back for correction. */
  maxRepairs?: number;
  fetch?: typeof fetch;
  signal?: AbortSignal;
}

export interface ToolsUsage {
  calls: number;
  repairs: number;
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
}

const TOOL_RULE =
  '\nAnswer by calling exactly one tool. The tool is your decision; write nothing else.';
const JSON_RULE =
  '\nThe supplied response format is responseSchema. Return compact JSON matching it.';

/**
 * How closely a provider follows a JSON schema, learned from its refusals and kept for the rest of the run: the exact
 * schema; the schema without size, length and pattern limits (Anthropic's endpoint refuses `maxItems`); `json_object`;
 * no response format. Below `exact` the full schema is also written into the instructions, and the answer is still
 * decoded against it.
 */
const JSON_MODES = ['exact', 'loose', 'object', 'none'] as const;
const LIMITS = new Set([
  'maxItems',
  'minItems',
  'maxLength',
  'minLength',
  'pattern',
  'format',
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'multipleOf',
  'minProperties',
  'maxProperties',
  'uniqueItems',
]);
/** The schema without the limits some providers refuse. Property names are kept even when they match a limit. */
export function looseSchema(schema: unknown, names = false): unknown {
  if (Array.isArray(schema)) return schema.map((s) => looseSchema(s));
  if (!schema || typeof schema !== 'object') return schema;
  return Object.fromEntries(
    Object.entries(schema)
      .filter(([k]) => names || !LIMITS.has(k))
      .map(([k, v]) => [
        k,
        looseSchema(v, !names && (k === 'properties' || k === '$defs' || k === 'definitions')),
      ]),
  );
}
/** JSON from a reply that may wrap it in a code fence or a sentence. */
export function replyJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    const from = text.indexOf('{'),
      to = text.lastIndexOf('}');
    if (from < 0 || to <= from)
      throw Error(`The model's answer was not JSON: ${text.slice(0, 200)}`);
    return JSON.parse(text.slice(from, to + 1));
  }
}
class FormatRefused extends Error {}

export function toolsAsk(options: ToolsAskOptions): { ask: Ask; usage: () => ToolsUsage } {
  const send = options.fetch ?? fetch;
  const maxRepairs = options.maxRepairs ?? 1;
  const codec = decisionCodec(options.decisionSchema, { split: options.split ?? true });
  const decisionKey = JSON.stringify(zodToJsonSchema(options.decisionSchema));
  const tools = codec.tools.map((tool) => ({ type: 'function', function: tool }));
  const usage: ToolsUsage = {
    calls: 0,
    repairs: 0,
    inputTokens: 0,
    cachedTokens: 0,
    outputTokens: 0,
  };
  // A model that refuses a forced tool choice is asked with `auto` from then on; the rule is also in the instructions.
  let toolChoice: 'required' | 'auto' = 'required';
  let jsonMode = 0;

  async function post(body: Record<string, unknown>): Promise<any> {
    const response = await send(options.baseUrl.replace(/\/+$/, '') + '/chat/completions', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(options.apiKey ? { authorization: 'Bearer ' + options.apiKey } : {}),
      },
      body: JSON.stringify({ model: options.model, ...body }),
      signal: options.signal,
    });
    if (!response.ok) {
      const text = (await response.text()).slice(0, 400);
      if (response.status === 400 && body.tool_choice === 'required' && /tool_choice/.test(text)) {
        toolChoice = 'auto';
        return post({ ...body, tool_choice: 'auto' });
      }
      if (
        response.status === 400 &&
        body.response_format &&
        /response_format|json_schema|json_object|schema/.test(text)
      )
        throw new FormatRefused(text);
      throw Error(`Model request failed (HTTP ${response.status}): ${text}`);
    }
    const reply = await response.json();
    usage.calls++;
    usage.inputTokens += reply.usage?.prompt_tokens ?? 0;
    usage.cachedTokens += reply.usage?.prompt_tokens_details?.cached_tokens ?? 0;
    usage.outputTokens += reply.usage?.completion_tokens ?? 0;
    return reply;
  }

  function decisionOf(message: any): ToolDecision {
    const call = message?.tool_calls?.[0];
    if (!call)
      return { ok: false, error: 'No tool was called. Answer by calling exactly one tool.' };
    let args: Record<string, unknown>;
    try {
      args = JSON.parse(call.function?.arguments || '{}');
    } catch {
      return { ok: false, error: `The arguments of "${call.function?.name}" were not valid JSON.` };
    }
    return codec.toDecision({ name: String(call.function?.name), arguments: args });
  }

  const ask: Ask = async (prompt, input, purpose, images = []) => {
    const isDecision =
      !!input && typeof input === 'object' && JSON.stringify(input.responseSchema) === decisionKey;
    if (!isDecision) {
      const prepared = v10OutputRequest(input, purpose);
      const { prior, content } = await modelMessages(prepared.input, images);
      const format: any = prepared.format;
      const schema = format?.type === 'json_schema';
      for (;;) {
        const mode = JSON_MODES[jsonMode];
        const responseFormat =
          mode === 'none'
            ? undefined
            : schema && mode !== 'object'
              ? {
                  type: 'json_schema',
                  json_schema: {
                    name: format.name,
                    schema: mode === 'exact' ? format.schema : looseSchema(format.schema),
                    strict: format.strict,
                  },
                }
              : { type: 'json_object' };
        const rule =
          JSON_RULE +
          (schema && mode !== 'exact' ? '\nresponseSchema: ' + JSON.stringify(format.schema) : '');
        try {
          const reply = await post({
            messages: [
              { role: 'system', content: prompt + rule },
              ...prior,
              { role: 'user', content },
            ],
            ...(responseFormat ? { response_format: responseFormat } : {}),
          });
          return prepared.decode(replyJson(reply.choices?.[0]?.message?.content ?? ''));
        } catch (e) {
          if (!(e instanceof FormatRefused)) throw e;
          if (jsonMode >= JSON_MODES.length - 1)
            throw Error(`Model request failed (HTTP 400): ${e.message}`);
          jsonMode++;
        }
      }
    }
    // The tools carry the schema, so it is not sent a second time inside the input.
    const { responseSchema: _schema, ...rest } = input;
    const { prior, content } = await modelMessages(rest, images);
    const messages: any[] = [
      { role: 'system', content: prompt + TOOL_RULE },
      ...prior,
      { role: 'user', content },
    ];
    for (let attempt = 0; ; attempt++) {
      const reply = await post({ messages, tools, tool_choice: toolChoice });
      const message = reply.choices?.[0]?.message;
      const result = decisionOf(message);
      if (result.ok) return result.decision;
      if (attempt >= maxRepairs)
        throw Error(`Model answer rejected after ${attempt + 1} attempts: ${result.error}`);
      usage.repairs++;
      const call = message?.tool_calls?.[0];
      const correction = `Rejected: ${result.error} Call one tool again with the correction.`;
      messages.push(message ?? { role: 'assistant', content: '' });
      messages.push(
        call
          ? { role: 'tool', tool_call_id: call.id, content: correction }
          : { role: 'user', content: correction },
      );
    }
  };
  return { ask, usage: () => ({ ...usage }) };
}
