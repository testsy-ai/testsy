# Contributing

Thank you for helping. A few rules keep the project easy to work on, for people and for agents.

- **Open an issue before a feature.** Say what you want to test that you cannot today. A pull request for a feature
  nobody agreed on may be closed.
- **A bug report needs a reproduction**: the request (or the command), what you expected, and the run's `result.json`.
  Remove anything private first; run output contains the pages the test visited.
- **One change per pull request**, with a test that fails without it. `npm run check` must pass.
- **Read [AGENTS.md](AGENTS.md)**: the layout and the rules (the core does not import the browser side; files stay
  under 500 lines; prompts are behaviour).
- **No live model in CI.** Tests run the engine with a scripted model. If your change affects what the model is asked
  or how its answers are read, say in the pull request how you measured it.

Pull requests are licensed under Apache-2.0, the project's license; no contributor agreement is needed.
