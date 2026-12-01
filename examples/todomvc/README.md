# Example: TodoMVC

The three kinds of Testsy test, against Playwright's TodoMVC demo, with the recordings a first run made committed in
`.testsy/cache/`, so they replay:

| Test | Kind | First run | Later runs |
| --- | --- | --- | --- |
| `tests/active-filter-shows-only-open-todos.testsy.ts` | Exported by `testsy explore` from plain words, then tidied by hand: exact Playwright steps inside `agent.act`, expects from the values the run read, an `agent.assert` per check | Exact steps; 3 asserts | The same |
| `tests/agent.testsy.ts` | Hand-written with `agent.act` and a per-run `param` | The agent acts live (4 model calls) and the step is recorded | Replayed with that run's value; only the assert calls the model |
| `tests/plain.testsy.ts` | Plain words, run by the engine | Cold engine run (13 calls), compiled into a warm recording | Warm replay (2 calls) |

```sh
npm install
npx playwright install chromium
export OPENAI_API_KEY=sk-...
npx testsy run                    # replays the recordings
npx testsy run --strict-cache     # as CI would: fails instead of calling the model for a missing recording
npx testsy cache clear && npx testsy run   # record again from scratch
```
