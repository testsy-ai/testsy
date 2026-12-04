# Changelog

## Unreleased

- Mobile test files: `import { test, expect } from '@testsy-ai/mobile'` and `npx testsy run`. A test gets `app`,
  `screen` (getByTestId / getByRole / getByText / getByLabel locators that wait, tap, fill, swipe and read), `device`
  (back, keyboard, appearance, rotation, permissions, links), `agent.act` / `agent.assert`, and the web package's
  `expect`. The device and the app come from `app` in `testsy.config.ts`. An `agent.act` is recorded on its first pass
  and replayed with no model call. If a replay does not reach its goal, the model takes over from that screen instead
  of failing the step. `expect.poll` for values that settle.
- Mobile engine fixes from e2e's mobile benchmark (now 20/20 on every way of running; see docs/benchmark.md):
  - the on-screen keyboard is tracked after a field is touched, so a scroll never starts on its keys;
  - a tap a React Native list drops while the keyboard is up is made again;
  - `scrollTo` matches only inside the named list, never the screen's instructions about the row;
  - a numbered list is steered by its row numbers, with flings while the row is far;
  - a modal's own button is no longer taken as covered;
  - `agent.act` answers common actions in short forms (a third of the output tokens);
  - a test that times out stops its step and counts its calls.
- `@testsy-ai/mobile` (packages/mobile): plain-language tests on a local Android Emulator (Windows, macOS, Linux; adb
  only) or iPhone Simulator (macOS). `testsy-mobile doctor` says what the computer has; `testsy-mobile run` runs a
  request, with each check proven by the screen it was decided on. CI runs it on a real Android Emulator on Linux and
  checks it on Windows.
- `@testsy-ai/testsy/engine-kit`: what a device engine shares with the web engine (credentials, services, the report,
  redaction, and the model chosen as for a web run).
- `testsy explore --format e2e` writes the passed run as a test for e2e: exact steps on its `screen` locators, steps
  they cannot express as `agent.act`, checks as `agent.assert`.
- Export: a check is written as an `expect` only on an element that shows the line (not one a sentence merely names),
  and a plan's reading steps ("Read the required date") are no longer exported as asserts.
- README: what Testsy is for, and docs/benchmark.md (e2e's web benchmark, side by side).
- Choose the model with `model: 'provider/model'` in the config, `--model`, or `TESTSY_MODEL`: `openai`, `anthropic`,
  `openrouter`, `ollama`, `compatible`. `doctor` shows the model, its key and whether the dollar cap applies.
- `anthropic/…` models use Anthropic's Messages API with prompt caching (tools, instructions and history are read
  from the cache after the first call), and the dollar cap applies to them.
- The tool-calling client steps down when a provider refuses part of a JSON schema, instead of failing the run.
- `agent.act` runs on the engine's own actor (vision, gestures, dialogs, tabs, files) in a lean act mode: each turn
  answers with a short note and the next action, the step checks the page once before it reports its goal reached,
  and a step that wants to give up before it has seen the page gets one look first. Recorded as a warm lock and
  replayed with no model call.
- `agent.act` costs less: a step keeps one system prompt and a transcript that only grows, so each turn reads the earlier
  turns from the provider's prompt cache; within a page the observation is sent as what changed, and each receipt as
  its outcome. A finish quotes the text on the page that shows each part of the goal done; when the quotes are
  there (and the end state is new), no extra check call is made. A recording replays what the step did, with no model
  call to make it. On e2e's web benchmark a cold run went from $0.147 to about $0.08 and a replay from $0.056 to $0.03.
- `agent.act` params: a password from `credential(name)` passed as a param is typed without reaching the model or any
  file; every other param reaches the step as a value to use.
- `agent.assert` splits the claim into conditions (counts, sums, orders, ranges) and decides from them.
- The engine finds an element the page rebuilt between seeing it and acting on it; answers a dialog the page opens
  moments after an act as that act said; uploads a file the run downloaded (`file: 'd0'`); and scrolls to a fraction
  of a long or windowed list (`to`), saying where it landed.

## 0.1.0 (unreleased)

First public release.

- Test files (`tests/*.testsy.ts`): Playwright steps and auto-waiting `expect`, plus `agent.act`, `agent.assert`,
  `agent.extract` and `agent.waitFor`; `agent.act` recorded on its first passing run and replayed with no model call;
  written steps healed by the agent when they stop working.
- `testsy explore`: a test from plain words, run by the full engine with a verdict per check, exported as a test file
  (or a plain Playwright spec).
- `testsy run`, `list`, `init`, `doctor`, `guide`, `cache`; reporters list, dot, json, junit, markdown; exit codes.
- The engine as a library (`run`) and the one-off `testsy test` command.
