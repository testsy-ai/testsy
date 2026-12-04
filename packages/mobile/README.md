# @testsy-ai/mobile

**Tests for mobile apps written like web tests, run on the emulator or simulator on your own computer.**

```ts
import { test, expect } from '@testsy-ai/mobile';

test('log in', async ({ app, screen, agent, credential }) => {
  await app.open();
  await screen.getByText('Login Form').tap();
  const account = credential('demo');
  await agent.act('log in with the given username and password', {
    params: { username: account.username, password: account.password },
  });
  await expect(screen.getByTestId('success-message')).toHaveText('Logged in successfully');
});
```

`npx testsy run` runs it against the app named in your config. The exact steps (`screen`, `device`, `expect`) need no
model. An `agent.act` step works through the app from the screen the test is on. It finishes by quoting the text on the
screen that shows its goal done; when it can't, an independent check confirms the goal from the screenshots. The first
pass is recorded, and later runs replay it without the model.

| Platform | Runs on | Needs |
| --- | --- | --- |
| Android | Windows, macOS, Linux | the Android SDK (adb, an emulator or a plugged-in phone) |
| iOS | macOS | Xcode with an iPhone Simulator, and [AXe](https://github.com/cameroncooke/AXe) |

Android doesn't need a Mac: the engine talks to the device through adb only. iOS works on a Mac but has had less
testing here. On Windows or Linux, an iOS app needs a cloud phone (the hosted service).

## Quick start (Android)

You need Node.js 22.14 or later, the Android SDK, and an OpenAI API key (or another model: see below).

```sh
npm install -D @testsy-ai/testsy @testsy-ai/mobile
npx testsy-mobile doctor
```

The mobile engine uses the web package's runner, model clients and report, so you need both packages. `doctor` lists
what it found: adb, the emulator and its virtual devices (AVDs), and the optional tools.

`testsy.config.ts`:

```ts
import { defineConfig } from '@testsy-ai/testsy';

export default defineConfig({
  app: {
    platform: 'android',
    id: 'com.example.shop', // the package name (iOS: the bundle id)
    build: 'app/build/outputs/apk/debug/app-debug.apk', // installed before the first test (optional)
    device: 'Medium_Phone_API_35', // an AVD to start, or a running emulator's serial (default: the one running)
  },
});
```

Then put tests in `tests/*.testsy.ts` and run them:

```sh
export OPENAI_API_KEY=sk-...
npx testsy run
```

Each test gets a folder under `.testsy/results`. It holds `trace.md`, the screenshot at a failure, and every agent
step's own run: its screens, its report and what the model was sent. Commit `.testsy/cache` so CI replays the recorded
steps.

## Writing tests

Each test receives these:

- `app`: `open()` (a fresh start of the app, with its data kept), `restart()`, `clearState()` (data cleared), `close()`.
- `screen`: `getByTestId`, `getByRole`, `getByText`, `getByLabel`.
  - A locator finds its element on the screen as it is when used, waits for it, and must match exactly one element.
    `.first()`, `.last()`, `.nth(i)` and `.filter({ hasText })` pick one.
  - Actions: `tap`, `longPress`, `doubleTap`, `fill`, `clear`, `press('Enter')`, `swipe`, `scrollIntoView`.
  - Reads: `textContent`, `inputValue`, `isVisible`, `isChecked`, `isEnabled`, `count`.
  - A target under the on-screen keyboard is tapped after the keyboard is closed.
  - Test ids are iOS accessibility identifiers and Android resource ids (with or without the package), as set by React
    Native's `testID`, Compose's `testTag` and Flutter's `Semantics(identifier:)`.
- `device`: `back`, `home`, `hideKeyboard`, `pressKey`, `setAppearance('dark')`, `rotate`, `setPermission`,
  `openLink`, `installApp`, `screenshot`. These make no model call.
- `agent`: `act(goal, { params, maxSteps })` and `assert(claim)`. If you pass a password from `credential(name)` as a
  param, it is typed from the saved account and never reaches the model.
- `expect`: the web package's matchers on locators (`toBeVisible`, `toBeHidden`, `toHaveText`, `toContainText`,
  `toHaveValue`, `toHaveCount`, …) and on values, and `expect.poll`.
- `credential`, `params`, `unique`, `step` and `platform`, the same as in web tests.

You can also write a test in plain words and the engine runs all of it: it opens the app fresh, plans the test into
checks, works through them, and confirms each check from the screens.

```ts
test('checkout', 'Add Product A to the cart twice and check the cart shows 2 units and a $20.00 subtotal');
```

## Models

You choose the model the same way as for a web test: `model` in the config, `--model`, or `TESTSY_MODEL`. The options
are `anthropic/claude-haiku-5-5` with `ANTHROPIC_API_KEY`, `openrouter/...`, `ollama/...`, or any OpenAI-compatible API.
A test has a dollar cap (`maxCostUsd`) and a model-call cap. So far, mobile tests have only been measured with the
default model.

## Benchmark

Measured on e2e's open mobile benchmark: 20 tests on an Android 15 emulator, run the same way and with the same model
for both, December 2026.

| Run | e2e | Testsy |
|---|---|---|
| Cold (twice) | 20/20 · ~365 s · $0.020–0.021 | 20/20 · ~460 s · $0.022–0.023 |
| Replay | 20/20 · 332 s · 54 model calls · $0.009 | 20/20 · 348 s · 16 model calls · $0.006 |

Both get every test right. A fresh run costs about the same; e2e is about 1.3× faster. On replay, Testsy needs a third
of the model calls. The setup, every way of running and the caveats are in
[docs/benchmark.md](https://github.com/testsy-ai/testsy/blob/main/docs/benchmark.md#mobile).

## The engine's own command

`testsy-mobile` runs one request file directly, without a test file:

```
testsy-mobile doctor                              what this computer has for Android and iOS
testsy-mobile run --request <file> [--out <dir>] [--adapter adb|maestro|axe]
testsy-mobile report --run <dir>                  rebuild report.json / report.html from a run
testsy-mobile render --run <dir>                  the review video and touch overlay of a run
testsy-mobile compile-lock --cold <run dir>       a passed run as a replay lock
testsy-mobile conformance --request <file> --adapters adb,maestro
```

A request with `script` steps (tap, type, swipe, check) runs those steps exactly, with no model at all. `adapter` sets
how the engine reads and drives the screen. `adb` needs nothing beyond the SDK and is the default for test files.
`maestro` uses [Maestro](https://maestro.dev) and needs Java.

## What is not here

The hosted service adds the parts that need servers: a device pool with a fresh phone for every run, slim iPhone
Simulators, cloud phones for iOS from any OS, traffic from other countries, and a live view of the run.

## License

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
