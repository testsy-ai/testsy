# Security

Please report a vulnerability privately, through GitHub's **Report a vulnerability** button on the Security tab of
this repository, not in a public issue. We will acknowledge it within three working days.

Things to know when you run Testsy:

- A run drives a real browser through the pages you point it at, and the model sees what those pages show. Test sites
  you are allowed to test.
- Credentials for sign-in steps are given to the run by name and typed by the engine; they are redacted from
  everything the run writes and sends to the model. Report any place one leaks.
- Run output (screenshots, observations, video, model calls) contains the pages the run visited. Treat it like the
  site's data.
- Testsy sends no telemetry. Model calls go to the provider you configure and carry page text and screenshots;
  passwords from `QA_CREDENTIALS_FILE` are redacted from them and from everything written to disk.
- `.testsy/cache/` (meant to be committed) holds the values agent steps typed. Use `params` for per-run values and
  `credential()` for passwords.
