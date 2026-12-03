# Models

Agent steps (`agent.act`, `agent.assert`, …), plain-words tests and `explore` call a model. Exact steps and replayed
recordings never do.

## Choosing a model

Name the model as `provider/model` in the config:

```ts
// testsy.config.ts
export default defineConfig({ model: 'anthropic/claude-haiku-5-5' });
```

`--model <provider/model>` on `run` or `explore` and the `TESTSY_MODEL` variable override it, in that order. With none
of them, Testsy uses `openai/gpt-6-luna`. `npx testsy doctor` shows which model a run will use, where the choice came
from, whether its key is set, and whether the dollar cap applies.

| Provider | Example | Key | Notes |
| --- | --- | --- | --- |
| `openai` | `openai/gpt-6-luna` | `OPENAI_API_KEY` | The default and the model the engine's prompts are tuned on. Built-in client, prompt caching automatic, dollar cap applies. `QA_SERVICE_TIER=fast` costs about twice as much. Other OpenAI models go through the tool-calling client. |
| `anthropic` | `anthropic/claude-haiku-5-5` | `ANTHROPIC_API_KEY` | Native Messages API with prompt caching. Prices known for Haiku 5.5, Sonnet 5.5 and Opus 5.5, so the dollar cap applies. `ANTHROPIC_BASE_URL` for a proxy. |
| `openrouter` | `openrouter/anthropic/claude-haiku-5-5` | `OPENROUTER_API_KEY` | Tool-calling client. Caching depends on the model behind it. |
| `ollama` | `ollama/qwen3` | none | A local Ollama server (`OLLAMA_HOST`, default `http://localhost:11434`). |
| `compatible` | `compatible/my-model` | `QA_MODEL_API_KEY` (if the server needs one) | Any OpenAI-compatible API at `modelBaseURL` in the config, or `QA_MODEL_BASE_URL`. |

The model needs tool calling and, for most tests, image input. `QA_MODEL_TOOLS=grouped` sends one `act` tool with the
action nested instead of one tool per browser action (`split`, the default): fewer tool definitions, for models that
handle many tools badly. The older `QA_MODEL_PROTOCOL=tools` with `QA_MODEL_BASE_URL`, `QA_MODEL` and `QA_MODEL_API_KEY`
still works and means `compatible/<QA_MODEL>`.

## Caching saves money

Every model call is stateless: it carries the instructions, the tool definitions and the conversation so far, and
most of that is the same as on the previous call. Providers can cache that repeated start and bill it at a fraction
of the input price. On a typical run it is most of the input, so caching decides what a run costs.

- **OpenAI** caches automatically. Nothing to set.
- **Anthropic** caches only what the request marks. The `anthropic/` client marks the tool list, the system prompt and
  the conversation so far, so after the first call they are read from the cache at a tenth of the input price (Haiku
  5.5: $0.01 instead of $0.10 per million tokens). Writing the cache costs 1.25× the input price once.
- **Anthropic through an OpenAI-compatible address** (`compatible/` pointed at Anthropic, or some gateways) cannot
  cache, so every call pays full price for the tool definitions again: about 29k tokens per step. Use `anthropic/`.
- **OpenRouter, Ollama and other servers:** depends on the provider and the model. The run's `usage` shows cached
  tokens when the provider reports them.

The cache lives for a few minutes, so calls within one run hit it, and back-to-back runs of the same test often do
too. The first call of a run writes it.

Two more ways a run calls the model less, whatever the provider:

- **Replay:** a passing `agent.act` is recorded and replayed with no model call; commit `.testsy/cache/` so CI replays
  it too, and use `--strict-cache` there so a stale recording fails instead of paying for model calls.
- **Warm runs:** a plain-words test that passed is compiled into exact steps, and later runs only check the result.

## Measured

One build, 3 December 2026, on public demo sites (TodoMVC and the-internet): every way of using Testsy, 41 checks per
model, including planted failures that must fail. Cost is the whole suite.

| Model | Right | Whole suite | One plain-words run | Agent steps: record → replay → CI |
| --- | --- | --- | --- | --- |
| `openai/gpt-6-luna` | 38/41 | $0.18 | $0.007, 33 s | $0.004 → $0.001 → $0.0006 |
| `anthropic/claude-haiku-5-5` | 33/41 | $0.38 | $0.016, 31 s | $0.008 → $0.004 → $0.003 |
| `anthropic/claude-sonnet-5-5` | 39/41 | $3.18 | $0.154, 36 s | $0.144 → $0.059 → $0.040 |

Replayed agent steps cost almost nothing with any model; the model matters for first runs, plain-words tests and
`explore`. Sonnet's two misses were decisions naming an element that was not on the screen; Haiku's were spread
across planning, answer format and verdicts.

## What a run spends

Every call is checked against the run's caps before it is made: `maxModelCalls` (default 200) always, and
`maxCostUsd` (default $1) where the client knows the model's prices (`openai/gpt-6-luna` and the Anthropic models
above). Elsewhere the result reports calls and tokens, and the call cap bounds the run; set a spending limit at your
provider too. Each test's `result.json` has the `usage`, and the run's summary line totals it.

## Your own client

`run` takes an `ask` option: a function from one model call (`purpose`, `system`, `user`, `schema`, images) to its
parsed answer. See `src/model/ask.ts`.
