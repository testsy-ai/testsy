# Requests

A request is a JSON object; only `url` and `scenario` are required. The full schema is `schema/request.schema.json`
(`npm run schemas` regenerates it from `src/engine/request.ts`).

```json
{
  "url": "https://shop.example.com",
  "scenario": "Add the blue desk to the cart, open the cart, and check the total is the desk's price plus $9 shipping",
  "device": "mobile",
  "maxCostUsd": 0.5
}
```

| Field | Default | Meaning |
| --- | --- | --- |
| `url` | required | Where the run starts (http or https). |
| `scenario` | required | What to test, in plain words. Say what should be true, not only what to click. |
| `maxCostUsd` | `1` | The run's dollar cap (up to 5). |
| `maxModelCalls` | `200` | The run's model-call cap. |
| `maxActions` | `120` | The run's browser-action cap. |
| `timeoutMs` | `1200000` | The run's time cap (20 minutes). |
| `device` | `desktop` | `desktop`, `tablet`, `mobile`, or `{ "width", "height", "touch", "mobile" }`. |
| `recordVideo` | `true` | Record a video of the run (needs ffmpeg). |
| `screenshotPolicy` | `on-demand` | `always` sends a screenshot with every observation. |
| `vision` | `auto` | `always`, `auto` or `never`: when the controller is shown the screen. |
| `uploads` | `[]` | Files the test may upload, by path. |
| `credentials` | `[]` | Sign-in accounts by `name` and `username`; see below. |
| `jsErrors` | `report` | `fail` fails the run on any error from the site's own scripts. |
| `trackers` | `block` | `allow` lets analytics and ad scripts load. |
| `actors` | `[]` | Extra people in the test (`name`, `role`, `startUrl`), each in their own tab or browser context. |

## Credentials

The request names accounts; the passwords never go in it. Put them in a JSON file outside the repository and point
`QA_CREDENTIALS_FILE` at it:

```json
[{ "name": "admin", "username": "admin@example.com", "password": "…" }]
```

The controller sees the name and username only and types the password with the `fill_credential` action; every
password is redacted from what the run writes and sends to the model.
