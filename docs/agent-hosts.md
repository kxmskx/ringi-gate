# Ringi under an agent host

This page describes how to use Ringi Gate with an agent host whose main chat
sends subagents to do tasks. There are three ways:

- [With hooks, Claude Code](#with-hooks-claude-code): the host calls Ringi
  when a subagent ends. One verdict for each subagent.
- [With hooks, Codex](#with-hooks-codex): the host calls Ringi when a turn of
  the main chat ends. One verdict for the turn.
- [By hand](#by-hand): the main chat runs `ringi run --review-only`. Any host.

The two hosts differ, because Codex encrypts the brief of a subagent:

| | Claude Code | Codex |
| --- | --- | --- |
| What is checked | the change of one subagent | every uncommitted change at the end of a turn |
| The task for the reviewer | the brief of the subagent | your messages |
| Who gets the correction round | the subagent | the main chat |
| Who gets the verdict | the main chat | you, as a message of the hook |
| A change by the main chat itself | checked only when a subagent ends with a change in the same working tree | checked |
| Before the hooks run | nothing | you trust them once, and again after every change of them |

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

1. Add the gates to `ringi.config.mjs`, if `hosts` is not there yet (see
   [profile.md](profile.md#hosts)), and commit it:

   ```js
   hosts: { checks: ['pnpm run test'] },
   ```

2. Run `ringi init --host claude` in the root of the repository. It creates
   `.claude/settings.json` with the hooks below and the
   [time limit for subagents](#the-time-limit-of-claude-code). It never changes
   a file that exists: then it prints both, and you add them yourself. It writes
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
(see [What a repository needs](cli.md#what-a-repository-needs)).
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
next one. A long entry is cut, and says so. A message about one subagent or turn that
is longer than 9,500 characters is cut in the middle: its first line and its last
lines, which say what the verdict means, stay.

| Result | Answer |
| --- | --- |
| The gates pass and the review has no findings | `Ringi: APPROVE` |
| Findings or a failed gate, the first time | The subagent gets them and has one correction round. |
| Findings or a failed gate again, or no change in that round | `Ringi: NEEDS YOU` with the findings. A person decides. |
| Everything else: another STOP code, the time limit, no `hosts` in the profile, the branch `main`, a commit or another `HEAD` since the start, a changed stash, an earlier uncommitted change that is gone, a brief that cannot be read | `Ringi: NO VERDICT` with the code and the reason. No correction round. |

Of a failed gate the subagent gets the beginning and the end of the output,
stdout and stderr, and the path of the longer log (see
[architecture.md](architecture.md#the-output-of-a-gate)).

When the reviewer saw something that it did not report as a finding, `APPROVE`
and `NEEDS YOU` list it, shortened, as text of the reviewer on numbered lines.
It does not change the verdict, and the subagent does not get it with the
findings. No list does not mean that the reviewer saw nothing (see
[architecture.md](architecture.md#what-the-reviewer-did-not-report)).

`APPROVE` and `NEEDS YOU` name the fingerprint of the files that were checked.
When the files are different at the time the main chat gets the verdict, the
message starts with `Ringi: NO VERDICT for the current files` and says that
the verdict does not cover them.

With the settings of `ringi init`, Ringi stops a review after 28 minutes and
answers after 29 at the latest, so that it can still say `NO VERDICT` before the
host ends the hook. Keep the time limits of the settings at these values or
higher. At its own time limit it also stops the gates and the reviewer. A `Stop`
that runs out of time gives the messages that are ready and keeps the others for
the next one.

### The time limit of Claude Code

Claude Code ends a subagent after 10 minutes without progress, together with
the `SubagentStop` hook that still runs, whatever `timeout` the hook has. Output
of the hook does not count as progress. So `ringi init --host claude` also writes
31 minutes, a little more than the limit of the hook:

```json
"env": { "CLAUDE_ASYNC_AGENT_STALL_TIMEOUT_MS": "1860000" }
```

**When your `.claude/settings.json` is from Ringi 2.5.0 or older, add this entry
yourself**, at the top level next to `"hooks"`. If the file has an `"env"` already,
add only the variable to it. The variable is for every subagent of the project:
one that really hangs is then ended after 31 minutes, not after 10.

Without the variable, or with a lower value, Ringi stops the review 30 seconds
before that limit (after 9.5 minutes when the variable is not set) and answers
`NO VERDICT (TIMEOUT)` with the entry to add. It also returns this as a message at
the start of the first subagent of a session, and `ringi doctor` shows it
(`host-limit`). A value that is not a positive number counts as 10 minutes.

Ringi uses the value that Claude Code gives to its hooks, so one from your own
settings counts too. In a session of the desktop app, a value that the app
started with wins over the one in the settings.

When the host or you stop the check, the verdict is `NO VERDICT (INTERRUPTED)`.
Ringi cannot tell the two apart. It names the variable when the time is close to
the limit.

`claude -p` has one more limit: 10 minutes after the last turn of the main chat
it stops the subagents that still work in the background, and their checks. Set
`CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS` higher for such a run, or to `0` for no
limit (see the
[documentation](https://code.claude.com/docs/en/headless#background-tasks-at-exit)).

Measured with `claude -p` 2.1.355: a limit of 30 seconds ended a hook of 75
seconds, one of 200 seconds did not, and the hooks get the variable from the
settings of the project. A check of more than 10 minutes with the value above and
the message at the start of a subagent were not tried in the host.

### What to know before you use it

- **It is a convenience, not a security control.** A subagent runs with your
  rights. It can change the settings, the state of Ringi or its own
  transcript, and go around the hook.
- **Every review costs tokens**, and a correction round can add a second
  review. Your gates run each time too. The message with the verdict says
  [what it cost](architecture.md#what-a-run-cost), as far as the reviewer CLI
  reports it.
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
- **`AGENTS.md` and `CLAUDE.md` count as they are in `HEAD`.** A change of them
  is part of what is reviewed and gives the reviewer no instructions. When a file
  is not in `HEAD`, the reviewer gets no instructions from it.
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
- **`regressionProof` in the profile has no effect here.** A hook keeps no copy
  of the files it reviewed, so it cannot check that the test of a correction
  fails on the old code.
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
  agent: "First run `pnpm install --frozen-lockfile`" (`npm ci` in an npm
  project).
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
An empty file, `time-limit.mark`, shows that the session has given the message
about the [time limit](#the-time-limit-of-claude-code).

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

## With hooks (Codex)

You write to the main chat as usual, and it can send subagents. When a turn
ends and files changed in it, `ringi hook codex` runs the gates and one
independent review of every uncommitted change, with your messages as the task.
You get the verdict as a message of the hook.

**Only a message that starts with `Ringi: APPROVE` is an approval, and only of
the files as they were then. Silence is not approval.** Ringi is silent when a
turn changed no file, and Codex shows nothing when a hook crashes, runs out of
time or is not trusted. For the hook of a subagent this was measured: over its
time limit in Codex 0.179.0, a crash in 0.178.0.

The verdicts are shown in the CLI (`Hook · Ringi: ...`) and in the desktop app
(a box above the message field). **The JSON output of `codex exec --json` does
not have them, so there no message means nothing.** `codex exec` without
`--json` was not tried. `codex exec` runs the trusted hooks of the project, but
not with `--ignore-user-config`, which the Codex writer of `ringi run` uses.

### Setup (Codex)

1. Add `hosts` to `ringi.config.mjs` and commit it, as in the
   [setup for Claude Code](#setup). The key is the same for both hosts.
2. Run `ringi init --host codex` in the root of the repository. It creates
   `.codex/hooks.json`. It never changes a file that exists: then it prints
   the hooks, and you add them yourself. It writes nothing in `~/.codex`.
   Commit `.codex/hooks.json`: until then it is an uncommitted change, so no
   turn starts without one, and it is part of every review.
3. Trust the hooks: `/hooks` in the CLI, or "Review hooks" in the app. Until
   then Codex does not run them, and there is no verdict. An approval in the
   CLI also counts in the app. The Codex documentation says that you must trust
   them again after every change of them; this was not tried.
4. Make sure that `ringi` is on the `PATH` of the CLI and of the app, and that
   the reviewer's CLI is signed in by itself: a reviewer started by a hook uses
   the sign-in of its CLI, not the one of the app.

The requirements of a run are the same as [above](#setup): a working branch,
nothing staged, installed dependencies and so on.

### What the hooks do (Codex)

| Event | Time limit of the hook | What `ringi hook codex` does |
| --- | --- | --- |
| `UserPromptSubmit` | 120 s | Records your message. The first message of a turn also records the start: `HEAD`, the fingerprint of the files, the uncommitted changes, the reflog of `HEAD` and the stash. It never blocks a message. |
| `SubagentStart`, `SubagentStop` | 120 s | Records which subagents are at work. No gate and no model. |
| `Stop` | 1800 s | No change since the start of the turn: nothing. A change: the gates and the review. |

| Result | Answer |
| --- | --- |
| The gates pass and the review has no findings | `Ringi: APPROVE` |
| Findings or a failed gate, the first time in a turn | The main chat gets them and has one correction round. |
| Findings or a failed gate again, or no change in that round | `Ringi: NEEDS YOU` with the findings. You decide. |
| A subagent that the turn started is still at work | `Ringi: NO VERDICT`, no correction round. The end of the next turn checks these changes, also when that turn changes nothing. |
| Files changed, but no uncommitted change is left at the end | `Ringi: NOTHING TO CHECK`, without gates and model. It is not an approval. |
| Everything else: another STOP code, the time limit, no `hosts` in the profile, the branch `main`, a commit or another `HEAD` since the start, a changed stash, an uncommitted change from before the task that is gone, a start or the first message of a turn that was not recorded | `Ringi: NO VERDICT` with the code and the reason. No correction round. |

`APPROVE` and `NEEDS YOU` also list what the reviewer saw and did not report as
a finding, as [above](#what-the-hooks-do). Only you get this list, not the main
chat.

With your next message Ringi also says `NO VERDICT` in two cases. An earlier
turn has no verdict, because you interrupted it or its hook died, and the files
differ from its start. This does not start a review; the next turn that changes
files is checked with all uncommitted changes. When a subagent of the
interrupted turn is still at work, the end of the next turn checks its changes
as in the table. Or the files changed after the last `APPROVE`, `NEEDS YOU` or
`NOTHING TO CHECK`, so that answer does not cover them.

Measured in the CLI: Esc while the hook of `Stop` runs ends the hook at once,
and the next message reports `NO VERDICT`. The reviewer that the hook had
started goes on until it ends by itself. Esc while the main chat waits for a
subagent does not stop the subagent: it goes on and can change files.

A review is stopped after 28 minutes, and the hook answers after 29 at the
latest. The turn ends only after the answer. It was not tried whether Codex has a
limit of its own that ends a hook earlier, as
[Claude Code](#the-time-limit-of-claude-code) does.

### The task for the reviewer

- **Your messages** since the last turn that started without uncommitted
  changes at the same `HEAD`, because the review covers every uncommitted
  change. Messages that you send during a turn are part of it. When Ringi
  answers such a later message with `NO VERDICT` because it could not record it,
  the task lacks that message, also when the turn gets a verdict.
- **The turn directly before, and the turns before that one that changed no
  file**, also when you committed in between, so that a plan and the "yes, do
  it" after it stay together. The task says that what these messages ask for can
  be done already.
- **Repeat a requirement that comes from an older turn.** The task does not have
  it, and only tells the reviewer that earlier messages may be missing.
- **Before the first message of each turn, the last answer of the turn before**,
  when the messages of that turn are in the task too. It is marked as text of
  the agent: it helps to understand your message and is not a requirement. The
  answer of the turn that ends now is left out, because there the author judges
  its own work.
- Together at most 30,000 characters. The answers are cut first, the oldest
  before the newer ones. When your messages alone are longer, the verdict is
  `NO VERDICT`; a new chat starts without them.
- Only text. The reviewer does not get images or files that you attach to a
  message.
- Changes from before the first recorded turn are checked too, and the message
  says that your messages may not explain them.

### What to know before you use it (Codex)

- **It is a convenience, not a security control.** The agent runs with your
  rights and can go around the hooks or change the state of Ringi.
- **Every turn that changes a file costs a review and the time of your gates**,
  and a correction round can add a second review. The message with the verdict says
  [what it cost](architecture.md#what-a-run-cost), as far as the reviewer CLI
  reports it.
- **Commit after the verdict.** A commit during a turn gives `NO VERDICT`, also
  when you asked the chat to make it, because the review covers only uncommitted
  changes. The rules for `HEAD`, the reflog and the stash are the same as
  [above](#what-to-know-before-you-use-it).
- **Changes that are gone.** A turn may delete, rename or reset what changed
  since the task began, and the message names it. An edit by hand between two
  working turns of the task counts as the chat's and is only named in the
  verdict. When an uncommitted change from before the task is gone, every turn
  that changes files gives `NO VERDICT`, because the diff does not show what is
  gone. This ends with a commit, with a turn that starts without uncommitted
  changes, or in a new chat.
- **Two chats in one working tree, or edits by hand, are checked together with
  the turn.** The correction round tells the main chat to leave changes that it
  did not make, and to tell you about them.
- **`regressionProof` in the profile has no effect here**, as
  [above](#what-to-know-before-you-use-it).
- **When a finding is intended, say so in your own words** in the next message.
  The reviewer does not see the list of an earlier review.
- **A turn can end with a question instead of finished work.** The findings tell
  the main chat not to guess in this case, but to ask and end the turn.
- **Subagents.** A subagent of an earlier turn that never reported its end does
  not hold up the review, but every verdict says that it may still be at work.
  What a subagent changes in a worktree of its own is not seen by this hook. It
  is not measured whether a finished subagent that gets a new message is seen as
  at work.
- **Sessions without a transcript.** The desktop app starts hidden sessions in
  the same directory, for example to suggest your next message. Their text is
  never a task and they get no correction round. Without a change Ringi is
  silent; with one the verdict is `NO VERDICT`.
- **Files that Git ignores, changed files that the review leaves out, and
  changes of `AGENTS.md` and `CLAUDE.md`**: as
  [above](#what-to-know-before-you-use-it).
- The hook commits, reverts and publishes nothing. `APPROVE` is not an approval
  to commit, push, merge or publish.

The shapes of the events are those of Codex 0.179.0. Another shape gives
`NO VERDICT`. The hooks were tried with this version and a real reviewer, in the
CLI and in the desktop app, on macOS.

### State (Codex)

The state is in `$XDG_STATE_HOME/ringi/hosts/codex/`, or
`~/.local/state/ringi/hosts/codex/`: directories with mode `0700`, files with
mode `0600`, outside the repository. **It holds the text of your messages and of
the last answer of each turn**, after the redaction of values that look like
secrets (by patterns, so [not of every secret](architecture.md#redaction)), and
for each turn what is listed [above](#state). Texts of hidden sessions are not
kept.

When a turn starts without uncommitted changes, Ringi removes the messages and
turns that its task does not need. The turn directly before it stays. The files
of a session without a change for 7 days are removed with the next message in
any chat that has these hooks. To remove everything at once, delete the
directory.

During a review the generated task file with your messages is also in the
working tree, in the same place as for [Claude Code](#state), and is removed
after it. The reports of the reviews stay in `.agent-review-loop/runs/`.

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
[What a repository needs](cli.md#what-a-repository-needs)):
a working branch other than `main` or `master`, the committed profile in
its `HEAD`, `AGENTS.md` and `CLAUDE.md`, the reviewer's CLI on `PATH`, and
dependencies installed with pnpm or npm. A new linked worktree has no installed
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
`task.sha256` (the SHA-256 of the file's text) with the brief you wrote.
`AGENTS.md` and `CLAUDE.md` are different: the reviewer gets them as they are in
`HEAD`, and an uncommitted change of them only shows in the diff.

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

- The writer is the host's agent, not a Ringi writer. The guarantees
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
  match the lockfile (an npm project has [its own
  checks](profile.md#npm-projects)); the gates run with whatever is installed at the start
  of the run (as in [cli.md](cli.md#review-only)), and ignored files such
  as `node_modules` are not in the diff the reviewer sees. Review such a
  change yourself.

There are no hooks for other hosts.
