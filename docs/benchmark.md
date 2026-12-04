# Benchmarks: e2e's web and mobile benchmarks

- [Web](#web): 46 tests in a browser.
- [Mobile](#mobile): 20 tests on an Android Emulator.

## Web

[e2e](https://github.com/tester-army/e2e) ships an open benchmark app (`apps/web-benchmark`) with scenarios built to be
hard for AI test agents: shadow DOM, iframes, canvas-only and image-only controls, lists that rebuild every second,
virtualized tables, deferred dialogs, prompt injection in support tickets, and planted bugs a judgment must catch.
We ran Testsy and e2e on it side by side.

### Setup

- The app at e2e commit `931784e`, served locally.
- 46 tests per side:
  - 35 scenarios: one `agent.act` with the scenario's goal, then a deterministic check of its success message;
  - the login test (the account from the credentials store, its password passed as a param);
  - 10 judgment tests: an `agent.assert` must fail on the planted bug and pass on a healthy view.
- e2e 0.26.1 with its own test files where it has them and the same goals and checks where it does not; Testsy 0.1 with
  the same goals and checks.
- Both on OpenAI `gpt-6-luna`, Standard tier, 3 workers, one Mac mini.
- Four ways of running: cold twice (no cache), record (cache cleared, then recorded) and replay.

### Results (4 December 2026)

| Run | e2e | Testsy |
|---|---|---|
| Cold 1 | 40/46 · median 8.3 s · $0.042 | **45/46** · median 14.0 s · $0.084 |
| Cold 2 | 40/46 · median 7.7 s · $0.036 | **46/46** · median 13.9 s · $0.074 |
| Record | 39/46 · median 6.9 s · $0.037 | **42/46** · median 13.7 s · $0.076 |
| Replay | 41/46 · median 5.4 s · $0.024 | **46/46** · median 6.0 s · $0.033 |

Cost is the whole run of 46 tests, from the provider's token counts at its published prices.

- **Right answers:** Testsy is ahead in every way of running.
- **Cost and speed:** e2e is about twice as cheap and about 1.7× faster per test on a fresh run. On replay the two
  are close.

### Read this before quoting the numbers

- **Not a held-out test.** Testsy's engine was changed to fix the causes of its failures on this benchmark (elements
  the page rebuilds, deferred dialogs, uploading a downloaded file, windowed lists, a check before "done", cost of the
  conversation). Each fix is general, with its own test, but the benchmark was the one that found them.
- **One machine, one model, a few runs.** Single runs move by two or three tests either way.
- **Misses that remain:**
  - `onboarding-wizard` fails on both sides.
  - `overlay-trap` sometimes fails for Testsy on purpose: the only way past is "Accept cookies", and Testsy never accepts
    all cookies to get past a banner.
  - Single runs also missed `image-only-ui`, `native-dialogs`, `rich-text-editor` and `audit-log` once each.

### Where the cost goes

Most of a run's cost is input the provider has not cached before. An `agent.act` keeps one system prompt and a
conversation that only grows, so each turn reads the earlier ones from the prompt cache; within a page it sends only
what changed. A finish that quotes the text proving each part of its goal needs no extra check, and a recording needs no
model call. What is left is mostly screenshots on pages that need them (canvas, image-only, near-empty) and complete
page descriptions on a new page.

## Mobile

e2e also ships an open benchmark app for phones (`apps/mobile-benchmark`, an Expo app). Each of its scenarios isolates
one surface that is hard to automate: a merged or hidden accessibility tree, a native alert over a modal, a keyboard
covering the submit button, a virtualized list whose off-screen rows are not in the tree, a WebView, an OS permission
dialog, a debounced search, a sticky footer over the target. Its agentic suite runs 20 of them on Android. We ran
Testsy and e2e on it side by side.

### Setup

- The app at e2e commit `13115a1`, a release build on one Android 15 emulator (Pixel 7, arm64) with animations off.
  The app's data is cleared before each pass.
- 20 tests per side. e2e runs its own `tests-agent/scenarios.e2e.ts`. Testsy runs the same tests written for
  `@testsy-ai/mobile`: the scenario is opened from the app's list, one `agent.act` gets the same goal and step budget,
  then the same check of the success message is made. Where the scenario hides its tree on purpose, that check is made
  from a screenshot on both sides.
- e2e 0.26.1 with `@e2e-dev/mobile` 0.13.1; Testsy with `@testsy-ai/mobile` from this repo, installed from its packed
  tarball.
- Both on OpenAI `gpt-6-luna`, Standard tier, one worker, one Mac mini.
- Four ways of running: cold twice (no recordings), record (recordings cleared, then recorded) and replay.

### Results (4 December 2026)

| Run | e2e | Testsy |
|---|---|---|
| Cold 1 | 20/20 · median 13.8 s · 369 s · 118 calls · $0.021 | 20/20 · median 19.6 s · 451 s · 108 calls · $0.023 |
| Cold 2 | 20/20 · median 13.5 s · 360 s · 121 calls · $0.020 | 20/20 · median 19.3 s · 468 s · 106 calls · $0.022 |
| Record | 20/20 · median 13.4 s · 369 s · 117 calls · $0.021 | 20/20 · median 20.0 s · 505 s · 116 calls · $0.027 |
| Replay | 20/20 · median 9.0 s · 332 s · 54 calls · **$0.009** | 20/20 · median 15.0 s · 348 s · **16 calls** · **$0.006** |

Seconds are each test's own time, and the second figure is all 20 tests together. Cost is the whole run, worked out
the same way for both from the provider's token counts at its published prices ($0.10 per million uncached input
tokens, $0.01 cached, $0.50 output). e2e reports its tokens and cache share; its output tokens come from its report.

- **Right answers:** both get all 20 right in every way of running.
- **Cost:** about the same on a fresh run. On replay, Testsy makes 16 model calls to e2e's 54 and costs less.
- **Speed:** e2e is about 1.3× faster on a fresh run (about 365 s against 460 s for the 20 tests). On replay the
  totals are close.

### Read this before quoting the numbers

- **Not a held-out test.** Testsy's first cold run here passed 19 of 20 and cost $0.12 over 1,029 s. The engine was then
  changed to fix what this benchmark found:
  - a scroll started on the on-screen keyboard and typed into a field;
  - a tap that a React Native list drops while the keyboard is up;
  - a list that names its own target row in its header;
  - a 600-row list scrolled one screen at a time (now steered by the row numbers it shows);
  - a modal's own button taken for one covered by it;
  - replays that started before the screen had arrived.

  Each fix is general and has its own test, but this benchmark is what found them.
- **Android only, one emulator, a few runs.** iOS was not measured. Single runs move a few seconds per test either way.
- **Where Testsy is still slower or dearer:**
  - Each test spends about 3 s more outside its agent step: connecting to the device twice and opening the scenario.
  - Each step takes a screenshot that e2e does not.
  - Sequential Onboarding costs Testsy about four times what it costs e2e (15 calls).
  - A position tap read off a screenshot (Vision Only) is not replayed blind: the model finds the target again.
