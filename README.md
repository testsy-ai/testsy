# Testsy

**Describe a test. Testsy runs it, proves each check, and writes the code.**

```sh
npx @testsy-ai/testsy explore https://shop.example.com "Buy a gift card for friend@example.com and check the page says it was sent"
```

Testsy runs that for real in Chromium. It plans a checklist from your words, works through the app, and an independent
verifier decides each check from the value and the screen it read:

```
✓ purchase_gift_card: After the Buy gift card submission (a3), the page shows a success confirmation that the gift
  card was sent and says a $10.00 gift card is on its way.
✓ verify_sent_message: The confirmation is visibly rendered in s3 as "Gift card sent to friend@example.com". The
  browser reading in c0 agrees with the visible pixels.
Passed · report: .testsy/results/explore/gift-card-purchase/report.html
```

Every check links to its screenshot and the value it was decided on, in a report you can hand to someone. When the run
passes, Testsy writes it down as a test file in your repo:

```ts
import { test } from '@testsy-ai/testsy';

test('buy a gift card', async ({ page, agent, expect }) => {
  await page.goto('/gift-cards');

  await agent.act('Buy a gift card for friend@example.com.', async () => {
    await page.getByTestId('amount-10').click();
    await page.getByTestId('recipient-input').fill('friend@example.com');
    await page.getByRole('button', { name: 'Buy gift card' }).click();
  });
  await expect(page.getByTestId('success-message')).toContainText('Gift card sent to friend@example.com');
  await agent.assert('The page says the gift card was sent to friend@example.com.');
});
```

`npx testsy run` runs it. Exact steps cost nothing. If the page changes and they stop working, the agent reaches the
goal instead and the run says it healed. Every `agent.assert` keeps its screenshot as proof.

## Why Testsy

- **Plain words in, a verified run and code out.** You don't write the test first; you describe it, see it pass with
  proof, then keep the code. `--format playwright` writes a plain Playwright spec, and `--format e2e` a test for
  [e2e](https://github.com/tester-army/e2e) if that is what your repo runs.
- **Steps that check their own work.** Before an `agent.act` reports its goal reached, it shows the text on the page
  that proves each part, or looks again. `agent.assert` splits a claim into its conditions and works out counts, sums,
  orders and ranges instead of judging a sentence.
- **Pages other tools give up on.** Controls drawn on a canvas or shown as images, forms inside cross-origin frames,
  lists that rebuild every second, dialogs that open a moment after the click, very long windowed lists, and files: it
  opens what the site downloads (CSV, Excel, PDF, images) and can upload it again.
- **Any model, at a known cost.** OpenAI, Anthropic (with prompt caching), OpenRouter, Ollama or any OpenAI-compatible
  API, with a dollar cap per test. Agent steps are recorded on their first pass and replayed with no model call.

Measured on e2e's own open web benchmark (46 tests, the same model and settings for both, December 2026): Testsy got
45–46 of 46 right on a fresh run and 46 of 46 replayed; e2e got 40 and 41. e2e was about twice as cheap and faster per
test on a fresh run. Details in [docs/benchmark.md](docs/benchmark.md), which also has e2e's mobile benchmark.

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
| `testsy explore <url> "<words>"` | Runs a test from plain words with the full engine; exports the passed run as a test file (`--format playwright` for a plain Playwright spec, `--format e2e` for an e2e test) |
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

## Mobile apps

[`@testsy-ai/mobile`](packages/mobile) runs tests on the Android Emulator or iPhone Simulator on your own computer.
Android works on Windows, macOS or Linux (adb only, no Mac needed); iOS works on a Mac. Tests are written the same way
as web tests:

```ts
import { test, expect } from '@testsy-ai/mobile';

test('log in', async ({ app, screen, agent, credential }) => {
  await app.open();
  const account = credential('demo');
  await agent.act('log in with the given username and password', {
    params: { username: account.username, password: account.password },
  });
  await expect(screen.getByText('Welcome back')).toBeVisible();
});
```

On e2e's open mobile benchmark (20 tests on Android), both get every test right, a fresh run costs about the same, and
e2e is about 1.3× faster; on replay, Testsy needs a third of the model calls. See
[docs/benchmark.md](docs/benchmark.md#mobile).

## Testsy cloud

Everything above runs on your machine with your model key. [Testsy cloud](https://testsy.dev) runs the same engine for
you and adds what a local run cannot: a live watch link, share links, run history, real inboxes and phone numbers for
email and SMS steps, phones and tablets, schedules and team access. See [docs/cloud.md](docs/cloud.md).

## Contributing

Issues and pull requests are welcome: read [CONTRIBUTING.md](CONTRIBUTING.md) and [AGENTS.md](AGENTS.md) first.
Security reports: [SECURITY.md](SECURITY.md).

## License

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
