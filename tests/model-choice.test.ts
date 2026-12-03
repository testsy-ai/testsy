// Which model a run uses (src/model/select.ts): the provider/model name, where it comes from, and what each provider
// needs; the config's model key (src/project/config.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chooseModel, modelFor } from '../src/model/select.js';
import { resolveConfig, ConfigError } from '../src/project/config.js';

test('model choice: the flag, then TESTSY_MODEL, then the config, then the QA_MODEL variables, then Luna', () => {
  const env = { TESTSY_MODEL: 'anthropic/claude-haiku-5-5' };
  assert.equal(
    chooseModel({ flag: 'openrouter/x/y', config: 'ollama/z' }, env).name,
    'openrouter/x/y',
  );
  assert.equal(chooseModel({ config: 'ollama/z' }, env).source, 'TESTSY_MODEL');
  assert.equal(chooseModel({ config: 'ollama/z' }, {}).source, 'config');
  const legacy = chooseModel(
    {},
    { QA_MODEL_PROTOCOL: 'tools', QA_MODEL_BASE_URL: 'http://h/v1', QA_MODEL: 'm' },
  );
  assert.deepEqual(
    [legacy.name, legacy.client, legacy.baseUrl],
    ['compatible/m', 'tools', 'http://h/v1'],
  );
  const d = chooseModel({}, {});
  assert.deepEqual(
    [d.name, d.client, d.source, d.priced],
    ['openai/gpt-6-luna', 'built-in', 'default', true],
  );
  assert.equal(modelFor(d, {}), undefined);
});

test('model choice: each provider gets its client, address, key and pricing', () => {
  const a = chooseModel({ config: 'anthropic/claude-haiku-5-5' }, {});
  assert.deepEqual(
    [a.client, a.baseUrl, a.keyVar, a.priced, a.caching],
    ['anthropic', 'https://api.anthropic.com', 'ANTHROPIC_API_KEY', true, 'marked'],
  );
  assert.equal(chooseModel({ config: 'anthropic/claude-new-9' }, {}).priced, false);
  const r = chooseModel({ config: 'openrouter/anthropic/claude-haiku-5-5' }, {});
  assert.deepEqual(
    [r.model, r.baseUrl, r.keyVar],
    ['anthropic/claude-haiku-5-5', 'https://openrouter.ai/api/v1', 'OPENROUTER_API_KEY'],
  );
  assert.equal(chooseModel({ config: 'ollama/qwen3' }, {}).baseUrl, 'http://localhost:11434/v1');
  assert.equal(
    chooseModel({ config: 'ollama/qwen3' }, { OLLAMA_HOST: 'http://box:11434/' }).baseUrl,
    'http://box:11434/v1',
  );
  assert.equal(chooseModel({ config: 'openai/gpt-6-mini' }, {}).client, 'tools');
  assert.equal(
    chooseModel({ config: 'compatible/m', baseURL: 'http://gw/v1' }, {}).baseUrl,
    'http://gw/v1',
  );
  assert.throws(() => chooseModel({ config: 'compatible/m' }, {}), /needs modelBaseURL/);
});

test('model choice: a bad name or a missing key is a clear error', () => {
  assert.throws(
    () => chooseModel({ config: 'claude-haiku-5-5' }, {}),
    /Model setting: .* must be provider\/model/,
  );
  assert.throws(
    () => chooseModel({ config: 'antropic/claude-haiku-5-5' }, {}),
    /unknown provider "antropic"/,
  );
  assert.throws(() => chooseModel({}, { QA_MODEL_PROTOCOL: 'xml' }), /strict-schema or tools/);
  const a = chooseModel({ config: 'anthropic/claude-haiku-5-5' }, {});
  assert.throws(
    () => modelFor(a, {}),
    /ANTHROPIC_API_KEY missing: the model anthropic\/claude-haiku-5-5 needs it/,
  );
  assert.ok(modelFor(a, { ANTHROPIC_API_KEY: 'k' }));
  // A compatible server may need no key.
  assert.ok(modelFor(chooseModel({ config: 'compatible/m', baseURL: 'http://gw/v1' }, {}), {}));
  assert.throws(
    () => modelFor(a, { ANTHROPIC_API_KEY: 'k', QA_MODEL_TOOLS: 'many' }),
    /split or grouped/,
  );
});

test('config: model and modelBaseURL are accepted keys; a bad model name is a config error', () => {
  const c = resolveConfig({ model: 'anthropic/claude-haiku-5-5' }, '/p', '/p/testsy.config.ts', {});
  assert.equal(c.model, 'anthropic/claude-haiku-5-5');
  assert.equal(
    resolveConfig({ model: 'compatible/m', modelBaseURL: 'http://gw/v1' }, '/p', null, {})
      .modelBaseURL,
    'http://gw/v1',
  );
  assert.throws(
    () => resolveConfig({ model: 'haiku' }, '/p', '/p/testsy.config.ts', {}),
    (e: any) =>
      e instanceof ConfigError &&
      /testsy\.config\.ts: "haiku" must be provider\/model/.test(e.message),
  );
  assert.throws(() => resolveConfig({ modle: 'x' } as any, '/p', null, {}), /did you mean "model"/);
});
