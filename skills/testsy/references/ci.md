# CI

Run the tests locally once so `agent.act` steps and plain-words tests are recorded, and commit `.testsy/cache/`. In CI (`CI` set) the
cache is read-only: recorded steps replay with no model call and nothing is recorded. `agent.assert`, `extract` and
`waitFor` still call the model, so CI needs the key; a test with only exact steps and recorded acts needs none.

Plain-words tests replay their warm recording in CI; the engine still verifies each check, so they call the model, but
far less than a cold run.

`--strict-cache` fails a test (`REPLAY_STALE`) instead of calling the model when a recording is missing or no longer
matches (for a plain-words test: instead of running it cold): use it to keep CI's cost fixed, and re-record locally.

`--workers <n>` (or `workers` in the config) runs tests side by side, each in its own browser context.

```yaml
name: e2e
on: [pull_request]
jobs:
  e2e:
    runs-on: ubuntu-24.04
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with: { node-version: 22 }
      - run: npm ci
      - run: npx playwright install --with-deps chromium
      - run: npm start & npx wait-on http://localhost:3000
      - run: npx testsy run --reporter list,junit,markdown --strict-cache
        env:
          OPENAI_API_KEY: ${{ secrets.OPENAI_API_KEY }}
      - if: always()
        uses: actions/upload-artifact@v4
        with: { name: testsy-results, path: .testsy/results }
```

`report.md` is written for a pull-request comment; `junit.xml` for test summaries.
