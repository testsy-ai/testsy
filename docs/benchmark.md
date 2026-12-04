# Benchmark: e2e's web benchmark

[e2e](https://github.com/tester-army/e2e) ships an open benchmark app (`apps/web-benchmark`) with scenarios built to be
hard for AI test agents: shadow DOM, iframes, canvas-only and image-only controls, lists that rebuild every second,
virtualized tables, deferred dialogs, prompt injection in support tickets, and planted bugs a judgment must catch.
We ran Testsy and e2e on it side by side.

## Setup

- The app at e2e commit `931784e`, served locally.
- 46 tests per side:
  - 35 scenarios: one `agent.act` with the scenario's goal, then a deterministic check of its success message;
  - the login test (the account from the credentials store, its password passed as a param);
  - 10 judgment tests: an `agent.assert` must fail on the planted bug and pass on a healthy view.
- e2e 0.26.1 with its own test files where it has them and the same goals and checks where it does not; Testsy 0.1 with
  the same goals and checks.
- Both on OpenAI `gpt-6-luna`, Standard tier, 3 workers, one Mac mini.
- Four ways of running: cold twice (no cache), record (cache cleared, then recorded) and replay.

## Results (4 December 2026)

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

## Read this before quoting the numbers

- **Not a held-out test.** Testsy's engine was changed to fix the causes of its failures on this benchmark (elements
  the page rebuilds, deferred dialogs, uploading a downloaded file, windowed lists, a check before "done", cost of the
  conversation). Each fix is general, with its own test, but the benchmark was the one that found them.
- **One machine, one model, a few runs.** Single runs move by two or three tests either way.
- **Misses that remain:**
  - `onboarding-wizard` fails on both sides.
  - `overlay-trap` sometimes fails for Testsy on purpose: the only way past is "Accept cookies", and Testsy never accepts
    all cookies to get past a banner.
  - Single runs also missed `image-only-ui`, `native-dialogs`, `rich-text-editor` and `audit-log` once each.

## Where the cost goes

Most of a run's cost is input the provider has not cached before. An `agent.act` keeps one system prompt and a
conversation that only grows, so each turn reads the earlier ones from the prompt cache; within a page it sends only
what changed. A finish that quotes the text proving each part of its goal needs no extra check, and a recording needs no
model call. What is left is mostly screenshots on pages that need them (canvas, image-only, near-empty) and complete
page descriptions on a new page.
