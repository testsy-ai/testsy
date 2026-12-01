/** Turns a role's response schema into the structured-output format the provider accepts, and decodes the answer. */
import { createHash } from 'node:crypto';

type Schema = Record<string, any>;
export type V10ResponseFormat =
  { type: 'json_schema'; name: string; strict: true; schema: Schema } | { type: 'json_object' };
const object = (v: unknown): v is Schema => !!v && typeof v === 'object' && !Array.isArray(v);
const types = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null']);
const formats = new Set([
  'date-time',
  'time',
  'date',
  'duration',
  'email',
  'hostname',
  'ipv4',
  'ipv6',
  'uuid',
]);
const annotations = new Set(['$schema', '$id', 'title', 'description', 'default']);
const supported = new Set([
  'type',
  'properties',
  'required',
  'additionalProperties',
  'items',
  'anyOf',
  'enum',
  'const',
  '$ref',
  '$defs',
  'definitions',
  'pattern',
  'format',
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'multipleOf',
  'minItems',
  'maxItems',
  'minLength',
  'maxLength',
]);

function resolveRef(root: Schema, ref: unknown): Schema {
  if (typeof ref !== 'string' || !(ref === '#' || ref.startsWith('#/')))
    throw Error('V10 output schema requires local JSON references');
  let value: any = root;
  for (const part of ref === '#'
    ? []
    : ref
        .slice(2)
        .split('/')
        .map((p) => p.replace(/~1/g, '/').replace(/~0/g, '~'))) {
    if ((!object(value) && !Array.isArray(value)) || !Object.hasOwn(value, part))
      throw Error('Unresolved V10 output schema reference: ' + ref);
    value = (value as any)[part];
  }
  if (!object(value)) throw Error('Invalid V10 output schema reference: ' + ref);
  return value;
}
function allowsNull(schema: Schema, root: Schema, seen = new Set<Schema>()): boolean {
  if (seen.has(schema)) return false;
  seen = new Set(seen).add(schema);
  if (schema.$ref) return allowsNull(resolveRef(root, schema.$ref), root, seen);
  if (schema.const !== undefined) return schema.const === null;
  if (schema.enum && !schema.enum.includes(null)) return false;
  if (schema.anyOf) return schema.anyOf.some((s: Schema) => allowsNull(s, root, seen));
  return schema.type === 'null' || (Array.isArray(schema.type) && schema.type.includes('null'));
}

/** Convert the existing role schema, rather than maintaining a second contract.
 * String lengths/defaults remain local Zod constraints; the provider receives
 * only the documented strict subset. No action/value/coordinate is repaired.
 */
export function v10StructuredOutput(original: unknown, purpose: string) {
  if (!object(original)) throw Error('V10 responseSchema must be a JSON object schema');
  const root = structuredClone(original),
    definitions: Schema = {},
    references = new Map<string, string>();
  const collectRefs = (value: unknown) => {
    if (!value || typeof value !== 'object') return;
    if (object(value) && value.$ref && value.$ref !== '#' && !references.has(value.$ref)) {
      resolveRef(root, value.$ref);
      references.set(value.$ref, 'ref_' + references.size);
    }
    Object.values(value).forEach(collectRefs);
  };
  collectRefs(root);
  const localOnlyConstraints: { path: string; keyword: string; value: unknown }[] = [];
  const convert = (schema: Schema, path: string, definition = false): Schema => {
    if (!object(schema)) throw Error('Invalid V10 output schema at ' + path);
    if (!definition && references.has(path)) return { $ref: '#/$defs/' + references.get(path) };
    for (const key of Object.keys(schema))
      if (!supported.has(key) && !annotations.has(key))
        throw Error('Unsupported V10 output schema keyword ' + path + '.' + key);
    const out: Schema = {};
    if (schema.description !== undefined) {
      if (typeof schema.description !== 'string') throw Error('Invalid schema description');
      out.description = schema.description;
    }
    if (schema.$ref) {
      const extra = Object.keys(schema).filter((k) => k !== '$ref' && !annotations.has(k));
      if (extra.length)
        throw Error('V10 output schema reference cannot have validation siblings: ' + path);
      if (schema.$ref === '#') return { ...out, $ref: '#' };
      const name = references.get(schema.$ref)!;
      // Stable definitions avoid breaking pointers when optional fields gain a
      // nullable wrapper, and preserve recursion without expanding repeated roles.
      return { ...out, $ref: '#/$defs/' + name };
    }
    if (schema.type !== undefined) {
      const list = Array.isArray(schema.type) ? schema.type : [schema.type];
      if (!list.length || list.some((t: unknown) => typeof t !== 'string' || !types.has(t)))
        throw Error('Unsupported V10 output schema type at ' + path);
      out.type = structuredClone(schema.type);
    }
    if (schema.const !== undefined) out.enum = [schema.const];
    else if (schema.enum !== undefined) {
      if (!Array.isArray(schema.enum) || !schema.enum.length)
        throw Error('Invalid V10 output enum at ' + path);
      out.enum = structuredClone(schema.enum);
    }
    if (schema.anyOf !== undefined) {
      if (!Array.isArray(schema.anyOf) || schema.anyOf.length < 2)
        throw Error('Invalid V10 output union at ' + path);
      out.anyOf = schema.anyOf.map((s: Schema, i: number) => convert(s, path + '/anyOf/' + i));
    }
    if (schema.type === 'object') {
      if (!object(schema.properties) || schema.additionalProperties !== false)
        throw Error(
          'V10 output objects must declare properties and reject additional keys: ' + path,
        );
      const required = schema.required ?? [];
      if (
        !Array.isArray(required) ||
        new Set(required).size !== required.length ||
        required.some((k: unknown) => typeof k !== 'string' || !Object.hasOwn(schema.properties, k))
      )
        throw Error('Invalid V10 output required fields at ' + path);
      out.properties = {};
      for (const [key, child] of Object.entries(schema.properties)) {
        const converted = convert(child as Schema, path + '/properties/' + key);
        out.properties[key] =
          !required.includes(key) && !allowsNull(child as Schema, root)
            ? { anyOf: [converted, { type: 'null' }] }
            : converted;
      }
      out.required = Object.keys(schema.properties);
      out.additionalProperties = false;
    } else if (
      schema.properties !== undefined ||
      schema.required !== undefined ||
      schema.additionalProperties !== undefined
    )
      throw Error('V10 object constraints require object type: ' + path);
    if (schema.type === 'array') {
      if (!object(schema.items))
        throw Error('V10 output arrays need a single item schema: ' + path);
      out.items = convert(schema.items, path + '/items');
    } else if (schema.items !== undefined)
      throw Error('V10 array items require array type: ' + path);
    for (const key of [
      'pattern',
      'format',
      'minimum',
      'maximum',
      'exclusiveMinimum',
      'exclusiveMaximum',
      'multipleOf',
      'minItems',
      'maxItems',
    ])
      if (schema[key] !== undefined) {
        if (key === 'pattern') {
          if (typeof schema[key] !== 'string') throw Error('Invalid V10 output pattern');
          try {
            new RegExp(schema[key], 'u');
          } catch {
            throw Error('Invalid V10 output pattern');
          }
          if (/\\[pP]\{|\(\?([=!]|<[=!])|\\[1-9]/.test(schema[key])) {
            localOnlyConstraints.push({ path, keyword: key, value: schema[key] });
            out.description = [out.description, 'Must match ' + schema[key] + '.']
              .filter(Boolean)
              .join(' ');
            continue;
          }
        } else if (key === 'format') {
          if (typeof schema[key] !== 'string') throw Error('Invalid V10 output string format');
          if (!formats.has(schema[key])) {
            localOnlyConstraints.push({ path, keyword: key, value: schema[key] });
            out.description = [
              out.description,
              'Local validation requires ' + schema[key] + ' format.',
            ]
              .filter(Boolean)
              .join(' ');
            continue;
          }
        } else if (
          typeof schema[key] !== 'number' ||
          !Number.isFinite(schema[key]) ||
          (['minItems', 'maxItems'].includes(key) &&
            (!Number.isInteger(schema[key]) || schema[key] < 0)) ||
          (key === 'multipleOf' && schema[key] <= 0)
        )
          throw Error('Invalid V10 output bound: ' + path + '.' + key);
        out[key] = schema[key];
      }
    for (const key of ['minLength', 'maxLength'])
      if (schema[key] !== undefined) {
        if (!Number.isInteger(schema[key]) || schema[key] < 0)
          throw Error('Invalid V10 local string bound');
        localOnlyConstraints.push({ path, keyword: key, value: schema[key] });
        out.description = [
          out.description,
          (key === 'maxLength' ? 'At most ' : 'At least ') + schema[key] + ' characters.',
        ]
          .filter(Boolean)
          .join(' ');
      }
    if (out.type === undefined && !out.anyOf && !out.enum)
      throw Error('V10 output schema must constrain a supported type: ' + path);
    return out;
  };
  const source = root.$ref ? resolveRef(root, root.$ref) : root;
  if (source.type !== 'object' || source.anyOf)
    throw Error('V10 strict output root must be an object, never a union');
  const schema = convert(source, '#');
  for (const [ref, name] of references)
    definitions[name] = convert(resolveRef(root, ref), ref, true);
  if (Object.keys(definitions).length) schema.$defs = definitions;
  validateProviderLimits(schema);
  const hash = createHash('sha256').update(JSON.stringify(schema)).digest('hex').slice(0, 10);
  const name = 'v10_' + purpose.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48) + '_' + hash;
  const format: V10ResponseFormat = { type: 'json_schema', name, strict: true, schema };
  return { format, localOnlyConstraints, decode: (raw: unknown) => decode(raw, source, root) };
}

function validateProviderLimits(root: Schema) {
  let properties = 0,
    enums = 0,
    characters = 0;
  const inspect = (s: Schema, depth: number, seen: Set<Schema>) => {
    if (s.$ref) {
      const target = resolveRef(root, s.$ref);
      if (!seen.has(target)) inspect(target, depth, new Set(seen).add(target));
      return;
    }
    if (s.type === 'object') {
      if (++depth > 10) throw Error('V10 strict schema exceeds provider nesting limit');
      const names = Object.keys(s.properties);
      properties += names.length;
      characters += names.join('').length;
      Object.values(s.properties).forEach((child) => inspect(child as Schema, depth, seen));
    }
    if (s.type === 'array') {
      if (++depth > 10) throw Error('V10 strict schema exceeds provider nesting limit');
      inspect(s.items, depth, seen);
    }
    if (s.enum) {
      enums += s.enum.length;
      const size = s.enum.reduce(
        (n: number, v: unknown) => n + (typeof v === 'string' ? v.length : 0),
        0,
      );
      characters += size;
      if (s.enum.length > 250 && size > 15000)
        throw Error('V10 strict schema exceeds provider enum string limit');
    }
    s.anyOf?.forEach((child: Schema) => inspect(child, depth, seen));
  };
  inspect(root, 0, new Set([root]));
  if (root.$defs) characters += Object.keys(root.$defs).join('').length;
  if (properties > 5000 || enums > 1000 || characters > 120000)
    throw Error('V10 strict schema exceeds provider size limit');
}

// Branch selection uses structural discriminators only. Ambiguous unions retain
// the original value if their optional-null interpretations disagree, so a
// decoder can never remove meaningful nulls by guessing the intended operation.
function matchesShape(value: any, schema: Schema, root: Schema): boolean {
  if (schema.$ref) return matchesShape(value, resolveRef(root, schema.$ref), root);
  if (schema.const !== undefined && value !== schema.const) return false;
  if (schema.enum && !schema.enum.includes(value)) return false;
  if (schema.anyOf) return schema.anyOf.some((s: Schema) => matchesShape(value, s, root));
  const kind = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
  if (schema.type) {
    const list = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (
      !list.includes(kind) &&
      !(kind === 'number' && list.includes('integer') && Number.isInteger(value))
    )
      return false;
  }
  if (object(value) && schema.properties)
    for (const key of schema.required ?? [])
      if (Object.hasOwn(value, key) && !matchesShape(value[key], schema.properties[key], root))
        return false;
  return true;
}
function decode(value: any, schema: Schema, root: Schema): any {
  if (schema.$ref) return decode(value, resolveRef(root, schema.$ref), root);
  if (schema.anyOf) {
    const candidates = schema.anyOf.filter((s: Schema) => matchesShape(value, s, root));
    const results = candidates.map((s: Schema) => decode(value, s, root));
    if (
      results.length &&
      results.every((r: any) => JSON.stringify(r) === JSON.stringify(results[0]))
    )
      return results[0];
    return structuredClone(value);
  }
  if (object(value) && schema.properties) {
    const result: Schema = {};
    for (const [key, childValue] of Object.entries(value)) {
      const child = schema.properties[key];
      if (
        child &&
        childValue === null &&
        !(schema.required ?? []).includes(key) &&
        !allowsNull(child, root)
      )
        continue;
      Object.defineProperty(result, key, {
        value: child ? decode(childValue, child, root) : structuredClone(childValue),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return result;
  }
  if (Array.isArray(value) && schema.items) return value.map((v) => decode(v, schema.items, root));
  return structuredClone(value);
}

export function v10OutputRequest(input: any, purpose: string) {
  if (!object(input) || !Object.hasOwn(input, 'responseSchema'))
    return {
      input,
      format: { type: 'json_object' } as V10ResponseFormat,
      localOnlyConstraints: [],
      decode: (raw: unknown) => raw,
    };
  const prepared = v10StructuredOutput(input.responseSchema, purpose),
    { responseSchema, ...wireInput } = input;
  return { ...prepared, input: wireInput };
}
