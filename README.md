# Testsy

End-to-end tests for web apps that you can write in plain words, keep as code, and run in CI.

```sh
npx @testsy-ai/testsy explore https://shop.example.com "Add the blue desk to the cart and check the total is its price plus $9 shipping"
```

Testsy runs that for real: an agent plans a checklist from your words, works through the app in Chromium, and an
independent verifier decides each check from the value and the screen crop it read. When it passes, Testsy writes it
down as a test file in your repo:

```ts
import { test } from '@testsy-ai/testsy';

test('add the blue desk to the cart', async ({ page, agent, expect }) => {
  await page.goto('/');

  await agent.act('Add the blue desk to the cart and open the cart.', async () => {
    await page.getByRole('button', { name: 'Add blue desk to cart' }).click();
    await page.getByRole('link', { name: 'Cart' }).click();
  });
  await expect(page.getByTestId('cart-total')).toContainText('$54.00');
  await agent.assert('The total is the desk price plus $9 shipping.');
});
```

`npx testsy run` runs it. Exact steps cost nothing. If the page changes and they stop working, the agent reaches the
goal instead and the run says it healed. Agent steps you write yourself (`agent.act('sign in as the admin')`) are
recorded on their first passing run and replayed with no model call after that, so CI stays fast and cheap. Every
`agent.assert` keeps its screenshot as proof.

## Quick start

Needs Node.js 22.14 or later and an OpenAI API key (tests with only exact steps need none).

```sh
npm install -D @testsy-ai/testsy
npx playwright install chromium
npx testsy init --url http://localhost:3000
export OPENAI_API_KEY=sk-...
npx testsy doctor
npx testsy explore / "what to test, in plain words"
npx testsy run
```

Or paste this into your coding agent: *"Set up Testsy in this repo with `npx testsy init`, read `npx testsy guide`,
then write tests for the main user flows."*

## Writing tests

A test is a `tests/*.testsy.ts` file. Mix the two kinds of step:

| Step | Model call | Use for |
| --- | --- | --- |
| `page.*`, `expect(...)` | Never | Anything you can point at: Playwright locators and auto-waiting checks |
| `agent.act(goal)` | Once, then replayed from `.testsy/cache/` | Reaching a goal without writing the clicks |
| `agent.act(goal, () => { … })` | Only if your steps fail | Exact steps with the agent as a fallback (what `explore` writes) |
| `agent.assert(claim)`, `agent.waitFor(claim)` | Every run | Checks that need reading or judgment, with a screenshot as proof |
| `agent.extract(what)` | Every run | Reading a value to use later |

Or keep the test in plain words and let the engine run it, warm after its first pass:

```ts
test('checkout adds shipping', 'Add the blue desk to the cart and check the total is its price plus $9 shipping');
```

Full reference: [writing tests](skills/testsy/references/writing-tests.md).

## Commands

| Command | What it does |
| --- | --- |
| `testsy init` | Config, an example test, the agent skill, a line in `AGENTS.md` |
| `testsy explore <url> "<words>"` | Runs a test from plain words with the full engine; exports the passed run as a test file (`--format playwright` for a plain Playwright spec) |
| `testsy run [files]` | Runs tests: `--grep`, `--tag`, `--headed`, `--workers`, `--retries`, `--reporter list,dot,json,junit,markdown`, `--strict-cache`, `--no-heal`, `--last-failed` |
| `testsy list` | The tests a run would run |
| `testsy doctor` | Checks Node, the browser, ffmpeg, the model, the config, the tests and the app, without running anything |
| `testsy guide [topic]` | The agent skill and its references, from the installed version |
| `testsy cache list\|clear` | Recorded agent steps |
| `testsy test <url> "<words>"` | One engine run with its report, no test file |

Exit codes: 0 passed, 1 a test failed, 2 config or credential error, 3 the app or the model provider failed, 4 Testsy
failed, 130 interrupted. [Running](skills/testsy/references/running.md) · [CI](skills/testsy/references/ci.md) ·
[Debugging](skills/testsy/references/debugging.md) · [Setup and config](skills/testsy/references/setup.md).

## Cost

Exact steps and replayed acts cost nothing. An `agent.assert` is one model call, a fraction of a cent with the default
model. An `explore` run, or the first run of a plain-words test, is a few cents; its warm replays cost less. Every test has a dollar cap and a call cap (`maxCostUsd`, `maxModelCalls`),
checked before each call, and each result reports what it spent.

## Models

The default is OpenAI's `gpt-6-luna` through `OPENAI_API_KEY`, the model Testsy is tuned on. To use another, name it
as `provider/model` in the config (or with `--model`, or `TESTSY_MODEL`):

```ts
export default defineConfig({ model: 'anthropic/claude-haiku-5-5' }); // ANTHROPIC_API_KEY
```

Providers: `openai`, `anthropic` (native, with prompt caching), `openrouter`, `ollama` and `compatible` (any
OpenAI-compatible API). `npx testsy doctor` shows the model a run will use and whether its key is set. Caching decides
most of what a run costs; see [docs/models.md](docs/models.md).

## The engine

`explore` and `testsy test` use the Testsy engine, which is also a library:

```ts
import { run } from '@testsy-ai/testsy';
const { result } = await run(
  { url: 'https://demo.playwright.dev/todomvc', scenario: 'Add the todo Buy milk and check the list shows it with 1 item left' },
  { out: `testsy-runs/${Date.now()}` }, // a new directory for each run
);
console.log(result.status, result.audit.checks);
```

It reaches the browser only through `WebSurface` and the model only through `Ask`, so either can be replaced. See
[docs/architecture.md](docs/architecture.md), [docs/requests.md](docs/requests.md) and [docs/output.md](docs/output.md).

## What leaves your machine

Testsy collects no telemetry. A run talks to the sites you test and to your model provider, nothing else: model calls
carry the page's text and screenshots, with typed passwords and known secrets redacted. Results, screenshots and
recordings stay in your project folders. `.testsy/cache/` holds the values agent steps typed, so put per-run values in
`params` and passwords in `QA_CREDENTIALS_FILE`, never in a test.

## Testsy cloud

Everything above runs on your machine with your model key. [Testsy cloud](https://testsy.dev) runs the same engine for
you and adds what a local run cannot: a live watch link, share links, run history, real inboxes and phone numbers for
email and SMS steps, phones and tablets, schedules and team access. See [docs/cloud.md](docs/cloud.md).

## Contributing

Issues and pull requests are welcome: read [CONTRIBUTING.md](CONTRIBUTING.md) and [AGENTS.md](AGENTS.md) first.
Security reports: [SECURITY.md](SECURITY.md).

## License

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
