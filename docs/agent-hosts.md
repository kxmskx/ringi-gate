# Ringi under an agent host

This page describes how to use Ringi Gate today with an agent host, such as
Codex desktop or Claude Code, whose main chat sends subagents to do tasks. It
uses only `ringi run --review-only`; there is no other integration.

## Model

The main chat of the host plans the work and sends a subagent to each task.
Ringi is not an orchestrator and does not start or steer subagents. It runs
underneath, as a gate on a subagent's change before the main chat accepts
it: the gates of the task and one independent review on the change the
subagent left in its working tree (see [cli.md](cli.md#review-only)).

## Recipe

1. **One subagent, one working tree.** Give each subagent a working tree
   of its own, for example a linked worktree made with
   `git worktree add -b <branch> <path>`. The subagent leaves its change
   uncommitted, with nothing staged: the candidate of a review-only run is
   exactly the uncommitted changes relative to `HEAD` of that working tree.
2. **The brief as a task file.** Write the subagent's brief as a task file
   with the sections of the profile's task schema (see
   [architecture.md](architecture.md#task-file)) and a task class that
   requires the independent review. Before the subagent starts, record the
   brief's SHA-256, commit the brief on the subagent's branch, so that an
   edit to it shows in the diff, and then record the commit the subagent
   starts from (`git rev-parse HEAD` in its working tree; see
   [The task file](#the-task-file)).
3. **Review only.** After the subagent has stopped, run from inside its
   working tree:

   ```sh
   ringi run <task> --review-only --json
   ```

4. **Read the report.** The main chat may accept the change only when the
   exit code is `0`, the report has `status: 'APPROVE'`, its `head` equals
   the commit recorded in step 2 and its `task.sha256` equals the recorded
   SHA-256 of the brief; it accepts exactly the
   reviewed state, with no change after the run. Anything else, including
   `HUMAN_DECISION_REQUIRED` (findings, listed in `findings`), another stop,
   or no report at all (exit code `2`, for example an argument error), means
   the change is not accepted, and the main chat shows the stop and the
   findings to a person. The stop conditions and codes are in
   [cli.md](cli.md#review-only).

### The working tree

`ringi` finds the repository with `git rev-parse --show-toplevel` from the
current directory and refuses to run while `GIT_DIR` or `GIT_WORK_TREE` is
set (see [cli.md](cli.md)). A linked worktree, whose `.git` is a file, works
with `--review-only`: the repository layout check, which refuses linked
worktrees for some writers, is a writer check and is skipped when no writer
starts. It still applies to full runs: with a writer whose Git directory is
checked (the Claude Code implementer, modules from `providerModules`),
`ringi run` without `--review-only` is refused in a linked worktree and in
the repository that has one, and `ringi doctor` reports `repository-layout`
as `fail` there (see [cli.md](cli.md#ringi-doctor)); that does not block
`--review-only`.

A linked worktree shares the Git directory (configuration, hooks, refs)
with the main checkout. It separates working trees; it does not isolate
the subagent from the repository.

The requirements of a run apply to the subagent's working tree as to any
other; among them (the full list is in
[Running the runner on a project](../README.md#running-the-runner-on-a-project)):
a working branch other than `main` or `master`, the committed profile in
its `HEAD`, `AGENTS.md` and `CLAUDE.md`, the reviewer's CLI on `PATH`, and
dependencies installed with pnpm. A new linked worktree has no installed
dependencies, so install them there before the run. The implementer's CLI
is not needed for `--review-only`.

### The task file

The task path is relative to the root of the working tree. The task file
must be a regular file inside that root, not a symbolic link; it may be
untracked. It does not count as a change: a working tree whose only
uncommitted change is the task file stops before the gates. It is not
removed from the candidate either: an untracked or changed task file is
part of the diff that the gates and the reviewer see, and its content goes
through the same secret check as the rest of the change. A task file
committed and unchanged since `HEAD`, or in a path that Git ignores, is not
part of the candidate.

The run reads the task class, the gates and the brief from the file as it
is at the start of the run, and the reviewer gets that text as the task. A
subagent that edits its task file changes all three. A committed brief
shows such an edit in the diff, an untracked brief only as a new file, and
in neither case does the run stop on it; so always compare the report's
`task.sha256` (the SHA-256 of the file's text) with the brief you wrote. Uncommitted changes to `AGENTS.md` and
`CLAUDE.md` likewise reach the reviewer as the repository's instructions;
they show in the diff.

## Instructions for the host

A short block for the project's `AGENTS.md` or `CLAUDE.md`, which the main
chat of the host reads:

```markdown
## Subagent changes

- Before a subagent starts, record its brief's SHA-256, commit the brief on
  its branch, then record the commit of its working tree.
- When the subagent has stopped, run `ringi run <task> --review-only --json`
  inside its working tree, with its brief as the task file.
- Accept or commit the change only with exit code 0, `status: 'APPROVE'`,
  `head` equal to the recorded commit and `task.sha256` equal to the
  recorded hash; accept the reviewed state only.
- `publicationApproved: false` in the report is not approval to publish,
  push or merge.
- On any other result, show the stop code and the findings to a person.
```

## Enforcement

The host may ignore these instructions; the block above is guidance, not a
control. The closest thing to enforcement is `ringi ci` on pull requests
(see [ci.md](ci.md)), and it is narrower:

- by default the required check `ringi-ci required` is green when the jobs
  of the change's lane succeeded; a model review of the pull request needs
  the workflow with a review job and `--review-job` (see
  [ci.md](ci.md#with-review));
- it enforces nothing until the branch protection of the default branch
  requires `ringi-ci required` (see [ci.md](ci.md#setup));
- it acts when a pull request is merged into the protected branch, not when
  the main chat accepts or commits a change locally;
- it does not protect against an author with write access who changes the
  workflow in the pull request (see [ci.md](ci.md#threat-model)).

## What Ringi does not guarantee here

- The writer is the host's subagent, not a Ringi writer. The guarantees
  Ringi gives its own writer (the isolated environment, network blocking,
  the Git directory fingerprint, the private index and the implementer's
  sandbox) do not cover the subagent's work. Ringi checks the result after
  the fact, with the gates and the independent review.
- A review-only run reviews only the uncommitted changes and trusts
  `HEAD`. Commits made by the subagent, including a changed
  `ringi.config.mjs`, are neither reviewed nor detected; only a `head`
  different from the recorded commit shows them.
- The run checks the working tree from its preflight to its end; a change
  after the run is not seen. Of the Git directory it checks only the
  branch, `HEAD` and that nothing is staged, not its configuration or
  hooks.
- A subagent may change dependency inputs (`package.json`, the lockfiles,
  `pnpm-workspace.yaml`, `.npmrc`, `.pnpmfile.cjs`, `.pnpmfile.mjs`,
  `*.patch` files and the other names the runner tracks) and install them
  itself. The preflight only checks that `node_modules/.pnpm/lock.yaml` is
  byte-identical to `pnpm-lock.yaml` and that the `package.json` manifests
  match the lockfile; the gates run with whatever is installed at the start
  of the run (as in [cli.md](cli.md#review-only)), and ignored files such
  as `node_modules` are not in the diff the reviewer sees. Review such a
  change yourself.

Further integration with agent hosts is a plan, not a feature; see
[ROADMAP.md](../ROADMAP.md).
