# Releasing

1. `npm run check` passes on `main`, and CI is green.
2. Move the `Unreleased` notes in `CHANGELOG.md` under the new version, and set `version` in `package.json`.
3. Commit, then tag and push: `git tag v0.1.1 && git push origin main v0.1.1`.
4. The `release` workflow runs the checks again, publishes to npm with provenance, and creates the GitHub release.

Publishing uses npm trusted publishing: on npmjs.com the `@testsy-ai/testsy` package trusts this repository's `release.yml`, so
no npm token is stored in the repository. A version already on npm is not published again; the workflow still creates
the GitHub release.

Behaviour that is not covered by the tests (prompts, the model's answers) is checked with live runs before a release:
`npx testsy explore` and `npx testsy run` on `examples/todomvc` at Standard rates (a few cents).
