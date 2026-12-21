# Ringi under an agent host

This page describes how to use Ringi Gate with an agent host whose main chat
sends subagents to do tasks. There are two ways:

- [With hooks](#with-hooks-claude-code): the host calls Ringi when a subagent
  ends. Claude Code only.
- [By hand](#by-hand): the main chat runs `ringi run --review-only`. Any host,
  for example Codex.

## With hooks (Claude Code)

You give the main chat a task as usual. When a subagent ends with a changed
working tree, `ringi hook claude` runs the gates and the independent review of
`ringi run --review-only`, with the brief of the subagent as the task. The
main chat gets the verdict.

**A message that starts with `Ringi: APPROVE` approves the change of exactly
one subagent. Silence is not approval.** A message about several subagents
starts with the counts, for example `Ringi: NO VERDICT for 1, NEEDS YOU for 0,
APPROVE for 1 of 2 subagents`. Below that, each subagent has a numbered entry
that starts with its own result, the worst first. When a hook does not start at all (for example `ringi` is
not on `PATH`), the host may show nothing.

### Setup

1. Add the gates to `ringi.config.mjs` (see [profile.md](profile.md#hosts))
   and commit it:

   ```js
   hosts: { checks: ['pnpm run test'] },
   ```

2. Run `ringi init --host claude` in the root of the repository. It creates
   `.claude/settings.json` with the hooks below. It never changes a file that
   exists: then it prints the hooks, and you add them yourself. It writes
   nothing in `~/.claude`.
3. Make sure that `ringi` is on the `PATH` of Claude Code and that the
   reviewer's CLI is signed in outside the desktop app too: `claude` started
   by a hook does not use the sign-in of the app.
4. Add one line to `CLAUDE.md`, so that the main chat knows the rule:

   ```markdown
   - Accept a subagent's change only after a message that starts with
     `Ringi: APPROVE` and names that subagent, or after its own numbered
     entry that starts with `APPROVE` in a message about several subagents.
     No message, `NEEDS YOU` and `NO VERDICT` are not approval: show them to
     the user.
   ```

The requirements of a run apply: a working branch other than `main` or
`master`, nothing staged, `AGENTS.md` and `CLAUDE.md`, installed dependencies
(see [Running the runner on a project](../README.md#running-the-runner-on-a-project)).
When one is missing, the verdict is `NO VERDICT`.

### What the hooks do

| Event | Time limit of the hook | What `ringi hook claude` does |
| --- | --- | --- |
| `SubagentStart` | 120 s | Records `HEAD`, the fingerprint of the files, the uncommitted changes, and the state of the reflog of `HEAD` and of the stash. |
| `SubagentStop` | 1800 s | No change since the start: nothing, no gate and no model. A change: the gates and the review. |
| `PostToolUse` on `Agent` | 120 s | Gives the main chat the verdict of a foreground subagent. |
| `Stop` | 120 s | Gives the main chat every verdict it did not get yet, for example of a background subagent. |

The last two also look for subagents that started, changed files and have no
verdict, because the host does not show a hook that crashed or ran out of
time. Each verdict is given once. A subagent that still runs is not reported.
One `Stop` gives one message for up to 30 subagents; the rest follow with the
next one. A long entry is cut, and says so.

| Result | Answer |
| --- | --- |
| The gates pass and the review has no findings | `Ringi: APPROVE` |
| Findings or a failed gate, the first time | The subagent gets them and has one correction round. |
| Findings or a failed gate again, or no change in that round | `Ringi: NEEDS YOU` with the findings. A person decides. |
| Everything else: another STOP code, the time limit, no `hosts` in the profile, the branch `main`, a commit or another `HEAD` since the start, a changed stash, an earlier uncommitted change that is gone, a brief that cannot be read | `Ringi: NO VERDICT` with the code and the reason. No correction round. |

`APPROVE` and `NEEDS YOU` name the fingerprint of the files that were checked.
When the files are different at the time the main chat gets the verdict, the
message starts with `Ringi: NO VERDICT for the current files` and says that
the verdict does not cover them.

Ringi stops a review after 28 minutes and answers after 29 at the latest, so
that it can still say `NO VERDICT` before the host ends the hook. Keep the
time limits of the settings at these values or higher. At its own time limit
it also stops the gates and the reviewer. A `Stop` that runs out of time gives
the messages that are ready and keeps the others for the next one.

### What to know before you use it

- **It is a convenience, not a security control.** A subagent runs with your
  rights. It can change the settings, the state of Ringi or its own
  transcript, and go around the hook.
- **Every review costs tokens**, and a correction round can add a second
  review. Your gates run each time too.
- **Parallel subagents need their own worktrees** (in Claude Code
  `isolation: worktree`). A review covers every uncommitted change in the
  working tree, whoever made it. In a shared tree a subagent is checked
  together with the changes of the others, and a change during the review
  gives `NO VERDICT`. A new worktree has no installed dependencies (see
  [below](#dependencies-in-a-new-worktree)). Add `.claude/worktrees/` to `.gitignore`;
  otherwise the main working tree cannot be checked.
- **Changes from before the subagent** are checked too, and the message says
  so. It names those that are different since the start: the review sees them
  only as they are now. When one is gone (the file was removed, reset to
  `HEAD` or is ignored now), the verdict is `NO VERDICT`, because the diff
  does not show it.
- **Work outside the diff** gives `NO VERDICT` also when `HEAD` and the files
  are as before: `HEAD` was at another commit in between (for example a commit
  on another branch and a switch back), the reflog of `HEAD` was rewritten or
  removed, or a stash was kept, dropped or replaced. Ringi sees this in the new
  entries of the reflog of `HEAD` of the working tree and in `refs/stash` with
  its reflog. A reset to the same commit, a stash that was popped again and a
  new branch at the same commit are fine. When the branch is another one at the
  end, `APPROVE` and `NEEDS YOU` name both. All worktrees share the stash, so
  one that another worktree made gives `NO VERDICT` too, and the message says
  that Ringi cannot tell who made it. Without a reflog
  (`core.logAllRefUpdates=false` before the first entry, a reflog deleted
  before the start, or the `reftable` format, which has no such files) Ringi
  does not see a commit on another branch followed by a switch back. It then
  still sees another `HEAD`, other files, and a new, dropped or replaced newest
  stash entry. A commit that moves neither `HEAD` nor the stash, for example
  with `git commit-tree`, is never seen.
- **Files that Git ignores are not seen.** A subagent that changes only such
  files counts as one without a change. The same is true for files outside
  the working tree.
- **Changed files that the review leaves out** (paths with a segment such as
  `dist`, `tmp` or `coverage` that Git does not ignore) give `NO VERDICT`.
  So do submodules and other repositories inside the working tree.
- **The brief** is the first message of the subagent. When it is resumed with
  a new message, the review knows only the first one, and the message says so.
  Changes it left before the last verdict then count as changes from before,
  so when it removes a file it had added itself, the verdict is `NO VERDICT`.
  A brief longer than 30,000 characters gives `NO VERDICT`, and so does a
  fork, which has no brief of its own.
- **The built-in `web-fetch` subagent** of Claude Code is not checked: for it
  the host runs only the `SubagentStart` and `SubagentStop` hooks of managed
  settings (see its
  [documentation](https://code.claude.com/docs/en/tools-reference#web-fetch-subagent)).
  Ringi is silent when a subagent with this name ends and has no record. The
  documentation says that your own agent can replace a built-in one with the
  same name, but not whether the hooks run for one named `web-fetch`. When
  they run, it is checked like any other. When they do not, its changes are
  not checked and Ringi says nothing, so give your own agents another name.
- **A subagent can refuse a correction** that conflicts with its task. Then
  the answer is `NEEDS YOU`, without a second review.
- The hook commits, reverts and publishes nothing. `APPROVE` is not an
  approval to commit, push, merge or publish.

The shapes of the events and of the transcript are those of Claude Code
2.1.348. The hooks were tried with `claude -p` of this version and a real
reviewer; the desktop app was not tried. The host does not document the transcript as
stable: another shape gives `NO VERDICT`.

### Dependencies in a new worktree

A new worktree has no `node_modules`, so the gates cannot run and the verdict
is `NO VERDICT (DEPENDENCIES_NOT_INSTALLED)`. Ringi installs nothing. The
documentation of Claude Code (read on 2026-12-22) names two ways to get them:

- **Install them in the worktree.** The
  [worktrees page](https://code.claude.com/docs/en/worktrees#set-up-the-worktree-environment)
  says to ask Claude to install them, or to run the setup of the project there
  yourself. For a subagent, put it in its brief or in the text of the custom
  agent: "First run `pnpm install --frozen-lockfile`."
- **A [`WorktreeCreate` hook](https://code.claude.com/docs/en/hooks#worktreecreate)**
  of your project. It also runs for a subagent with `isolation: worktree`. It
  *replaces* the way Claude Code makes a worktree, so your script does all of
  it: it reads `name` from the JSON on stdin, makes the worktree (for example
  with `git worktree add`), installs the dependencies in it and prints the
  path of the worktree as the last line of stdout. Send all other output to
  stderr. When the script fails or prints no path, no worktree is made.
  `.worktreeinclude` is not used then: copy files such as `.env` in the
  script. Claude Code does not remove a subagent's worktree that such a hook
  made, so remove it yourself.

`ringi init --host claude` does not add such a hook, and Ringi was not tested
with one. After an installation by hand in a worktree that already has the
change, check the change [by hand](#by-hand): the hooks give no second verdict
for files that did not change.

### State

Ringi keeps one small file for each subagent in
`$XDG_STATE_HOME/ringi/hosts/claude/`, or `~/.local/state/ringi/hosts/claude/`:
directories with mode `0700`, files with mode `0600`, outside the repository.
A file holds the start (paths, `HEAD`, the fingerprint, hashes that show where
the reflog and the stash were, and the uncommitted files with their content
hashes), the number of correction rounds, and the findings and the verdict
until they are given. Then only a marker stays: the id of the subagent and the
time of its start. It tells a resumed subagent from a new one. When a subagent
starts, Ringi removes the files of every session without a change for 7 days.

A verdict that was not given yet stays with its session. It is lost when that
session is not resumed within this time.

The brief is written to a generated task file in `.agent-review-loop/hosts/`
of the working tree, which is removed after the review. When the hook is
killed during a review, the file stays; the next review by the hook in the
same working tree removes it once it is an hour old. The reports of the
reviews stay in `.agent-review-loop/runs/`, as for every run.

A reviewer started by the hook does not start the hook again: it runs without
the settings of the project, and its environment has `RINGI_HOOK`, with which
`ringi hook` starts no review.

## By hand

This way uses only `ringi run --review-only` and works with any host.

### Model

The main chat of the host plans the work and sends a subagent to each task.
Ringi is not an orchestrator and does not start or steer subagents. It runs
underneath, as a gate on a subagent's change before the main chat accepts
it: the gates of the task and one independent review on the change the
subagent left in its working tree (see [cli.md](cli.md#review-only)).

### Recipe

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

#### The working tree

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

#### The task file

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

### Instructions for the host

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

The host may ignore the instructions, and a subagent can go around the hooks:
both ways are guidance, not a control. The closest thing to enforcement is `ringi ci` on pull requests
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
  different from the recorded commit shows them. The hooks compare it for
  you and answer `NO VERDICT`.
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

Hooks for other hosts are a plan, not a feature; see
[ROADMAP.md](../ROADMAP.md).
