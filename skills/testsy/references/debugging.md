# Debugging a failed test

1. Read the failure line: its code says what kind of failure it is.
2. Open `.testsy/results/<file>/<test>/trace.md`: the error, every agent step with how it ran and why it failed, the
   aria snapshot of the page at failure, and `failure.png`. Proof screenshots of agent asserts are linked there.
3. Decide whether the app or the test is wrong.

| Code | Usual cause | Fix |
| --- | --- | --- |
| `EXPECT_FAILED` | The page shows another value | The app is wrong, or the expected value changed |
| `ASSERT_FAILED` | The agent saw the claim is false; its reason says what it saw | Same as above; read the proof screenshot |
| `ASSERT_BLOCKED` | The page could not show it (error page, sign-in wall, still loading) | Add the missing step, or `agent.waitFor` |
| `ACT_FAILED` | The agent could not reach the goal | Make the goal more precise, or check the app allows it |
| `REPLAY_STALE` | `--strict-cache` and the recording is missing or no longer matches | Run once without `--strict-cache` and commit the cache |
| `ACTION_TIMEOUT` | A Playwright locator found nothing | Fix the locator, or wrap the steps in `agent.act(goal, ...)` |
| `TEST_TIMEOUT` | The test ran past `timeout` | Raise it, or find the step that hangs in trace.md |
| `APP_UNREACHABLE` | `baseURL` does not answer | Start the app |
| `MODEL_NOT_CONFIGURED` | No model key | See `npx testsy guide models` |
| `BUDGET_EXCEEDED` | The test hit `maxCostUsd` or `maxModelCalls` | Raise the cap, or split the test |

Rerun only what failed: `npx testsy run --last-failed`. Watch it: `--headed`.
