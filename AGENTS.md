# Working on Testsy

## Layout

- `src/run.ts`: one test from request to result. Read it first: it is the outline of a run.
- `src/engine/`: the core. Planning (`planning.ts`), the control loop (`control-loop.ts`, its step stages in
  `steps.ts`), verification (`audit.ts`), warm replay (`warm-*.ts`), the result (`result.ts`). The state a run shares
  is in `context.ts`, as small interfaces; every function takes only the ones it uses.
- `src/engine/surface.ts`: `WebSurface`, the only way the core reaches the browser.
- `src/web/`: the browser side. `playwright-surface.ts` implements `WebSurface`; `actions/` holds one handler per
  browser action, in five family files; `browser/` holds the Playwright helpers.
- `src/model/`: the model side. `ask.ts` is the contract (`Ask`); `run-model.ts` the default OpenAI client;
  `tools-ask.ts` the client for any OpenAI-compatible provider.
- `src/protocol/`: what the planner and the controller are shown and may answer. `src/evidence/`: evidence and checks.
  `src/data/`: plain data shared by both sides. `src/warm/`, `src/files/`, `src/report/`, `src/services/`.
- `src/project/`: test files and their runner: `test`, `expect`, the `agent` steps and their replay cache, the config,
  reporters, `explore` and its export to code (`codegen.ts`), `init` and `doctor`.
- `src/cli/`: the `testsy` command.
- `packages/mobile/`: the mobile engine (`@testsy-ai/mobile`): Android Emulator and iPhone Simulator. It reaches the web
  engine only through `src/engine-kit.ts` (`@testsy-ai/testsy/engine-kit`), from its own `src/kit.ts`.

## Commands

- `npm run check`: format, lint, typecheck and tests. It must pass before a change is done.
- `npm run build && npm run check -w @testsy-ai/mobile`: the mobile package's typecheck and tests (it uses the built
  web package).
- `npm test`: tests only. They run the whole engine against local pages with a scripted model; no key, no spend.
- `npm run testsy -- test <url> "<what to test>"`: a real engine run (needs `OPENAI_API_KEY`; costs money).
- `npm run testsy -- explore <url> "<what to test>"`, `npm run testsy -- run`: the project commands, as a user runs
  them.
- `npm run schemas`: regenerate `schema/` after changing the request or warm-lock schema.

## Rules

- The core does not import the browser side, not even a type (`tests/shape.test.ts`). Need something from the page?
  Add a method to `WebSurface`, implement it in `src/web/playwright-surface.ts`.
- No file over 500 lines; every file opens with a comment saying what it is for.
- A new browser action is one handler in `src/web/actions/` and one entry in the action schema; a new kind of step is
  one stage in `src/engine/steps.ts`. Neither needs the loop changed.
- Prompts and schemas the model sees are behaviour. A change to them needs a measured run before and after, not only
  green tests.
- Never log a secret: model inputs and outputs pass through `src/common/redact.ts`.
- Tests use a scripted model (`ask` in `run`'s options, or in `runTests`'s for test files). A test that needs a live
  model or the network does not go in `tests/`.
- The user-facing guide is `skills/testsy/` (printed by `testsy guide`). A change to a command, a flag or a step updates
  the matching reference in the same change.

## Done means

`npm run check` passes, the change has a test that fails without it, and the comment at the top of each touched file
is still true.
