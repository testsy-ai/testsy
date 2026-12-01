# Output

A run writes everything to its output directory.

## result.json

| Field | Meaning |
| --- | --- |
| `status` | `passed` or `failed`. The command exits 0 only for `passed`. |
| `category` | Why: `accepted` (passed); `assertion_failure` (the site did not do what the test expects); `evidence_failure` (the run could not prove a check either way); `blocked_by_site` (a captcha, a wall, a sign-in it could not pass); `tester_limitation` (Testsy could not do a step the site allows); `stalled` (no progress); `engine_failure` (Testsy broke); warm runs add `ui_change_failure`, `intermittent_mismatch` and `lock_stale`. |
| `audit.checks` | One verdict per check: `verified`, `mismatch` (the page shows something else), `missing` (no proof found) or `agent_error`, with the reason and the captures it rests on. |
| `audit.coverageGaps` | Checks in the plan that got no verdict. |
| `contract` | The plan: the checks and what counts as proof for each. |
| `usage` | Model calls, tokens and cost, per purpose. |
| `captures` | Values read from the page, each with its screen crop. |
| `error` | What went wrong, for an engine failure. |

## Other files

- `report.html`, `report.json`: the result for people: steps to reproduce, a screenshot per step, the checks.
- `decisions.json`, `observations.json`, `events.json`: what the controller saw and chose, turn by turn.
- `checks.json`, `audits.json`, `verdict.json`: the verifier's work.
- `input/`, `response/`: every model call, redacted.
- `video/`: the run's video.
- `warm-lock.json` (from `testsy prepare`): the steps of a passed run, to replay.

Output contains the pages the run visited. Treat it like the site's data.
