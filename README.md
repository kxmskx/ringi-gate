<p align="center">
  <img src="assets/ringi-mark.svg" width="96" height="96" alt="">
</p>

<h1 align="center">Ringi Gate</h1>

<p align="center">
  <a href="https://www.npmjs.com/package/ringi-gate"><img src="https://img.shields.io/npm/v/ringi-gate" alt="npm version"></a>
  <img src="https://img.shields.io/badge/node-%3E%3D%2024-6e7781" alt="node >= 24">
  <img src="https://img.shields.io/badge/status-early-orange" alt="status: early">
  <a href="#license"><img src="https://img.shields.io/badge/license-Apache--2.0-blue" alt="license: Apache-2.0"></a>
  <a href="CONTRIBUTING.md"><img src="https://img.shields.io/badge/PRs-welcome-brightgreen" alt="PRs: welcome"></a>
</p>

Ringi Gate checks the changes that AI coding agents make in your repository. It runs
your tests and linters itself, gives the change to a second agent that can only read,
and ends with an approval or a stop with a reason. It never commits, pushes or merges:
you decide what happens with the change.

<p align="center">
  <img src="assets/demo-review.svg" width="720" alt="Terminal: ringi run tasks/free-shipping.md --review-only ends with NEEDS DECISION after 1m 13s; all three gates passed, and the reviewer reports two findings: HIGH, free shipping is decided by the order value before the discount instead of after it, and MEDIUM about the tests; the review cost 0.63 USD">
</p>

A real review of a small change in [`demo/`](https://github.com/kxmskx/ringi-gate/tree/main/demo).
We planted the bug in it ourselves: the task says that the order value after the discount
counts, and the code uses the value before it. Lint and tests were green, because no test
has an order that the discount takes below the threshold.

The reviewer reported the bug in 3 of 3 runs; the image shows the first. A run took 1m 13s
to 1m 23s and cost 0.52 to 0.63 USD by the CLI's own figures (Ringi 2.7.1, Claude Code
2.1.355 with `claude-fable-5`, 2026-12-29). Three runs of one example are an example, not a
measurement.

## Start

You need:

- macOS or Linux, Node.js 24 or newer and Git 2.45 or newer;
- a project that uses npm (with `package-lock.json`) or pnpm 11.3.0 or newer (with an
  exact version in `packageManager`, also in the local Corepack cache), with installed
  dependencies. If your project keeps the lockfile out of Git, it has to [track
  it](docs/profile.md#npm-projects) (`git add -f package-lock.json`, then commit);
- `AGENTS.md` and `CLAUDE.md`, committed, in the root of the repository (the commands
  below create short ones);
- the CLIs of the two agents, signed in. By default the Codex CLI (`codex`) writes and
  the Claude Code CLI (`claude`) reviews. The hooks and `--review-only` need only the
  reviewer (`ringi doctor` still reports a missing writer, or a Codex sandbox that does
  not work, as `fail`).

Details are in [What a repository needs](docs/cli.md#what-a-repository-needs). Run this
in the root of your repository:

```sh
npm install --global ringi-gate
git switch -c add-ringi   # Ringi does not run on main or master
ringi init                # writes ringi.config.mjs and tasks/example-task.md
[ -e AGENTS.md ] || printf '%s\n' '# Rules for agents' '' \
  '- Run the tests after every change.' '- Add no dependencies.' > AGENTS.md
[ -e CLAUDE.md ] || echo '@AGENTS.md' > CLAUDE.md
printf '\n.agent-review-loop/\n' >> .gitignore   # the reports go there
git add AGENTS.md CLAUDE.md .gitignore ringi.config.mjs tasks
git commit -m "Add Ringi"
ringi doctor              # checks the repository and this machine, changes nothing
```

Both agents get `AGENTS.md` and `CLAUDE.md` as the rules of your project: put your own
there.

`ringi init` never overwrites a file. It takes the gates, the commands that must pass,
from the scripts `check`, `lint` and `test` of your `package.json`. `ringi.config.mjs` is
the profile of your project; Ringi runs only when it is committed.

Copy `tasks/example-task.md`, for example to `tasks/free-shipping.md`, and describe one
change in its sections (see [Task file](docs/architecture.md#task-file)). Name each
required check exactly as in the profile. Commit the task file; otherwise it is part of
the change that is checked. Then:

```sh
ringi run tasks/free-shipping.md --dry-run   # prints the plan, starts no agent round
ringi run tasks/free-shipping.md
```

For `npx`, a dev dependency or a checkout, see [Installation](docs/cli.md#installation).

## Three ways to use it

Every review calls a model and costs money or quota.

### 1. Hooks in Claude Code or Codex

You work with your agent as usual, and Ringi checks the change by itself. When there are
findings or a failed gate, the agent gets one correction round.

- **Claude Code:** the check runs when a subagent ends with changed files, and the main
  chat gets the verdict. Changes that the main chat makes itself are checked only
  together with those of a subagent.
- **Codex:** the check runs when a turn of the main chat ends with changed files. Your
  messages are the task, and you get the verdict.

Add `hosts` to the [profile](#profile), commit it, and run one of these:

```sh
ringi init --host claude   # writes .claude/settings.json; commit it
ringi init --host codex    # writes .codex/hooks.json; commit it, then trust the hooks in Codex
```

If the file exists, `ringi init` leaves it as it is and prints what to add. **Silence is
not approval: only a message that starts with `Ringi: APPROVE` is.** Setup and limits are
in [docs/agent-hosts.md](docs/agent-hosts.md), also for [another agent
host](docs/agent-hosts.md#by-hand).

### 2. `ringi run`

Ringi starts an agent that writes the change from your task file, runs the gates and
then the review. Any finding, however small, goes back to the writer, for at most 3
rounds in all. A failed gate stops the run. With `--checkpoint`, a run that stopped
because of a failed gate, a time limit or Ctrl+C can go on with `--resume <runId>`, but
only while the files are exactly as the last checkpoint recorded them. If you changed the
code, start a new run or use `--review-only`. After a resume the gates and the review
always run again. See
[Checkpoints and resume](docs/cli.md#checkpoints-and-resume).

### 3. Review only

```sh
ringi run tasks/free-shipping.md --review-only
```

This runs the gates and one review on the uncommitted changes in your working tree,
without a writer: for a change made by hand or for a second opinion. Without an
uncommitted change it stops with `INVALID_TASK`, also with `--dry-run`. Nothing may be
staged, and any finding stops the run. See [Review only](docs/cli.md#review-only).

## What the verdict says

| Verdict | Where | Meaning |
| --- | --- | --- |
| `APPROVE` | everywhere | The gates passed and the review has no findings. Some documentation tasks have [no review](#how-it-works). |
| `NEEDS YOU` | hooks | Findings or a failed gate remain after the correction round. You decide. |
| `NO VERDICT` | hooks | The check could not be completed, for example because of the time limit or a commit in between. The message gives the code and the reason. |
| `STOPPED` | `ringi run` | The run ended without approval. The report has a stable [code](docs/contract.md#stop-codes), such as `CHECK_FAILED` or `HUMAN_DECISION_REQUIRED`; the terminal shows `NEEDS DECISION`, `FAILED` or `CANCELLED`. |

The Codex hook also says `NOTHING TO CHECK` when no uncommitted change is left. Next to
the verdict you see:

- The open findings: how severe, where, what is wrong and what to do.
- [What the reviewer saw but did not report as a
  finding](docs/architecture.md#what-the-reviewer-did-not-report) (`notReported` in the
  report). It does not change the verdict, and an empty list proves nothing.
- [Time, cost and tokens](docs/architecture.md#what-a-run-cost). These are the figures
  of the agent CLIs, not a bill. The Codex CLI gives no cost, so the cost of a run with
  it is "at least" an amount or "unknown".

The full report is `.agent-review-loop/runs/<runId>/report.json`; the terminal shows at
most 10 findings, shortened, and then this path.

## How it works

This is `ringi run` with the default agents. Thick rings are agents, dashed boxes are
steps of Ringi itself.

```mermaid
flowchart LR
  T[Task file] --> P[Preflight]
  P --> W((Implementer<br/>default: Codex CLI))
  W --> I[Integrity checks]
  I --> G[Gates<br/>from profile]
  G --> N[Read-only<br/>snapshot]
  N --> R((Independent reviewer<br/>default: Claude Code CLI))
  R -->|zero findings| A[APPROVE]
  R -->|findings| W
  G -.->|"docs-minor / docs-descriptive<br/>(review NOT_REQUIRED)"| A
  P & I & G & R -.->|violation| S[STOPPED<br/>stable code]
  A --> H[Human decides]
  S --> H
  classDef agent stroke:#6e7781,stroke-width:4px
  classDef runner stroke:#6e7781,stroke-width:1px,stroke-dasharray:5 3
  classDef human stroke:#6e7781,stroke-width:2px
  class W,R agent
  class P,I,G,N runner
  class A,S,H human
```

- **The writer** works in your real working tree, in the sandbox without network of its
  CLI. Its `git` allows only a list of read-only subcommands (their options are not
  checked), and its `npm` or `pnpm` only the checks of the task. These guards cover only commands found through `PATH`.
- **Ringi** runs the gates itself, after the writer, outside that sandbox, with your
  permissions and network access. They can run code that the writer wrote. Ringi stops when the branch, `HEAD`, dependency files or checked files
  change where they must not, or when a new string looks like a secret. What the writer
  says about its own work does not count as proof.
- **The reviewer** gets a read-only copy, the full diff and the results of the gates.
  The built-in one has only the tools `Read`, `Glob` and `Grep`. With
  [`reviewLanes`](docs/profile.md#reviewlanes) up to 4 reviewers with different focus
  run in parallel; there is always one writer.
- **You** decide after 3 rounds with findings left, when the writer rejects a finding or
  asks a question, and always before publishing.

**Exception:** a task whose optional section `Task class` says `docs-minor` or
`docs-descriptive` gets no review.
`APPROVE` then means only that the `docs` gates passed, and the change may touch only
`README.md` and Markdown files under `docs/`. These are the defaults; see
[`taskClasses`](docs/profile.md#taskclasses).

With the hooks your own agent is the writer, so the sandbox and the guards for the
writer do not apply. Details: [docs/architecture.md](docs/architecture.md).

## What Ringi does not do

- It does not commit, push, open pull requests or merge. It also does not repair or
  revert anything after a stop: the changes stay for you to inspect.
- `APPROVE` is not a proof that the change is correct or secure. The reviewer is a model
  and can miss a problem. Look at the change before you publish it.
- It is not a sandbox. It relies on the sandbox of the writer's CLI.
- The hooks are a convenience, not a security control: an agent with your rights can go
  around them.
- It does not see changes in files that Git ignores, apart from some files of the
  package manager, or in directories such as `dist` and `coverage`.
- It finds secrets by patterns, so it can miss one. It has no cost limit.

More limits are in [SECURITY.md](SECURITY.md#what-the-runner-does-not-guarantee).

## Other commands

- `ringi sabotage <task.md>` plants small bugs in a temporary copy of your change and
  shows which ones your gates miss. It calls a model only with `--review`, which shows
  whether the reviewer finds the missed ones. See [docs/sabotage.md](docs/sabotage.md).
- `ringi verify <runId>` checks the evidence that a run recorded, and its report, for
  later changes. It does not prove that the record is authentic, even with the signing
  key that the first run with `--checkpoint` creates: the writer and the gates run as
  you and can read the key. See [docs/ledger.md](docs/ledger.md).
- `ringi ci classify` and `ringi ci aggregate` choose light or full checks for a pull
  request in GitHub Actions from its real diff and give one required check. They use no
  model and no secret. See [docs/ci.md](docs/ci.md).
- `ringi ci review` is optional: a model reviews the pull request in CI. It needs a
  secret, so read the [threat model](docs/ci.md#threat-model) first.

## Profile

`ringi.config.mjs` lists the only commands that Ringi may run as gates, and settings
such as the agents and their models:

```js
export const PROFILE = {
  checks: {
    'npm run lint': { program: 'npm', args: ['run', 'lint'], timeoutMs: 5 * 60_000 },
    'npm run test': { program: 'npm', args: ['run', 'test'], timeoutMs: 20 * 60_000 },
    'git diff --check': { program: 'git', args: ['diff', '--check'], timeoutMs: 60_000 },
  },
  checkSets: {
    base: ['npm run lint', 'git diff --check'], // every task with code
    docs: ['git diff --check'], // documentation tasks
  },
  hosts: { checks: ['npm run test'] }, // the hooks run these and the base set
};
```

An unknown key or a wrong value stops the run before any agent starts. All fields, among
them `implementer`, `reviewer`, `requiredGateRules`, `reviewLanes`, `regressionProof`
and `prompts`, are in [docs/profile.md](docs/profile.md).

The profile chooses the agents. Both built-in modules are experimental: not all of their
guarantees are checked against the real CLIs, and on Linux none with a real model.

| Built-in module | Writer | Reviewer |
| --- | --- | --- |
| `codex` (Codex CLI) | experimental, default | no |
| `claude` (Claude Code CLI) | experimental, [not for untrusted tasks](docs/architecture.md#claude-code-as-implementer) | experimental, default |

On Linux the Codex writer needs a system that lets the sandbox of Codex start. The Ubuntu
26.04 machines of GitHub do. Ubuntu 24.04 blocks it by default, and the run stops before
the writer starts; `ringi doctor` tells you so beforehand (see [Codex on
Linux](docs/providers.md#codex-on-linux)). Other CLIs can be added as [provider
modules](docs/providers.md).

## Status and contributing

The project is at an early stage. See [CHANGELOG.md](CHANGELOG.md) for the versions,
[docs/contract.md](docs/contract.md) for what stays the same until the next major
version, and [docs/migration-2.0.md](docs/migration-2.0.md) if you come from 1.x.

[CONTRIBUTING.md](CONTRIBUTING.md) explains the setup, the tests and pull requests, and
[docs/good-first-issues.md](docs/good-first-issues.md) has small tasks to start with.
Plans are in [ROADMAP.md](ROADMAP.md). The [code of conduct](CODE_OF_CONDUCT.md)
applies. Report a vulnerability as [SECURITY.md](SECURITY.md) says.

## License

Copyright 2026 Daniel Komór. Licensed under the Apache License 2.0; see
[LICENSE](LICENSE) and [NOTICE](NOTICE).
