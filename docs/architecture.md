# Architecture

A run is one function, `run` in `src/run.ts`: parse the request, set the run up, plan, run the control loop, verify,
write the result and the report. Everything else is a part that function calls.

## The parts

| Part | Where | What it does |
| --- | --- | --- |
| Run state | `src/engine/context.ts` | `RunContext`: the run's state as 15 small interfaces (basics, model calls, files, observation, evidence, verdicts, warm replay, …). A function takes only the ones it reads. |
| Planning | `src/engine/planning.ts`, `src/protocol/` | Turns the request into a checklist of checks (the contract), each with what counts as proof. |
| Control loop | `src/engine/control-loop.ts`, `steps*.ts` | Observe the page, ask the controller for the next actions, perform them, record evidence. A turn is a list of step stages (`STEP_STAGES` in `steps.ts`); a stage returns `continue`, `break` or nothing. |
| Browser | `src/engine/surface.ts`, `src/web/` | `WebSurface` is the browser as the core sees it: observe, screenshot, perform an action, read a value, settle. `src/web/playwright-surface.ts` implements it with Playwright; `src/web/actions/` has a handler per action. |
| Model | `src/model/` | `Ask` is one model call: purpose, prompt, schema in; parsed answer out. `run-model.ts` is the default OpenAI client with budget checks; `tools-ask.ts` asks any OpenAI-compatible provider through tool calls. |
| Evidence and checks | `src/evidence/`, `src/engine/audit.ts` | Captures (a value and the screen crop it came from), and the verifier that decides each check from them, separately from the controller. |
| Warm replay | `src/warm/`, `src/engine/warm-*.ts` | A passed run compiles to a warm lock: its steps and their targets. The next run replays the lock and asks the model only where the page differs. |
| Report | `src/report/` | `report.json` and `report.html` from the result. |
| Test files | `src/project/` | `test`, `expect` and the `agent` steps (`act` with its replay cache, `assert`, `extract`, `waitFor`), the runner and reporters, `explore` and its export to code. Test files drive Playwright directly; `explore` runs the engine. |
| Command | `src/cli/` | The `testsy` command and the site policy (`auto`). |

## The boundaries

- The core (everything outside `src/web/`, `src/project/`, `src/cli/`, `src/run.ts` and `src/index.ts`) imports nothing
  from the browser side, not even a type. `tests/shape.test.ts` fails if it does.
- The core reaches the model only through `Ask`, which `run`'s options can replace (`ask`). Tests pass a scripted
  `Ask`, so they run the whole engine with no key and no network.
- No file is over 500 lines, and each opens with a comment saying what it is for.

## Adding things

- **A browser action**: a handler in `src/web/actions/`, an entry in the action schema in `src/protocol/`. The loop
  does not change.
- **A step stage**: a function in `steps-*.ts` and an entry in `STEP_STAGES`.
- **Another browser or a device**: a second implementation of `WebSurface`.
- **Another model provider**: an `Ask`. Most providers already work through `tools-ask.ts`.
