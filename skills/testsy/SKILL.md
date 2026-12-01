---
name: testsy
description: Write, explore, run and fix end-to-end tests of a web app with Testsy. Use after changing a user-facing flow, to check a bug is fixed, to turn a plain-language test into a test file, or when a testsy test fails.
---

# Testsy

Testsy tests a web app in a real browser. A test is a `tests/*.testsy.ts` file in the repo: exact Playwright steps
(`page`, `expect`, no model) plus `agent` steps for what needs judgment (`agent.act`, `agent.assert`, `agent.extract`,
`agent.waitFor`). `testsy explore` writes such a file for you from plain words, after running it for real.

Load only the reference that matches the job (`npx testsy guide <topic>` prints it):

| Job | Topic |
| --- | --- |
| Set up a project, choose a model | `setup`, `models` |
| Write or edit a test file | `writing-tests` |
| Turn a plain-language test into a file | `explore` |
| Run tests, read results | `running` |
| Run in CI without paying for every step | `ci` |
| A test failed | `debugging` |

## Rules

- One behaviour per test: arrange, act, then check everything at the end.
- Pair each agent step with an exact check where one exists (`expect(...).toHaveText(...)`): an agent can reach a goal
  the wrong way, an exact check cannot pass the wrong way.
- Never put a password in a test or a goal. Use `credential('name')` with `QA_CREDENTIALS_FILE`.
- Values that differ per run (an email to sign up with): `unique('signup')`, so recordings still replay.
- A failure has a code (`EXPECT_FAILED`, `ASSERT_FAILED`, `REPLAY_STALE`…) and a `trace.md`: read it before changing
  the test. Change the app when the app is wrong; change the test only when the test is wrong.
- Model calls cost money. Do not rerun in a loop without changing something.
