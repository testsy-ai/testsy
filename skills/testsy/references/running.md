# Running

```sh
npx testsy run                         # every tests/**/*.testsy.ts
npx testsy run tests/cart.testsy.ts    # files or folders
npx testsy run --grep checkout --tag smoke
npx testsy list                        # what would run
```

Flags: `--headed`, `--workers <n>`, `--retries <n>`, `--reporter list|dot|json|junit|markdown` (comma-separated), `--no-cache`,
`--strict-cache`, `--no-heal`, `--last-failed`, `--grep-invert`.

Output per test in `.testsy/results/<file>/<test>/`: `result.json`, `trace.md`, `failure.png`, `proof/*.png` (agent
asserts), `model/` (every model call, redacted). The run writes `results.json`, plus `junit.xml` and `report.md` when
those reporters are on.

The list reporter shows how each `agent.act` ran: `code` (your steps), `replay` (recording, no model call), `agent`
(live), `healed` (the agent took over). For a plain-words test: `agent` (cold engine run), `replay` (warm), `healed`
(the replay could not finish and the test was completed cold). Each engine run keeps its full `report.html`, linked from
`trace.md`.

## Exit codes

| Code | Meaning |
| --- | --- |
| 0 | All tests passed |
| 1 | A test failed |
| 2 | Config, credential or policy error (no tests, unknown key, missing key, budget) |
| 3 | Infrastructure: the app was unreachable, the model provider failed |
| 4 | Testsy itself failed |
| 130 | Interrupted |

A run with several takes the highest by 130 > 4 > 3 > 2 > 1 > 0.
