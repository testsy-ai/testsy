/**
 * The controller's decision as tool calls (docs/open-source-plan-2026-11-30.md, step 2a).
 *
 * Today the controller answers with one JSON object, `{ state, goal, next }`, under one strict schema that only one
 * provider can enforce. Every provider supports tool calling, so the same decision is expressed here as one tool call:
 * a tool per kind of next step, and for a step that carries a browser action, a tool per action (`click`, `fill`,
 * `press`…). Each tool takes one flat object with only the fields that step needs.
 *
 * Nothing about the decision changes. The tools are derived from the decision schema itself, so a field or an action
 * added to the schema becomes a tool field or a tool with no second list to keep in step, and `toDecision` validates
 * with that same schema. A decision turned into a tool call and back is the same decision.
 */
import { z } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';

export interface DecisionTool {
  name: string;
  description: string;
  /** JSON Schema of the arguments: one flat object. */
  parameters: Record<string, unknown>;
}

export interface ToolCall {
  name: string;
  arguments: Record<string, unknown>;
}

export type ToolDecision = { ok: true; decision: unknown } | { ok: false; error: string };

type AnyObject = z.AnyZodObject;
type TypeUnion = z.ZodDiscriminatedUnion<'type', AnyObject[]>;

interface Route {
  /** The `next.type` this tool stands for. */
  next: string;
  /** Fields of the `next` variant itself. */
  own: string[];
  /** A variant split by a nested union: the field that holds it, the nested `type`, and the nested fields. */
  split?: { field: string; kind: string; keys: string[] };
  schema: AnyObject;
}

const inner = (schema: z.ZodTypeAny): z.ZodTypeAny =>
  schema instanceof z.ZodEffects ? inner(schema.innerType()) : schema;
const isTypeUnion = (schema: z.ZodTypeAny): schema is TypeUnion =>
  schema instanceof z.ZodDiscriminatedUnion && schema.discriminator === 'type';
const typeOf = (object: AnyObject) => String((object.shape.type as z.ZodLiteral<string>).value);
const without = <T>(record: Record<string, T>, keys: readonly string[]): Record<string, T> =>
  Object.fromEntries(Object.entries(record).filter(([key]) => !keys.includes(key)));
const only = <T>(record: Record<string, T>, keys: readonly string[]): Record<string, T> =>
  Object.fromEntries(keys.filter((key) => key in record).map((key) => [key, record[key]]));

const describeTool = (name: string, route: { next: string; kind?: string }) =>
  route.kind
    ? `Decide the next step: "${route.next}" with the browser action "${route.kind}". The rules for it are in the instructions.`
    : `Decide the next step: "${name}". The rules for it are in the instructions.`;

/**
 * Builds the tools for a decision schema, and the two conversions. The schema must be an object whose `next` is a
 * union discriminated by `type`; a variant with exactly one field that is itself such a union is split into one tool
 * per nested type.
 *
 * `split: false` keeps such a variant as one tool with the union nested in it (`act` with a `browser` object): fewer
 * and larger tools, and far fewer bytes of tool definitions, since the fields every action shares are stated once.
 * Which grouping a model does better with is measured, not assumed.
 */
export function decisionCodec(
  decisionSchema: z.ZodTypeAny,
  {
    split = true,
    describe = describeTool,
  }: { split?: boolean; describe?: typeof describeTool } = {},
) {
  const root = inner(decisionSchema) as AnyObject;
  const nextSchema = inner(root.shape.next);
  if (!isTypeUnion(nextSchema))
    throw Error('decisionCodec: `next` must be a union discriminated by `type`');
  const envelopeShape: z.ZodRawShape = without(root.shape as z.ZodRawShape, ['next']);
  const envelope = Object.keys(envelopeShape);
  const routes = new Map<string, Route>();

  const flat = (tool: string, ...shapes: z.ZodRawShape[]) => {
    const seen = new Set<string>();
    for (const shape of shapes)
      for (const key of Object.keys(shape)) {
        if (seen.has(key))
          throw Error(`decisionCodec: tool ${tool} would have two "${key}" fields`);
        seen.add(key);
      }
    return z.object(Object.assign({}, ...shapes)).strict();
  };
  const add = (name: string, route: Route) => {
    if (routes.has(name)) throw Error(`decisionCodec: two tools would be named ${name}`);
    routes.set(name, route);
  };

  for (const variant of nextSchema.options) {
    const next = typeOf(variant);
    const ownShape: z.ZodRawShape = without(variant.shape as z.ZodRawShape, ['type']);
    const unions = split
      ? Object.keys(ownShape).filter((key) => isTypeUnion(inner(ownShape[key])))
      : [];
    if (unions.length !== 1) {
      add(next, { next, own: Object.keys(ownShape), schema: flat(next, envelopeShape, ownShape) });
      continue;
    }
    const field = unions[0];
    const rest = without(ownShape, [field]);
    for (const option of (inner(ownShape[field]) as TypeUnion).options) {
      const kind = typeOf(option);
      const nested: z.ZodRawShape = without(option.shape as z.ZodRawShape, ['type']);
      add(kind, {
        next,
        own: Object.keys(rest),
        split: { field, kind, keys: Object.keys(nested) },
        schema: flat(kind, envelopeShape, rest, nested),
      });
    }
  }

  const tools: DecisionTool[] = [...routes].map(([name, route]) => ({
    name,
    description: describe(name, { next: route.next, kind: route.split?.kind }),
    parameters: without(
      zodToJsonSchema(route.schema, { $refStrategy: 'none' }) as Record<string, unknown>,
      ['$schema'],
    ),
  }));

  /** A valid decision as the tool call that stands for it. */
  function toToolCall(decision: unknown): ToolCall {
    const { next, ...outside } = decision as { next: Record<string, unknown> };
    const own = without(next, ['type']);
    for (const [name, route] of routes) {
      if (route.next !== next.type) continue;
      if (!route.split) return { name, arguments: { ...outside, ...own } };
      const nested = own[route.split.field] as Record<string, unknown> | undefined;
      if (nested?.type !== route.split.kind) continue;
      return {
        name,
        arguments: {
          ...outside,
          ...without(own, [route.split.field]),
          ...without(nested, ['type']),
        },
      };
    }
    throw Error(`decisionCodec: no tool stands for a "${String(next.type)}" step`);
  }

  /**
   * A tool call as the decision it stands for, validated by the decision schema. An error is worded for the model:
   * it is what goes back as the tool result so the model can correct its call.
   */
  function toDecision(call: ToolCall): ToolDecision {
    const route = routes.get(call.name);
    if (!route)
      return {
        ok: false,
        error: `Unknown tool "${call.name}". The tools are: ${[...routes.keys()].join(', ')}.`,
      };
    const args = call.arguments ?? {};
    const known = [...envelope, ...route.own, ...(route.split?.keys ?? [])];
    const extra = Object.keys(args).filter((key) => !known.includes(key));
    if (extra.length)
      return {
        ok: false,
        error: `Tool "${call.name}" does not take ${extra.map((key) => `"${key}"`).join(', ')}. Its fields are: ${known.join(', ')}.`,
      };
    const next: Record<string, unknown> = { type: route.next, ...only(args, route.own) };
    if (route.split)
      next[route.split.field] = { type: route.split.kind, ...only(args, route.split.keys) };
    const parsed = decisionSchema.safeParse({ ...only(args, envelope), next });
    if (parsed.success) return { ok: true, decision: parsed.data };
    return {
      ok: false,
      error: parsed.error.issues
        .map(
          (issue) =>
            `${issue.path.filter((part) => part !== 'next').join('.') || 'call'}: ${issue.message}`,
        )
        .join('; '),
    };
  }

  return { tools, names: [...routes.keys()], toToolCall, toDecision };
}
