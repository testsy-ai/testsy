# Models

Agent steps and `explore` call a model; exact steps never do.

- **Default:** OpenAI `gpt-6-luna` with `OPENAI_API_KEY`. `QA_SERVICE_TIER=standard` (default) or `fast` (about 2x the
  price). This is the model Testsy is tuned and measured on.
- **Experimental, any OpenAI-compatible provider** (OpenRouter, a gateway, a local server):
  `QA_MODEL_PROTOCOL=tools QA_MODEL_BASE_URL=<api root> QA_MODEL=<name> QA_MODEL_API_KEY=<key>`. Needs tool calling and
  image input. Not measured yet; the dollar cap does not apply (prices differ per provider), the call cap does.

What a run spends is in each test's `result.json` (`usage`) and the run's summary line.
