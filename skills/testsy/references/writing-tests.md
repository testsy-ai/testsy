# Writing tests

```ts
import { test } from '@testsy-ai/testsy';

test('checkout adds shipping', { tag: '@smoke' }, async ({ page, agent, expect, credential, unique }) => {
  await page.goto('/');
  await agent.act('add the blue desk to the cart and open the cart');
  await expect(page.getByTestId('total')).toHaveText('$54.00');
  await agent.assert('the total is the desk price plus $9 shipping');
});
```

## Tests in plain words

```ts
test('checkout adds shipping', 'Add the blue desk to the cart, open the cart, and check the total is its price plus $9 shipping', { url: '/shop' });
```

The engine runs it as `explore` does: it plans a checklist from the words, works through the app, and an independent
verifier decides each check with proof. The first passing run is compiled into a warm recording
(`.testsy/cache/<test>/warm-lock.json`); later runs replay it and ask the model only where the page differs. If the
replay cannot finish, the test is completed cold and recorded again; a test whose replays keep failing stays cold.
Use this when the words are the test you want to keep; use `explore` when you want code you can edit.

## What a test receives

| Name | What |
| --- | --- |
| `page`, `context` | Playwright's page and browser context, opened at `baseURL`. Every Playwright call works. |
| `expect` | Exact checks that wait: `toBeVisible`, `toBeHidden`, `toHaveText`, `toContainText`, `toHaveValue`, `toHaveCount`, `toBeChecked`, `toBeEnabled`, `toBeDisabled`, `toHaveAttribute`; on `page`: `toHaveURL` (a string starting with `/` matches the path), `toHaveTitle`; on values: `toBe`, `toEqual`, `toContain`, `toMatch`, `toBeTruthy`, comparisons. `.not` inverts. |
| `agent.act(goal)` | The engine's actor reaches the goal on the test's own page: it reads the page as structured text, looks at a screenshot when the text is not enough (canvas, images, cross-origin frames), and clicks, types, drags, scrolls, answers dialogs, switches tabs and uploads or downloads files. Before it reports the goal reached it checks the page once. The step is recorded in `.testsy/cache/` once the test passes; later runs replay it with no model call. If the page changed, the replay heals from where it stopped and the new path is recorded; with `--strict-cache` (CI) it fails with `REPLAY_STALE` instead. |
| `agent.act(goal, { params })` | Values that change per run (`unique()` emails, dates) go in `params`. Named in the goal as `{name}` (`agent.act('sign up as {email}', { params: { email: unique('u') + '@example.com' } })`), the recording keeps `{{email}}` and replays with the next run's value; params the goal does not name reach the step as values to use. A password from `credential(name)` passed as a param (`{ email: account.username, password: account.password }`) is typed without reaching the model or any file. |
| `agent.act(goal, async () => { ... })` | Your exact steps run first; only if they throw does the agent reach the goal instead (reported as `healed`). This is what `explore` writes. |
| `agent.assert(claim)` | Decided from a screenshot and the page's text; the screenshot is kept as the proof. `failed` and `blocked` fail the test. |
| `agent.extract(what, zodSchema?)` | Reads a value (a string, or what the schema describes). |
| `agent.waitFor(claim, { timeout })` | Repeats an assert until it holds (default 30 s). |
| `step(name, fn)` | Names a part of the test in the report. |
| `credential(name)` | `{ username, password }` from `QA_CREDENTIALS_FILE`, redacted from all output. Give it to a step as `agent.act(goal, { credential: name })`, or pass its password in `params`. |
| `unique(prefix)` | A value unique to this run. |
| `params` | `test(name, { params: { … } }, fn)`. |

`test.describe(title, options?, fn)`, `test.only`, `test.skip`; options: `tag`, `params`, `timeout`, `retries`,
`device`, `maxCostUsd`, `maxModelCalls`.

## Good goals and claims

- A goal says what to reach, not how: "sign in as the admin", "add the blue desk to the cart".
- A claim says what must be true, with the values: "the cart shows 2 items and a total of $54.00".
- Prefer an exact `expect` when the value is fixed; use `agent.assert` for what needs reading or judgment.
