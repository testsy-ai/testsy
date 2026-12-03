# Setup

```sh
npm install -D @testsy-ai/testsy
npx playwright install chromium
npx testsy init --url http://localhost:3000
npx testsy doctor
```

`init` writes, keeping any file that already exists:

- `testsy.config.ts`: `baseURL` and the per-test dollar cap;
- `tests/example.testsy.ts`;
- `.claude/skills/testsy/SKILL.md` and one line in `AGENTS.md` (and `CLAUDE.md` if there is one) pointing agents here;
- `.testsy/results/` in `.gitignore`. Commit `.testsy/cache/`.

`doctor` checks Node.js 22.14+, Chromium, ffmpeg (only `explore` records video), the model, the config, the tests, and
that `baseURL` answers. It starts nothing and spends nothing. Exit 0 when the setup can run tests.

## Config (`testsy.config.ts`)

| Key                           | Default                                       | Meaning                                                                                    |
| ----------------------------- | --------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `baseURL`                     | none                                          | Where `page.goto('/x')` and `explore /x` point.                                            |
| `testDir`                     | `tests`                                       | Searched for `*.testsy.ts`.                                                                |
| `outputDir`                   | `.testsy/results`                             | Results; keep out of git.                                                                  |
| `cacheDir`                    | `.testsy/cache`                               | Recorded agent steps; commit.                                                              |
| `cache`                       | `read-write`, `read-only` when `CI` is set    | `off` never replays.                                                                       |
| `timeout`                     | `120000`                                      | Milliseconds per test.                                                                     |
| `expectTimeout`               | `5000`                                        | Milliseconds an `expect` waits.                                                            |
| `actionTimeout`               | `10000`                                       | Milliseconds a Playwright action waits for its element (page loads wait at least 30 s).    |
| `retries`                     | `0`, `1` when `CI` is set                     | Retries of a failed test.                                                                  |
| `workers`                     | `1`                                           | Tests run side by side.                                                                    |
| `heal`                        | `true`                                        | `false`: failing written or recorded steps fail the test instead of the agent taking over. |
| `headless`                    | `true`                                        | `false` shows the browser.                                                                 |
| `video`                       | `off`                                         | `on` or `retain-on-failure`.                                                               |
| `device`                      | `desktop`                                     | `tablet`, `mobile` or `{ width, height, touch, mobile }`.                                  |
| `maxCostUsd`, `maxModelCalls` | `0.5`, `60` per test (`1`, `200` per explore) | Caps checked before each model call.                                                       |
| `credentials`                 | none                                          | `[{ name, username }]` declared for explore; passwords from `QA_CREDENTIALS_FILE`.         |

An unknown key fails with the nearest valid name.
