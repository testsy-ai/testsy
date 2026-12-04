# Explore: a test from plain words

```sh
npx testsy explore /todomvc "Add the todos Buy milk and Walk the dog, mark Buy milk done, and check the Active filter shows only Walk the dog with 1 item left"
```

1. The full engine runs it: it plans a checklist from the words, works through the app in a real browser, and an
   independent verifier decides each check from the evidence (value and screen crop). The verdict per check and
   `report.html` are printed.
2. If it passed, the steps that mattered are compiled (one small model call) and exported to
   `tests/<name>.testsy.ts`:
   - each part of the plan becomes `agent.act(goal, async () => { exact Playwright steps })`; the agent takes over
     only if those steps stop working;
   - each value the run read becomes `expect(locator).toContainText(value)`;
   - each check becomes `agent.assert(check)`, which keeps its screenshot as proof.
   Steps Playwright code cannot express well (drags on a canvas, gestures) become `agent.act(goal)` alone.
   Exploration the run did on the way is left out: clicks it saw do nothing, and toggles it undid.
3. The exported test (the default Testsy format) is run twice on its own. "Checked" means it passed both times on its exact steps; otherwise the
   output says which step healed or failed, so you can fix the file before committing it (`--no-verify` skips this).
4. Run it from then on with `npx testsy run`.

Options: `--name`, `--file <path>`, `--force` (replace an existing file), `--format playwright` (a plain
`@playwright/test` spec: no agent, no model, checks as comments), `--format e2e` (a `.e2e.ts` test for
[e2e](https://github.com/tester-army/e2e): exact steps on its `screen` locators, a step they cannot express as
`agent.act`, checks as `agent.assert`; run it with `npx e2e run`), `--no-export` (report only), `--no-verify`,
`--from <run dir>` (export a past run again), `--headed`.

A run that does not pass exports nothing: fix the app, or say more precisely what to test. An explore run costs a few
cents with the default model; the cap is `maxCostUsd` (default $1).

Review the exported file like code: rename values that should differ per run to `unique()`, delete steps you do not
want, add exact checks.
