# Good first issues

Small, self-contained tasks for a first contribution. Each one is an open
issue in [kxmskx/ringi-gate](https://github.com/kxmskx/ringi-gate/issues) and
was checked against the code when this list was written. Line numbers drift,
so search for the function or test name instead. Comment on the issue before
you start, so two people don't pick the same one. Items marked **Taken** are
already assigned. General rules are in [CONTRIBUTING.md](../CONTRIBUTING.md).

Items marked **Needs a decision before code** need a quick agreement in the
issue first.

## Package installation test under WSL

Issue: [#59](https://github.com/kxmskx/ringi-gate/issues/59).

**Needs WSL to verify.**

Under WSL the test `package installation: the packed tarball installs offline and ringi runs from node_modules …` in `scripts/ringi-package.test.mjs` reads a truncated JSON line and fails on an unmodified `main`, while it passes on CI. A likely place to start is the stand-in `codex` in that test whose change to the runner in `node_modules` must stop the run with `RUNNER_MODIFIED`: it exits without reading its standard input; no fail-closed check may be loosened, and the issue asks for the output of `npm test` under WSL before and after the change.

## A lone `\r` as a line ending in task files

Issue: [#60](https://github.com/kxmskx/ringi-gate/issues/60).

`markdownLines` in `scripts/agent-review-loop-lib.mjs` splits a task file on `\r?\n`, so a file with a lone `\r` as its line ending is read as one line and a heading or code fence after it is not recognised. A lone `\r` should end a line, as in CommonMark, for headings and fences alike; one test with a task file using `\r` line endings is enough, with no new STOP code and no change to the contract.
