# `ringi sabotage`

```sh
ringi sabotage <path/to/task.md> [--max <n>] [--review [<n>]] [--dry-run] [--json]
```

Green gates say that nothing failed. They do not say that anything would
fail if the change were wrong. `ringi sabotage` asks that question: it
plants small bugs in the changed lines, one at a time, runs the gates of
the task and shows which bugs they caught and which survived.

It works in a temporary copy: the repository itself is not changed. Without
`--review` it starts no agent CLI and calls no model. With
[`--review`](#--review-would-the-reviewer-find-them) the reviewer of the
profile then gets some of the bugs that survived.

## Example

The change adds two functions to `packages/core`, covered by a test in
`packages/api`:

```text
$ ringi sabotage tasks/shipping.md
ringi sabotage: 10 bugs planted, one at a time, in a copy of the repository

   7 caught
     0  pnpm run lint
     7  pnpm run test
     0  git diff --check
   3 survived every gate

Survived:
  packages/core/src/index.mjs:9  boundary
    - if (total >= threshold && !express) return 0;
    + if (total > threshold && !express) return 0;
  packages/core/src/index.mjs:14  guard
    - if (!Array.isArray(order.items)) {
    + if (false) {
  packages/core/src/index.mjs:17  boundary
    - return order.items.length > 0 && order.paid === true;
    + return order.items.length >= 0 && order.paid === true;

A survivor is a missing test or a change that makes no difference.
11 places for a bug in the changed lines of 1 file.
```

No test covers an order of exactly the threshold, an `items` that is not a
list, or an empty list. The progress (`3/10`) and, after the first clean
run, the estimated time are on standard error.

## What it needs

- Uncommitted changes relative to `HEAD`, nothing staged, a branch checked
  out (any branch, `main` too).
- A task file that `ringi run` accepts. The gates are its required checks
  and the checks of its task class; gates that only
  [routing](profile.md#routing) would add are not run.
- A committed `ringi.config.mjs`, the pinned pnpm in the local Corepack
  cache (in an npm project the npm on `PATH`) and installed dependencies, as for [`ringi run`](cli.md#ringi-run).
- Read permission for every file of the repository, also the ignored ones:
  all of them are copied.

`--max` limits the number of bugs (1 to 50, default 10). `--dry-run` prints
the chosen bugs, makes no copy, runs no gate and calls no model.

## The bugs

| Kind | Change |
| --- | --- |
| `boundary` | `<` and `<=`, `>` and `>=` swapped |
| `equality` | `===` and `!==` swapped |
| `logic` | `&&` and `\|\|` swapped |
| `boolean` | `true` and `false` swapped |
| `await` | `await` removed |
| `guard` | the condition of an `if` whose body starts with `return` or `throw` replaced by `false` |

Bugs are planted only in added or changed lines (every line of a new file)
of `.js`, `.mjs`, `.cjs`, `.jsx`, `.ts`, `.mts`, `.cts` and `.tsx` files.
Left out: tests (`*.test.*`, `*.spec.*`, the directories `test`, `tests` and
`__tests__`), declaration files (`*.d.ts`), symbolic links, the task file,
`ringi.config.mjs` and the modules it imports, and dependency inputs such as
`.pnpmfile.cjs`.

A small scanner, not a parser, finds the places. It steps over comments,
strings, templates, regular expressions, JSX tags and text, and types. `<`
and `>` count only with a space on both sides, and in TypeScript not when the
two could enclose type arguments. A place that is not certain is skipped,
and a file that cannot be read with certainty is left out and named in the
output.

When there are more places than `--max`, the choice is spread over the files
and kinds. The same change gives the same bugs.

## How it measures

1. The repository is copied to a private directory (mode `0700`) in the
   system temporary directory, with ignored files and `node_modules`,
   without `.agent-review-loop`. The copy has its own Git directory with the
   commits and refs, but without the remotes, hooks and configuration of the
   original. Other `.git` entries in subdirectories, sockets and devices are
   left out. pnpm writes absolute paths into the scripts of
   `node_modules/.bin`; in the copy they name the copy.
2. A symbolic link that leads to the original repository, or to another
   working tree of it, stops the measurement (`SYMLINK_ESCAPE`). So does such
   a link in the `node_modules` directories that a package outside the
   repository, linked from it, imports from. At most 50,000 entries of these
   are checked; a line on standard error says when there were more.
3. The gates run on the copy without a bug, with the arguments, the isolated
   environment and the package manager of `ringi run`. All must pass.
4. For each bug: the bug is written, the gates run up to the first one that
   fails, and the file gets its original bytes back. After every run of a
   gate, green or red, what is left of its process group is killed, for
   example a server it started in the background. A gate that changes
   tracked or not ignored files stops the measurement
   (`WORKING_TREE_CHANGED`).
5. The gates run without a bug again. All must still pass; otherwise the
   result is discarded.
6. `HEAD`, the branch, the index and the tracked and not ignored files of
   the original are compared with the start. A difference, also one you made
   meanwhile, discards the result (`WORKING_TREE_CHANGED`).

The copy is removed at the end, also after an error, Ctrl+C, `Ctrl+\`,
`SIGTERM` or a closed terminal. Only a process that is killed at once
(`SIGKILL`) or a power failure leaves it behind; its name starts with the
profile's `tempPrefix`.

A bug is `caught` when a gate fails or runs out of time (shown as
`by timeout`). The time limit is five times the slowest green run of the
gate, at least 2 minutes and at most the profile's `timeoutMs`. A gate that
runs out of a shorter limit before it was ever green with a bug in place is
run again with the profile's limit, because the clean run may have been
answered from a cache.

An interrupt, a gate that was killed and a program that was not found are
never counted as caught: they stop the measurement. A gate is run again when
it failed or ran out of time while the command was paused for more than 2
seconds (Ctrl+Z, or the machine slept), and when it ran out of time but ended
with exit code 0. When it does the latter in 3 runs, none of them paused, the
bug counts as caught by timeout. Otherwise, without a verdict in 3 runs, the
measurement stops (`PROCESS_FAILED`).

## `--review`: would the reviewer find them?

`APPROVE` says that the reviewer found nothing. With `--review` you see
whether it finds something that is there: after the measurement above, at
most `n` of the bugs that survived (1 to 10, default 3, the same choice every
time) go to the reviewer of the profile, one at a time.

```sh
ringi sabotage tasks/shipping.md --review 2
```

1. The copy is reviewed without a bug.
2. For each bug: the bug is written in the copy, the copy is reviewed, and the
   file gets its original bytes back.

Each review is a new `ringi run --review-only` of the task on the copy: the
same preflight, gates, prompt, read-only snapshot, isolation, lanes,
[routing](profile.md#routing) and fallback. The reviewer is not told that a
bug was planted, and the report of a review is removed before the next one
starts. When no bug survived, no model is called.

A bug is `found` when a finding of its review with the severity `BLOCKER`,
`HIGH` or `MEDIUM` points at its place, and `missed` when none does. When the
review without a bug already criticized the same place, with any severity, only
a finding at least two levels more severe counts as `found` (for example `HIGH`
after `LOW`); otherwise the bug is `unclear`, because a reviewer does not always
give the same severity. A finding points at the place when all of this holds:

- its file is the file of the bug;
- it quotes the line of the bug in its `location` or `anchor`, or its
  `location` names a line, or a range of at most 20 lines, that is at most
  3 lines away from the bug. When it names no line and quotes no other line,
  its `anchor` must contain the name of the function, method or class around
  the bug, or it must quote that declaration. Code that is in the file more
  than once names no line.

A finding that is in the review without a bug too, with the same `anchor` and
`location`, counts as criticism of the same place.

A reviewer that does not start, fails, runs out of time or gives an invalid
answer, and a gate that is red in one of the reviews, stop the measurement
with exit code `1`. They never count as an outcome.

**Cost.** Before the copy is made, standard error shows the largest possible
number of model calls, with `--dry-run` too; before the first review it shows
the number for the bugs that survived. It is one review more than there are
bugs, times the [review lanes](profile.md#reviewlanes); the largest number
also counts the fallback attempts and a routing that escalates. The gates run
once more for every review. At the end you see the calls, and the cost and the
tokens as the agent CLI reports them (input tokens include the cached ones),
or `not reported`. After a stop, standard error shows what was used until
then.

**What the result says.** It is an estimate from a few planted bugs, not a
rate:

- A reviewer can answer differently the next time. The one review without a
  bug does not show how much its answers vary.
- `found` can be another problem near the bug, or a right place with a wrong
  reason. The output shows the impact of the finding: read it.
- `missed` can be a bug that makes no difference to the program, so that there
  was nothing to report, or one that the reviewer described at another place,
  for example at its caller.
- A gate that only routing adds runs in the reviews but not before them. When
  it catches a bug that survived the others, the measurement stops
  (`CHECK_FAILED`).

## Limits

- **A survivor is not always a gap.** Some of the planted changes make no
  difference to the program, so a result below 100% can be fine. Read the
  survivors; do not chase the number.
- **Caught does not always mean tested.** A bug refused by the type check or
  a linter counts as caught too; a linter may refuse `if (false)` for its
  form alone. The output shows which gate caught how many.
- **The result is about the planted bugs**, not about every possible bug.
- **A test that fails only now and then** can pass both clean runs and still
  fail while a bug is in place. That bug is then counted as caught.
- **The gates run many times:** once per bug and twice without one. A gate
  that uses a database, Docker or another service outside the repository
  does so every time, and what it changes there is not undone.
- **The copy contains ignored files**, for example `.env`, for as long as
  the measurement runs, and needs disk space for the whole repository. On
  file systems with block cloning (APFS, Btrfs) it takes little.
- **It is not a sandbox.** The gates run with your permissions, on code with
  a bug in it. The bug stays in the copy, but nothing keeps the code from
  reaching files outside it, as in every run of your tests.
- **A process that leaves the process group of its gate is not stopped**
  (`detached`, `setsid`, a daemon of a build tool). It lives on after the
  measurement, and it can falsify the result: when it still answers with the
  code of an earlier run, the next bugs are wrongly counted as caught or as
  survived.
- **Each gate must work alone.** A service that one gate starts for a later
  gate is stopped with its gate, so such gates do not pass on the clean copy.

## Output and exit codes

`0`: the measurement is complete, also when bugs survived; it is a
measurement, not a gate. `1`: there is no valid measurement; a STOP code of
[contract.md](contract.md#stop-codes) is on standard error, and there is no
partial result. `2`: invalid arguments or outside a Git repository.

`--json` prints an object with `schemaVersion` (`1`), `status`
(`COMPLETED`, `DRY_RUN_OK` or `STOPPED`), `head`, `task` (`path`, `sha256`),
`baseline` (`beforeMs`, `afterMs`: the two clean runs; `null` with
`--dry-run`), `mutations[]` (`file`, `line`, `kind`, `before`, `after`,
`result`, and for a caught bug `gate` and `reason`: `failed` or `timeout`)
and `summary` (`places`, `files`, `unreadable`, `planted`, `caught`,
`survived`, `gates[]`). With `--review`, each bug that went to the reviewer
also has `review` (`found`, `missed` or `unclear`) and, unless it was missed,
`finding` (`severity`, `location`, `anchor`, `impact`), and the object has `review`
(`found`, `missed`, `unclear`, `calls`, `callsWithCost`, `costUsd`, `inputTokens`,
`outputTokens`; the last three are `null` when no call reported them). A
stopped measurement has `code`, `stage`, `error` and `resume` instead of
`baseline`, `mutations`, `summary` and `review`. This shape is
experimental and outside the [contract](contract.md).

Text from the repository is shown without control characters and with
secret-like strings redacted.
