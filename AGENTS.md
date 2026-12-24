# Instructions for agents

The rules of this repository are in [CONTRIBUTING.md](CONTRIBUTING.md); read it
before a change. The most important ones:

- One topic per change, and one writer at a time.
- Fail closed: reject unknown or malformed input with a stable stop code. No
  silent fallback, no retry that hides a failure
  ([rules](CONTRIBUTING.md#fail-closed-rules-for-changes)).
- A change of behavior comes with a test that fails without it. Never loosen,
  skip or remove a check or a test to get a green run.
- Run `npm test` and `npm run test:examples`. Tests never start a real agent
  CLI and never write outside temporary directories.
- The README and `docs/` describe only what the code does.
- Only `node:` modules at runtime, and no new dependencies.
- Synthetic data only: no secrets, real names or local paths.
- Leave your change uncommitted and unstaged. Commit, push or publish only when
  the user asks for it.
