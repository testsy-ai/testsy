# Models

Agent steps, plain-words tests and `explore` call a model; exact steps and replayed recordings never do.

- **Pick it** in `testsy.config.ts` as `model: 'provider/model'`, or per run with `--model` or `TESTSY_MODEL`. Default:
  `openai/gpt-6-luna` (`OPENAI_API_KEY`), the model Testsy is tuned on.
- **Providers:** `openai/…`, `anthropic/…` (`ANTHROPIC_API_KEY`, native, prompt caching), `openrouter/…`
  (`OPENROUTER_API_KEY`), `ollama/…` (local), `compatible/…` (any OpenAI-compatible API at `modelBaseURL`).
- **Check it:** `npx testsy doctor` names the model, where the choice came from, whether the key is set and whether the
  dollar cap applies.
- **Cost:** caching decides it. OpenAI caches on its own; `anthropic/` marks what to cache. Do not reach Anthropic
  through an OpenAI-compatible address: nothing is cached there and every step pays for the tool list again. Commit
  `.testsy/cache/` so replays need no model at all.

What a run spends is in each test's `result.json` (`usage`) and the run's summary line. Full details:
`docs/models.md`.
