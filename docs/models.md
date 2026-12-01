# Models

## Default

`gpt-6-luna` through the OpenAI Responses API, with `OPENAI_API_KEY` (and `OPENAI_BASE_URL` for a proxy). This is
the model the engine's prompts are tuned and measured on.

`QA_SERVICE_TIER` picks OpenAI's service tier: `standard` (the default) or `fast`, which costs about twice as much.

## Any OpenAI-compatible provider (experimental)

Set `QA_MODEL_PROTOCOL=tools`, and the engine asks through chat completions with one tool per kind of answer instead of
structured outputs:

| Variable | Meaning |
| --- | --- |
| `QA_MODEL_BASE_URL` | The provider's OpenAI-compatible base URL, e.g. `https://openrouter.ai/api/v1` or `http://localhost:11434/v1`. |
| `QA_MODEL` | The model name the provider expects. |
| `QA_MODEL_API_KEY` | The provider's key (a local server may need none). |
| `QA_MODEL_TOOLS` | `split` (default): one tool per browser action. `grouped`: one `act` tool with the action nested, for models that handle many tools badly. |

The model needs tool calling and, for most tests, image input. This path is covered by tests with a scripted provider;
no other model has been measured on it yet, so verdict quality and cost are unknown. Please open an issue with the
model and a result if you try one.

## Your own client

`run` takes an `ask` option: a function from one model call (`purpose`, `system`, `user`, `schema`, images) to its
parsed answer. See `src/model/ask.ts`.

## What a run spends

Every call is checked against the run's caps before it is made: `maxModelCalls` (default 200) always, and
`maxCostUsd` (default $1) with the default client, which knows its prices. With `QA_MODEL_PROTOCOL=tools` prices differ
per provider, so the dollar cap does not apply: the result reports calls and tokens, and the call cap bounds the run.
Set a spending limit at your provider too.
