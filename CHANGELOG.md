# Changelog

## Unreleased

- Choose the model with `model: 'provider/model'` in the config, `--model`, or `TESTSY_MODEL`: `openai`, `anthropic`,
  `openrouter`, `ollama`, `compatible`. `doctor` shows the model, its key and whether the dollar cap applies.
- `anthropic/…` models use Anthropic's Messages API with prompt caching (tools, instructions and history are read
  from the cache after the first call), and the dollar cap applies to them.
- The tool-calling client steps down when a provider refuses part of a JSON schema, instead of failing the run.

## 0.1.0 (unreleased)

First public release.

- Test files (`tests/*.testsy.ts`): Playwright steps and auto-waiting `expect`, plus `agent.act`, `agent.assert`,
  `agent.extract` and `agent.waitFor`; `agent.act` recorded on its first passing run and replayed with no model call;
  written steps healed by the agent when they stop working.
- `testsy explore`: a test from plain words, run by the full engine with a verdict per check, exported as a test file
  (or a plain Playwright spec).
- `testsy run`, `list`, `init`, `doctor`, `guide`, `cache`; reporters list, dot, json, junit, markdown; exit codes.
- The engine as a library (`run`) and the one-off `testsy test` command.
