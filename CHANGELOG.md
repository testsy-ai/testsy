# Changelog

## 0.1.0 (unreleased)

First public release.

- Test files (`tests/*.testsy.ts`): Playwright steps and auto-waiting `expect`, plus `agent.act`, `agent.assert`,
  `agent.extract` and `agent.waitFor`; `agent.act` recorded on its first passing run and replayed with no model call;
  written steps healed by the agent when they stop working.
- `testsy explore`: a test from plain words, run by the full engine with a verdict per check, exported as a test file
  (or a plain Playwright spec).
- `testsy run`, `list`, `init`, `doctor`, `guide`, `cache`; reporters list, dot, json, junit, markdown; exit codes.
- The engine as a library (`run`) and the one-off `testsy test` command.
