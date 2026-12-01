import test from 'node:test';
import assert from 'node:assert/strict';
import { baseUrlTransport, openAIBase, OPENAI_DEFAULT_BASE } from '../src/model/run-model.js';

test('OpenAI base: unset or default keeps api.openai.com', () => {
  assert.equal(openAIBase({} as any), null);
  assert.equal(openAIBase({ OPENAI_BASE_URL: OPENAI_DEFAULT_BASE + '/' } as any), null);
  const t: any = () => 0;
  assert.equal(baseUrlTransport(t, null), t);
});
test('OpenAI base: container doorway URL replaces the api.openai.com prefix only', async () => {
  assert.equal(
    openAIBase({ OPENAI_BASE_URL: ' http://openai.internal/v1/ ' } as any),
    'http://openai.internal/v1',
  );
  const seen: string[] = [];
  const transport = baseUrlTransport(
    (async (url: any) => {
      seen.push(String(url));
      return new Response('{}');
    }) as any,
    'http://openai.internal/v1',
  );
  await transport('https://api.openai.com/v1/responses', { method: 'POST' });
  await transport('https://api.openai.com/v1/responses/input_tokens', { method: 'POST' });
  await transport('https://example.com/v1/responses', { method: 'POST' });
  assert.deepEqual(seen, [
    'http://openai.internal/v1/responses',
    'http://openai.internal/v1/responses/input_tokens',
    'https://example.com/v1/responses',
  ]);
});
