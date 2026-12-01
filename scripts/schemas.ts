/**
 * Writes the JSON Schemas of the request and the warm lock to schema/, from the Zod schemas the engine validates with,
 * so tools in any language can check a request before they send it. `npm run schemas`; CI fails when they are stale.
 */
import { writeFileSync, mkdirSync } from 'node:fs';
import { zodToJsonSchema } from 'zod-to-json-schema';
import { v12Request } from '../src/engine/request.js';
import { v12WarmLockSchema } from '../src/warm/lock.js';

mkdirSync('schema', { recursive: true });
const write = (name: string, schema: object) =>
  writeFileSync(`schema/${name}.schema.json`, JSON.stringify(schema, null, 2) + '\n');
write('request', zodToJsonSchema(v12Request, { name: 'Request', $refStrategy: 'none' }));
write('warm-lock', zodToJsonSchema(v12WarmLockSchema, { name: 'WarmLock', $refStrategy: 'none' }));
console.log('schema/request.schema.json, schema/warm-lock.schema.json');
