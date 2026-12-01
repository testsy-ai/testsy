# Releasing

1. `npm run check` passes on `main`, and CI is green.
2. Move the `Unreleased` notes in `CHANGELOG.md` under the new version, and set `version` in `package.json`.
3. Commit, then tag and push: `git tag v0.1.0 && git push origin main v0.1.0`.
4. The `release` workflow runs the checks again, publishes to npm with provenance, and creates the GitHub release.

The workflow needs the `NPM_TOKEN` repository secret: an npm automation token with publish rights on `testsy`.

Behaviour that is not covered by the tests (prompts, the model's answers) is checked with live runs before a release:
`npx testsy explore` and `npx testsy run` on `examples/todomvc` at Standard rates (a few cents).
