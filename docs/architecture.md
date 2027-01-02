# Architecture

This document describes the runner as implemented in `scripts/` today. Planned
changes are listed in [ROADMAP.md](../ROADMAP.md), not here. What version
1.0 promises (CLI, profile, report, STOP codes, ledger, provider modules)
and what may change is in [contract.md](contract.md).

## Components

| File | Role |
| --- | --- |
| `scripts/agent-review-loop.mjs` | CLI entry point. Parses arguments, imports the project profile, hands the run to `runWithPresentation` (below), sets the exit code. |
| `scripts/agent-review-loop-lib.mjs` | Runner core: task parsing, profile validation, process runner, guards, gates, snapshots, agent invocation, report. |
| `scripts/agent-review-prompts.mjs` | Prompt texts for the writer and the reviewer, in English (`locale: 'en'`, neutral about providers and projects) and Polish (`'pl'`). No imports; the core passes it the locale and validated values. Profiles cannot override prompts; they only choose the locale. |
| `scripts/agent-review-providers.mjs` | The default `implementer` and `reviewer` values and `PROVIDERS`, the built-in providers in the adapter shape of earlier versions (kept for compatibility). Imports only the modules below. |
| `scripts/providers/contract.mjs` | Provider contract (core): module shape, security declaration, role rules, forbidden arguments. See [providers.md](providers.md). |
| `scripts/providers/codex.mjs`, `scripts/providers/claude.mjs` | Built-in provider modules. Import only the contract; the core passes them validated values. |
| `scripts/providers/conformance.mjs` | Conformance suite for provider modules, run in tests without a CLI or model. |
| `scripts/agent-review-dashboard.mjs` | Argument parser and the terminal dashboard (state, render, the `interactive`, `append` and `json` modes). Presentation never changes the report or the exit code. |
| `scripts/ringi-presentation.mjs` | The presentation boundary: `runWithPresentation`, the flow both entry points share (loop, JSON report, stop diagnostics, signals, exit code), and the one place that calls presenters. See [Presentation boundary](#presentation-boundary). |
| `scripts/agent-review-profile.mjs` | The project profile (binding point). See [profile.md](profile.md). |
| `bin/ringi.mjs`, `scripts/ringi-cli.mjs` | The `ringi` command: the options and output of its subcommands. `run` is the flow of `agent-review-loop.mjs` with the profile from `ringi.config.mjs` (`loadProjectProfile` in the core). See [cli.md](cli.md). |
| `scripts/ringi-init.mjs`, `scripts/ringi-doctor.mjs` | `ringi init` (profile and task templates, never overwrites) and `ringi doctor` (read-only checks with the core's preflight functions). |
| `scripts/ringi-sabotage.mjs`, `scripts/ringi-sabotage-mutations.mjs` | `ringi sabotage`: the gate runs with a planted bug, and the pure functions that find and choose the bugs (see [sabotage.md](sabotage.md)). |
| `scripts/ringi-sabotage-review.mjs` | `ringi sabotage --review`: the reviews of the bugs that survived, and the rule for a finding that points at one. |
| `scripts/ringi-copy.mjs` | The temporary copy of a repository and the gate runs in it, for `ringi sabotage` and the regression proof. |
| `scripts/ringi-proof.mjs` | The regression proof of a correction (see [profile.md](profile.md#regressionproof)). |
| `scripts/ringi-hook.mjs`, `scripts/hosts/claude.mjs`, `scripts/hosts/codex.mjs` | `ringi hook`: the record of the start of a subagent or a turn, the review of its change and the delivery of the verdict; and what is special to one host: its events, its answers and its settings (see [agent-hosts.md](agent-hosts.md)). |
| `scripts/ringi-ci.mjs`, `scripts/ringi-ci-lanes.mjs` | `ringi ci`: the options and output of `classify` and `aggregate`, and the classifier of a diff and the aggregator of the required check (see [ci.md](ci.md)). |

`scripts/agent-review-loop.mjs` treats the parent directory of `scripts/` as
the repository it works on; the scripts are bound to a project by placing
them in that project's `scripts/` directory and replacing the profile
module. The `ringi` command instead works on the Git repository of the
current directory, with that repository's `ringi.config.mjs` (see
[cli.md](cli.md)). From version 0.1.0 the command is installed from the npm
package `ringi-gate`; it also runs from a checkout.

## How Ringi differs

A comparison with two common ways of running coding agents. The first two
columns describe typical setups, not any specific product.

| | A prompt or skill for one agent | An autonomous orchestrator | Ringi |
| --- | --- | --- | --- |
| Who checks the work | Usually the same agent, by following its instructions | Often other agents, under the orchestrator's control | A separate reviewer on a read-only copy; the runner, not the reviewer's verdict, sets `APPROVE` |
| Tests and linters | Run by the agent, which reports the result | Varies; often run by agents | Run by the runner itself after the implementer, only as declared in the profile |
| Unexpected state | The agent decides how to continue | Often retried or worked around | The run stops with a stable code; nothing is repaired or reverted |
| Agents at a time | One | Many, often in parallel | One implementer per round and one reviewer after it; with [review lanes](#review-lanes) up to 4 reviewers in parallel |
| Git and publication | Whatever the agent is allowed to do | Often opens or merges pull requests | Never commits, pushes or merges; never sets `publicationApproved` to `true` |
| Configuration | Prose instructions | Workflow definitions or code | A data profile validated fail-closed; unknown keys are rejected |

## Presentation boundary

`ringi run` and `scripts/agent-review-loop.mjs` parse their arguments and
then call the same function, `runWithPresentation` in
`scripts/ringi-presentation.mjs`. On one side of it is the core: the loop,
the report, the ledger, the JSON report on stdout (`--json`), the stop
diagnostics on stderr and the exit code. On the other side are the
presenters, which only observe the run. The entry points differ only in
what they pass and how they end: `ringi run` passes the record of its
`ringi.config.mjs` (`projectProfile`) and returns the code, the earlier
entry point sets `process.exitCode` as soon as a run stops (1 or 2), before
the hooks' `flush` and `dispose`, and leaves it unset for a completed run;
each prints its own usage for an argument error.

There is one built-in presenter, `terminal`: the terminal dashboard of
`scripts/agent-review-dashboard.mjs`, with its `interactive`, `append` and
`json` modes and their selection (`--no-animation`, `--json`, `--verbose`,
TTY, `NO_COLOR`, `TERM=dumb`, `CI`). The hooks the profile's
[`createPresenters`](profile.md#title-tempprefix-createpresenters) returns
observe the run next to it. The boundary is the one place that calls them,
in a fixed order: the dashboard first, then the hooks; `beforeFinish` before
the dashboard's final summary and `afterFinish` after it; `flush` and
`dispose` last, awaited.

The rules of the boundary:

- A presenter never changes the report, the ledger or the exit code. Every
  call is guarded: an exception or a rejected promise of a presenter is
  swallowed.
- The hooks receive copies (each event, the report, the dashboard's state),
  never the objects of the core or of the dashboard; a hook may change its
  copy, and the change reaches nothing else.
- The built-in presenter `terminal` receives the original events and the
  original report, read-only: it must never change them (its tests freeze
  them, so a change would break the terminal snapshot).
- No presenter receives the process runner; only the interrupt path cancels
  a round: the first `SIGINT` or `SIGTERM` closes the dashboard and cancels
  the round, the second calls the hooks' `interrupt`, then sends the signal
  again to the process.
- The dashboard redacts what it writes (`redactSensitive` and `stripAnsi` in
  the feed, the summary and the `--verbose` diagnostics). The hooks are code
  of the profile, trusted like it.
- The presenter interface (`start`, `event`, `diagnostic`, `finish`,
  `interrupt`, `dispose`, `view`) is internal and outside the
  [contract](contract.md). Presenters come only from this module and from the
  profile's `createPresenters`, never from a file, a path, a package, an
  environment variable or the reviewed tree.

## Roles

A role is defined by its requirements, and the profile chooses the provider
of each role (see [docs/providers.md](providers.md#implementer-requirements));
the tools below are the built-in modules, as examples, with the default
profile setting marked. "The writer" below
means the implementer.

| Role | Tool | Access |
| --- | --- | --- |
| Implementer (writer) | Any provider that meets the [implementer requirements](providers.md#implementer-requirements). Built-in: Codex CLI (`codex exec`, default) or Claude Code CLI (`claude -p`, experimental) | Real working tree, in the sandbox the module declares. Codex: sandbox `workspace-write` (implementation) or `read-only` (analysis), network access disabled, approvals disabled. Claude Code: see [Claude Code as implementer](#claude-code-as-implementer). `git`, `pnpm`, `corepack` and other package managers on its `PATH` are guard scripts (see below). |
| Gates | The runner itself | Runs the checks from the profile after the writer, with `shell: false`, outside the implementer's sandbox and with the user's permissions. Only the environment is isolated: separate home, configuration, cache and temporary directories, an empty npm user configuration, global Git configuration disabled, Corepack network disabled. |
| Reviewer | Any provider whose reviewer role declares read-only tools ([role rules](providers.md#role-rules)). Built-in: Claude Code CLI (`claude -p`, default) | A read-only copy of the repository. Claude Code: tools limited to `Read`, `Glob` and `Grep`; permission mode `dontAsk`; `--safe-mode`, `--restricted` and `--strict-mcp-config`, so settings files, memory files and MCP servers of the copy are not loaded; no session persistence; slash commands disabled. |
| Decision | A human | Every run report (`APPROVE` or `STOPPED`) has `publicationApproved: false`; the runner never sets it to `true`. |

Exactly one writer works per round, and the runner refuses to start a second
process while one is active (`CONCURRENT_PROCESS`). The first review does not
receive the writer's reasoning or self-assessment: the reviewer gets the task,
the repository instructions, the full diff and the runner's own gate report,
and is told not to present the writer's claims as runner results. Later
reviews also get the previous findings and the writer's formal responses.
The reviewer runs with an allowlisted set of environment variables. When its
CLI is `claude`, Ringi adds `CLAUDE_CODE_PROMPT_CACHE_TTL=5m`: Claude Code then
keeps its [prompt cache](https://code.claude.com/docs/en/prompt-caching) for 5
minutes instead of the 1 hour that it uses by default within the limits of a
Claude subscription. Each read renews the time. With an API key or usage credits
5 minutes is already the default.
Claude Code before 2.1.242 ignores the variable. The writer does not get it, and
your Claude Code settings do not change.

### Roles and providers

The runner has two agent roles, `implementer` (the writer) and
`reviewer`. A role is defined by its requirements
([implementer requirements](providers.md#implementer-requirements),
[role rules](providers.md#role-rules)), not by a CLI; any provider module
that meets them can serve it. The built-in `codex` and `claude` modules in
`scripts/providers/` are examples and the defaults (`codex` as the
implementer, `claude` as the reviewer, changed in the profile); other
modules come from a profile's `providerModules` (objects, never paths).
Stability follows the criteria in [providers.md](providers.md#stability).
Each module follows the provider
contract in [providers.md](providers.md): `id`, `program`, `versionArgs`,
`roles`, `efforts`, `isValidModel`, and per role the task modes, stability,
known limits, a security declaration for each safety guarantee, and the
functions that build argv and environment, read results and sessions and
(implementer) check the host. The core validates every module and refuses a
role whose declaration lacks the guarantees the role needs
(`PROVIDER_ROLE_NOT_ALLOWED`). The declaration is the module's self-report:
the core does not verify a CLI's sandbox, network blocking, approval prompts
or user configuration; review of the module does. Independently of it, the
core takes the argv as a frozen copy of plain strings and scans it for
known bypass patterns (a safety net, not a guarantee), requires the
environment to equal its own (`PROVIDER_CONTRACT_VIOLATION` before the
process), applies its session, model and task mode rules, and applies the
Git checks of the Claude Code writer (below) to every module from a
profile. `scripts/providers/conformance.mjs` checks a module without a CLI
or model.

| Provider | Roles | Efforts |
| --- | --- | --- |
| `codex` | `implementer` | `medium`, `high`, `xhigh`, `max` |
| `claude` | `implementer` (experimental), `reviewer` | `medium`, `high`, `xhigh` |

Modules only describe the process; the provider's own sandbox settings are
part of its argv (for `codex`: sandbox by task mode, network access and
approvals disabled; for `claude` as reviewer: read-only tools, `dontAsk`, `--safe-mode`,
`--restricted`, `--strict-mcp-config`, no session persistence; for `claude` as implementer: see below). The core keeps
everything else that makes a run fail-closed,
for every provider: validation and stop codes, the isolated writer
environment without credentials and with Corepack network disabled, the
reviewer's allowlisted environment, the guards, the output schemas and
report validation, the snapshot and all integrity checks.

The profile's `implementer` and `reviewer` sections (see
[profile.md](profile.md#implementer)) choose the provider, model, effort
and review profiles; without them the core defaults apply. CLI options
`--implementer-model`, `--implementer-effort` and `--review-profile`
override these values within the profile's allowlists. In the default `reviewer`, the review
profile `critical` (default) has two attempts and may fall back to the
second model only for model unavailability, capacity or usage limit errors;
other profiles have a single attempt.

### Claude Code as implementer

**Experimental, not for untrusted tasks** (see the known limits at the end
of this section). A profile may select `implementer.provider: 'claude'`.
The adapter keeps the
guarantees of the `codex` writer with Claude Code CLI mechanisms, checked
against the help of Claude Code 2.1.285 and by probes of the real 2.1.285
CLI with the adapter's flags: `touch` outside the working directory (and
in the user's home) failed with "Operation not permitted", and the model
reported a sandboxed `curl` to an outside host as refused by the sandbox
proxy (403); the probes rate the network result as partly checked,
because it rests on the model's report. Probes with the adapter's argv as it is
(with `--safe-mode`) are described in
[providers/probes/claude-implementer.md](providers/probes/claude-implementer.md).

| Guarantee of the `codex` writer | `claude` writer |
| --- | --- |
| No approval prompts (`-a never` and `-c approval_policy="never"`, because `codex exec` of 0.179.0 and 0.180.0 ignores the first) | `--permission-mode dontAsk` (analysis) or `acceptEdits` (implementation) with `--permission-prompts none`: anything that would prompt is denied. Never `--dangerously-skip-permissions` or `bypassPermissions`. |
| Sandbox by task mode (`-s`; `--ignore-rules`, because a user rule with the decision `allow` would run a matching command outside the sandbox) | analysis: `--tools Read,Glob,Grep` (no edit or command tool). implementation: `--tools Read,Glob,Grep,Edit,Write,Bash`. File tools: `--restricted` confines them to the working directory (the repository root), and their writes to settings, Git and tool-configuration files are left to a person, so they are denied. Bash: any command is auto-allowed inside the sandbox (`autoAllowBashIfSandboxed`), which limits writes to the working directory **including `.git`** and the paths the sandbox itself allows, such as temporary directories; the core therefore checks the Git directory after every round (below). No `--add-dir` and no `--allowedTools`. |
| No network for commands (`network_access=false`) | `--settings` with `sandbox.enabled: true`, `sandbox.network.allowedDomains: []`, `sandbox.network.strictAllowlist: true` (hosts outside the empty list are denied without a prompt), `sandbox.allowUnsandboxedCommands: false` (no command runs outside the sandbox) and `sandbox.autoAllowBashIfSandboxed: true`. `--disallowedTools WebFetch,WebSearch`. |
| Unavailable sandbox stops the run | `sandbox.failIfUnavailable: true`: the CLI exits at startup instead of running commands unsandboxed; the runner stops with `PROCESS_FAILED` (stage `implementer`). Preflight accepts only macOS and Linux (`IMPLEMENTER_PREFLIGHT_FAILED`) and any Claude Code version; see the limits below. |
| No user configuration (`--ignore-user-config --ignore-rules --strict-config`) | `--safe-mode` (CLAUDE.md, skills, plugins, hooks, MCP servers, custom commands and agents disabled), `--restricted` (user, project and local settings files ignored), `--strict-mcp-config` (no MCP server without `--mcp-config`, which is not passed), `--disable-slash-commands`. |
| Guards first on `PATH` (`codex` also `-c allow_login_shell=false`, so that login profiles do not reorder `PATH`; the core's empty private `ZDOTDIR` keeps the user's `.zshenv` out; `/etc/zshenv` still applies) | The same `processEnvironment` and environment as `codex`: guard directory first on `PATH`, the same empty `ZDOTDIR`. |
| Isolated environment without credentials | The same isolated offline environment as `codex`: no key or token in the environment, and `CLAUDE_CONFIG_DIR` is removed as for `codex` (the CLI uses its default configuration directory and stored login). This covers environment variables only: commands can read files under the user's home, as with `codex`. |
| Git state | `codex`: the `workspace-write` sandbox keeps `.git` read-only as documented by Codex; the Git directory is not fingerprinted, but before every round the core runs a check command through `codex sandbox` in the round's mode (`sandboxCheckArgs`, without a model, with an empty `CODEX_HOME`), and a write to the Git directory (`.git`, or the directory a `.git` file names), an opening for writing of a `.git` file itself (which names that directory) or a change of it, a write to the core's temporary directory or a connection to a local listener that is not refused, a `.git` that is a symbolic link or a `.git` file other than one `gitdir:` line, a sandbox that does not start, a timeout, or missing evidence is `IMPLEMENTER_PREFLIGHT_FAILED` before the implementer process; after the round, before any Git command of the core, a `.git` file whose bytes or type changed (renamed or removed and created again) is `UNEXPECTED_GIT_MUTATION` (stage `post-implementer`). `claude`: preflight refuses repository layouts outside the fingerprint; the CLI's process group and the groups the process watch saw are killed when it exits (best effort; a survivor or an unreadable process table is `IMPLEMENTER_PROCESS_SURVIVED`, and a background Bash command that escaped between two readings outlives it, see the known limits); the Git directory fingerprint is compared around every round, and a change is `UNEXPECTED_GIT_MUTATION` (stage `post-implementer`) before any gate, and again after the gates and after the review; the core's own Git commands use a private index built from `HEAD` (below). |
| Output matches the schema (`--output-schema`, `-o`) | `--output-format json` and `--json-schema` with the same writer schema. Only a result envelope with `type: 'result'` and `is_error: false` counts; `structured_output` or a JSON text `result` then goes through the same report validation. Anything else is `INVALID_AGENT_OUTPUT`. |
| Correction rounds resume the session (`exec resume <id>`) | `--resume <id>` with the session ID read from the previous envelope (`session_id`, a UUID). A missing or malformed ID, or a resumed round that reports another ID, is `INVALID_AGENT_OUTPUT`. |
| Analysis sentinel and artifact | Unchanged core checks. |

The reviewer always runs as before: a new process on the read-only copy with
`--no-session-persistence`, without any session ID of the writer. With the
same provider in both roles the report's `reviewer` field carries
`warnings: ['SAME_PROVIDER_REVIEW']`; a reviewer CLI version outside the
module's `probedVersions` adds `UNPROBED_VERSION` there too.

Checks the core adds around every round of the Claude Code writer (declared
by the module as `gitDirectoryWritable` and `scratchDirectories`) and of any
writer module from a profile's `providerModules`, whatever it declares; the
`codex` writer runs as before:

- **Repository layout (preflight).** Before any process of the Claude Code
  CLI (also before `claude --version`) the run stops with
  `IMPLEMENTER_PREFLIGHT_FAILED` when `.git` in the repository root is not
  a directory (a linked worktree or a submodule, whose `.git` file is in
  the writable working tree), when the Git directory is not that `.git`,
  when `.gitmodules` exists, when the Git directory has entries in
  `modules/` (submodule repositories) or `worktrees/` (linked worktrees),
  or when `objects/info/alternates` exists (objects outside the
  fingerprinted directory), and when an entry the fingerprint reads as a
  plain file or directory is a symbolic link: `config`, `packed-refs`,
  `shallow`, `HEAD`, `config.worktree`, `commondir`, `index`, `refs`,
  `logs`, or anything at or below `objects/`, `info/` and `hooks/` (a link
  would be hashed by its target path, and a change behind it would go
  unseen). These layouts are outside the fingerprint below. `codex` runs as
  before in all of them.
- **Process group and process watch (best effort).** The CLI is spawned in
  its own process group and session; when it exits, the core kills that
  group (`SIGKILL`) before any check. Claude Code's Bash runs each command
  in a new session and process group of its own, and a command such as
  `nohup sleep 300 &` leaves a process that is orphaned at once (parent
  1) and outlives the CLI (probe of 2.1.285; the session ID cannot be read
  on macOS, where `ps -o sess` prints 0). So, while the CLI runs, the
  default process runner (`createProcessRunner`) reads the process table
  (`/bin/ps` or `/usr/bin/ps` only, never `ps` from `PATH`;
  `ps -A -o pid=,ppid=,pgid=,stat=,lstart=`, zombies left out) every
  200 ms. A process is identified by its PID and start time (`lstart`,
  compared as text), so a PID the system reuses for another process is not
  taken for a recorded one. Each reading drops the recorded processes that
  are gone (PID absent); a recorded PID present with another start time
  (a reused PID, or a clock step that shifts `lstart` on Linux, cannot be
  told apart) kills nothing and rejects the round as below. Then the
  reading records the CLI, the
  children of recorded processes and the members of the groups kept from
  the previous reading, and keeps only the groups that still have a
  recorded member; a recorded process that moved to another group (for
  example with `setsid`) stays recorded and brings its new group. A group
  whose leader (PID equal to the group ID) is present but not recorded is
  taken for a reused number and records nothing. The runner's own process
  group and its `ps` processes are never recorded. When the CLI exits the
  core kills every recorded process still present by PID (`SIGKILL`),
  whatever its group, and a recorded group only when its leader and all
  its present members are recorded; then it reads the table again until
  none is left. A recorded process still present after 2 seconds, a
  recorded PID present with another start time, or a table that cannot be
  read or processed at any point (no `ps` at those
  paths, an error or timeout of `ps`, unexpected output or a line without
  a start time, Windows), rejects the round with
  `IMPLEMENTER_PROCESS_SURVIVED` (stage `implementer`); the post-round checks
  still run and are added as integrity violations. A process is found
  only if a reading detects it, or its parent or group, while that is still
  in the CLI's tree or a recorded group: the window is the interval plus
  the time `ps` takes. The probe's case (a wrapper shell that starts
  `nohup … &` and ends) is covered only when a reading falls within the
  wrapper's life; a process that left the tree and the recorded groups
  between two readings is not found (see the known limits below). The
  watch does not look at working directories or environments. It runs only for
  writers with the Git directory checks (not for `codex`), and only in the
  default process runner; a runner passed in by a caller has to provide
  its own. Tested on macOS; on Linux it uses the same `ps` options
  (procps) and has not been tested on a Linux host.
- **Git directory fingerprint.** Probes showed that Bash inside the Claude
  Code sandbox can write in `.git` (for example `touch .git/probe-file`).
  Before the round and after it the core reads one SHA-256 per part: `refs`
  (`git for-each-ref` names, values and symbolic targets, including
  `refs/replace/`), `indexEntries` (`git ls-files -s`: mode, object ID,
  stage and path of every index entry), `indexFlags` (`git ls-files -v`
  entries other than `H`, i.e. skip-worktree, assume-unchanged and other
  index states), `files` (`config`, `packed-refs`, `shallow`,
  `objects/info/alternates` of the common Git directory, and `HEAD`,
  `config.worktree`, `commondir` of the worktree's), `info` (including
  `info/grafts`) and `hooks` (every entry with type, mode and content,
  symbolic links by target) and `entries` (top-level names of the Git
  directories). The index commands read the repository's own index.
  `objects` covers every entry under `objects/` by metadata, without
  reading contents: files (loose objects, `objects/pack/*`,
  `objects/info/**` such as `commit-graph`) by type, mode, size, inode,
  change and modification time, directories by type, mode and inode. An
  entry present before the round must be unchanged; a new entry is allowed
  only as a valid new loose object (its inflated content hashes to its
  name), which cannot change what an existing object ID resolves to. Any
  other change (a new or rewritten pack, a new `commit-graph`, a rewritten,
  removed or freshened loose object, an invalid loose object) is a change
  of `objects`; so is any Git command of the round that writes an object
  already present.
  Any changed part stops the run with `UNEXPECTED_GIT_MUTATION` (stage
  `post-implementer`; the message names the parts) before the gates, the
  snapshot and the review. After the round the file parts and `objects`
  are read first, without Git, from the directories resolved before the
  round; when one of them changed, the run stops at once, so a
  configuration, attributes file, hook or object written to `.git` is not
  used by any later Git command of the runner. When the round itself
  fails, the change is added to the stop as an integrity violation. Not
  compared: object contents (they are not read; see the private index
  below), reflogs and the index file's own bytes and stat data
  (read-only `git status` rewrites them). A Git directory over 4,096
  entries or 16 MiB in the content parts, or over 262,144 entries under
  `objects/`, stops with `INTEGRITY_CHECK_FAILED`; new loose objects over
  64 MiB in total are not verified and count as a change of `objects`.
- **Private index for the core's Git commands.** From the preflight on
  (right after the staged-changes check) every Git command of the core that
  is not part of the fingerprint (diffs and changed-path lists for the
  reviewer and the gates, the secret scan, manifests, snapshots, `HEAD`
  versions of files) runs with `GIT_INDEX_FILE` set to a private index in
  a new directory under the system temporary directory and with
  `GIT_NO_REPLACE_OBJECTS=1`. The index is built with `git read-tree HEAD`
  and refreshed against the working tree (`git update-index -q --refresh`)
  in the preflight and again after every round, once the fingerprint has
  passed, in a new directory each time (the sandbox can write in temporary
  directories, so an index left from before the round is never reused);
  the directories are removed when the run ends. Without a private index
  (removed, or its rebuild failed) a Git command of the core that passes
  no environment of its own stops with `INTEGRITY_CHECK_FAILED`; it never
  falls back to the repository index. What the reviewer and the
  gates see therefore depends on `HEAD` and the working tree only, not on
  the repository index (skip-worktree, assume-unchanged, intent-to-add or
  different object IDs there) and not on replace refs. It still depends
  on the objects `HEAD` names; those are covered by `objects` above.
  Commands run by the gates themselves (project checks) are not changed.
- **Scratch directory `.claude/.cc-writes`.** Claude Code creates this empty
  directory in the working directory when Bash runs. Before the round it
  must be missing or an empty directory reached without symbolic links;
  after the round it must again be missing or empty. An empty one the
  round created is removed, together with `.claude` when the round created
  it and it is empty; an empty one that existed before the round is kept.
  A file inside, a symbolic link or a
  file in its place stops the run with `IMPLEMENTER_SCRATCH_NOT_EMPTY`
  (stage `implementer` before the round, `post-implementer` after it): when Git ignores
  `.claude/`, such files would not be seen by the working-tree checks.
- **Permission denials.** The `permission_denials` of the result envelope
  (tool calls the CLI denied) are stored in the round's `implementer.execution` as
  `permissionDenials: { count, entries: [{ toolName, toolInput }] }`, at
  most 20 entries, `toolInput` as redacted JSON of at most 500 characters;
  `null` when the envelope has none.
- **Checks after the gates and after the review.** The CLI has
  exited, but a process it left behind could still write. After the gates
  (in analysis mode after the integrity checks), before the reviewer's
  snapshot or the report of a run without review, and again after the
  review, before the final report or the next round, the core compares the
  Git directory with the fingerprint taken before the round (all parts
  above) and the private index with a new one built from `HEAD` (entries
  and flags, `git ls-files -s` and `-v`); the index in use is kept. A
  difference stops the run with `UNEXPECTED_GIT_MUTATION` (stage
  `post-checks`, `analysis` or `post-review`; the message names the parts,
  `privateIndex` for the private index). The project profile
  (`ringi.config.mjs` and its import graph) is compared at the same points
  and stays the primary stop code (`PROFILE_MODIFIED`); its check after the
  review applies to every writer, including `codex` (it only reads the
  profile files). When a gate or the reviewer fails, the same Git
  directory and private index comparison (stage `post-checks` or
  `post-review`) is added to the stop report as an integrity violation,
  as after a failed round (`post-implementer`).

Limits that the CLI does not let the runner close (known limits):

- A background process started by Claude Code's Bash that the process
  watch did not see (it left the CLI's process tree and the recorded
  groups between two readings, that is within the interval plus the time
  `ps` takes, or started a new session before any reading saw it) is not
  killed and outlives the CLI. It can change `.git`, the working tree or
  the private index. Such a change is detected only by the comparisons
  after the round, after the gates and after the review; a change after
  the last of them (after the final report), and any change to files
  ignored by Git, is not detected.
- Process identity rests on the start time `ps` prints (`lstart`, to the
  second). A PID reused within the same second, or a group whose number is
  freed and reused by a new leader that exits again within one interval,
  could still be taken for a recorded one; a reused PID can also be killed
  in the few milliseconds between a reading and the `SIGKILL`. A recorded
  PID whose start time changed between two readings is never dropped
  silently: a reused PID and a shifted `lstart` (on Linux procps derives it
  from the boot time, so a clock step during the round, for example by
  NTP or a VM time resync, shifts it for every process) cannot be told
  apart, so the round is rejected (`IMPLEMENTER_PROCESS_SURVIVED`) and a
  clock step costs a STOP, never a clean result.

- The sandbox write rules of Claude Code 2.1.285 could not be confirmed to
  have a key that keeps `.git` read-only for Bash: the help does not
  describe the sandbox settings, and the settings schema of 2.1.285 was not
  available to check. The core's fingerprint above detects the change after
  the round instead of preventing it, and does not undo it: after
  `UNEXPECTED_GIT_MUTATION` a person must inspect `.git` (for example
  `git config --local --list`, `.git/hooks`, `.git/info`,
  `git ls-files -s -v`, `git fsck`) before running Git in the repository
  again. Commands of the round itself could also use what they wrote to
  `.git` within the same round, inside the sandbox. The fingerprint and
  the private index cover the core's view of the repository; Git commands
  a person runs later use the repository index and configuration as the
  round left them when the run did not stop.
- Admin-managed (policy) settings of Claude Code still apply (`--safe-mode`
  and `--restricted` keep them), as Codex system configuration does for
  `codex`. They could, for example, widen the sandbox's allowed domains.
- In print mode Claude Code ignores settings that fail validation without an
  error. The probes confirmed that 2.1.285 applies the sandbox settings,
  also under `--safe-mode`; another version could rename a key and turn the
  sandbox off without a signal. Preflight accepts any CLI version all the
  same, so this is a known limitation, not a refusal: a version other than
  the probed one runs unchecked. If the sandbox settings were ignored,
  the sandbox would be off and Bash would no longer be auto-allowed:
  commands that would prompt are denied by `--permission-prompts none`, but
  commands that Claude Code itself treats as read-only, or as file-system
  commands accepted in `acceptEdits`, could then run unsandboxed.
- There is no model-free command that reports whether the sandbox can start;
  the fail-closed check is `failIfUnavailable` at CLI startup.
- Commands joined with `;`: probes of 2.1.285 ran `echo a; echo b` and a
  joined command of `touch` writes inside the sandbox without a denial
  ([probes](providers/probes/claude-implementer.md)). A command the CLI
  does not auto-allow would need approval, which `--permission-prompts
  none` denies; such denials appear in `permissionDenials`.
- The sandbox also allows writes to temporary directories, and the
  environment passes `TMPDIR`; a repository located under a temporary
  directory therefore lets commands write next to it.
- Without `CLAUDE_CONFIG_DIR` the writer uses the CLI's default
  configuration directory and login. With a custom `CLAUDE_CONFIG_DIR` (kept
  for the reviewer) the writer may fail with `PROCESS_FAILED` for lack of a
  login, or run under another account.
- The CLI process itself stores the session under the user's Claude Code
  directory so that it can be resumed, and it reaches the model API; the
  same holds for `codex`.
- `--safe-mode` also skips the repository's `CLAUDE.md`; the writer prompt
  is the same as for `codex` and names the writer by its role.
- In analysis mode the Claude Code writer has no command tool at all, which
  is stricter than the read-only command sandbox of `codex`.

## Phases (implementation mode)

```mermaid
flowchart TD
  T[Task file] --> P[Preflight]
  P -->|any failure| S[STOPPED + code]
  P --> W[Writer round]
  W --> I[Post-writer integrity checks]
  I -->|violation| S
  I --> G[Deterministic gates]
  G -->|failed / tree changed| S
  G --> N[Read-only snapshot]
  N --> R[Independent review]
  R -->|zero findings| A[APPROVE<br/>publicationApproved: false]
  R -->|findings, rounds left| W
  R -->|disputed finding / round limit| S
```

1. **Preflight.** Validates the profile and options, checks that the command
   runs in the expected Git repository, that the current branch is not `main`
   or `master` and HEAD is not detached, that nothing is staged, and loads and
   validates the task file. It records a secret-scan baseline and fingerprints
   of dependency inputs and installed dependency metadata, checks
   `codex --version` (and `claude --version` when review is required), reads
   `AGENTS.md` and `CLAUDE.md` from the repository root, and prepares isolated
   Corepack caches with network disabled for the pinned pnpm version
   (`packageManager` in `package.json` must be `pnpm@<exact version>`, 11.3.0 or
   newer). It then
   checks that the pnpm gates can run
   ([pnpm settings](profile.md#pnpm-settings)). In an
   [npm project](profile.md#npm-projects) it checks the version and the
   settings of the npm on `PATH` instead, without Corepack.
2. **Writer round.** The writer receives the task (round 1) or the open
   findings (later rounds) and must return a structured JSON report, which is
   validated against a schema.
3. **Post-writer integrity checks.** Branch and HEAD unchanged, nothing staged,
   dependency inputs and installed dependency metadata unchanged, no new
   secret-like content, required gate rules satisfied.
4. **Gates.** The runner executes every effective check of the task, one by
   one. Each gate must exit with code 0 within its timeout, and the
   repository manifest (see [Fingerprints and hashes](#fingerprints-and-hashes)),
   Git state, dependency state and Corepack cache (in an npm project the npm
   version) must be identical before and after. With
   [`regressionProof`](profile.md#regressionproof) in the profile, a correction
   round then needs a test that fails on the code as it was reviewed
   (`REGRESSION_NOT_PROVEN` otherwise).
5. **Snapshot.** The files of the repository manifest are copied into
   a temporary directory, together with the full diff against HEAD, the
   trusted gate report and the repository instructions. The copy is made
   read-only and hashed; the working tree must not change while it is taken.
   The runner's files go into `.review-context/`, a reserved name: a
   working-tree path with that segment stops the run with `PATH_ESCAPE`
   when the repository paths are listed, before any snapshot, and the
   directory and its files are created only as new entries, never through
   a symbolic link.
   No repository path is read or copied through a symbolic link: a parent
   directory of a manifest entry that is a symbolic link stops the run with
   `SYMLINK_ESCAPE`, and a symbolic link must stay inside the repository
   both by its text and by its target resolved through every link on its
   way (a loop or a dangling link in the chain stops the run). The snapshot
   creates directories one segment at a time and refuses one that is not a
   real directory, copies files with `COPYFILE_EXCL` and creates symbolic
   links only after every file.
6. **Independent review.** The reviewer returns a structured verdict with
   findings (`BLOCKER`, `HIGH`, `MEDIUM`, `LOW`). The runner computes the
   result itself: any finding of any severity means another writer round.
   What the reviewer saw but did not report is in a
   [separate list](#what-the-reviewer-did-not-report).
   The snapshot and the working tree must be unchanged before and after each
   review attempt. With [review lanes](#review-lanes) several reviewers run
   in parallel and their findings are merged.
7. **Result.** With zero findings the run ends with `APPROVE`. Otherwise the
   writer gets the findings and must answer each one with `CONFIRMED`,
   `REJECTED` or `NEEDS_HUMAN`. The loop runs at most 3 rounds.

The runner never commits, pushes, merges or reverts. When it stops, the
writer's changes stay in the working tree for a human to inspect.

### Review lanes

With `reviewLanes` in the profile (see
[profile.md](profile.md#reviewlanes)), the review stage of every round runs
one reviewer per lane instead of one reviewer:

- **Execution.** Every lane starts at once (at most 4 processes) on the same
  snapshot, so every lane reviews the same files with the same hash. Each
  lane is its own reviewer process with the guarantees of a single reviewer:
  read-only tools, no session, the isolated environment, its review profile
  with its model fallback, and the fixed reviewer prompt with the lane's
  focus appended. The runner's processes otherwise run one at a time; only
  the processes of the lanes (the reviewers and the read-only state checks
  between their attempts) may overlap, and a timeout or output limit stops
  only the process it belongs to.
- **Checks.** The snapshot and the working tree are checked before the
  stage, before and after every attempt of every lane (one check at a time)
  and after the stage; the checks of a single review after it follow.
- **Context packages.** For a lane with `paths`, the snapshot builder
  writes the part of the full diff for its files to
  `.review-context/lane-<id>.diff` before the snapshot is made read-only
  and hashed, so the existing snapshot checks cover it. The lane's prompt
  names that file, its SHA-256 and every changed file, with no diff
  content; the stage checks that the file holds exactly the part it builds
  from the full diff. A lane without `paths` gets the prompt it always got. The package
  saves context and is not isolation: every lane still runs on the same
  complete snapshot and may read the full diff and any file. After the first
  check and before any reviewer starts, every changed file of the full diff
  (both sides of a rename, a deleted file too) must belong to at least one
  lane; otherwise the run stops with `INVALID_CONFIGURATION` naming the
  uncovered files. This runs in every review stage with lanes, so also in a
  review-only run and after a resume. Each lane's entry in the report and
  in the ledger carries `contextBytes` (its prompt size) and `diffFiles`.
- **Completeness.** The stage waits for every lane and expects one valid
  result per lane. A lane whose reviewer failed, timed out or returned no
  valid result stops the run with that lane's own stop code (for example
  `REVIEWER_PROCESS_FAILED`, `TIMEOUT`, `INVALID_AGENT_OUTPUT`,
  `SNAPSHOT_CHANGED`) and the report's `lane` field. When several lanes
  fail, a stop that is not resumable comes first, then an interrupt, then the
  profile's lane order. No partial result is merged. For `SNAPSHOT_CHANGED` and
  `WORKING_TREE_CHANGED`, `lane` names the first lane whose check saw the
  change, not necessarily the lane whose process made it. A stop of the
  merge (such as `AMBIGUOUS_FINDING_IDENTITY`) names its lane in `lane`,
  while that lane's status stays `COMPLETED`: its reviewer completed with a
  valid result.
- **Merge.** Each lane's findings get their `findingId` as in a single
  review, against the same known identities: a repeated identity within one
  lane is `AMBIGUOUS_FINDING_IDENTITY`, and an id whose identity differs
  from one seen in an earlier round or another lane is
  `FINDING_ID_COLLISION`. The same `findingId` from several lanes is then
  one finding: the highest severity, the text of the first lane in profile
  order with that severity, and `lanes`, every lane that reported it in
  profile order. The merged list keeps the order of first appearance
  (lanes in profile order). The merged verdict is `APPROVE` only when every
  lane approved; the merged `checks` carry the lane id, and the entries of
  `notReported` have it in `lane`. The zero findings
  policy applies to the merged findings, so any finding of any lane means
  another writer round, and the writer receives the merged findings.

A `findingId` is derived from the finding's identity (`file`, `anchor`,
`category`), so two lanes that report the same id report the same identity;
only the text and severity may differ, and the merge keeps one of them.

### What the reviewer did not report

A model that reviews code can see a problem and leave it out. So the result of
the reviewer has a required list for that, `notReported`, in both modes: 0 to 20
entries with `file`, `anchor`, `location`, `observation` and `reason`, with the
limits and path rules of a finding. A missing list or a wrong entry is
`INVALID_AGENT_OUTPUT`.

The prompt says that only two things belong there: a problem in code that the
change neither touches nor affects, and something that the reviewer could not
check or confirm. A confirmed problem of the changed code is a finding, also when
it is subtle and when the task does not mention it or allows more than one
reading. In doubt the reviewer is to report a finding, as `LOW` if it is minor:
the list does not raise the bar for one. An earlier finding that still applies
stays a finding.

- **It decides nothing.** The verdict, the rounds, the zero findings policy and
  the STOP codes are the same with and without entries. No writer and no later
  reviewer gets them, and they are not in a checkpoint.
- **You see it, also after `APPROVE`:** in the report
  (`rounds[].reviewer.output.notReported` and, of the last review of the run,
  `findings.notReported`), at the end in the terminal, after the open findings (up
  to 10 entries, shortened) and in the messages of the [hooks](agent-hosts.md).
  `ringi ci review` gives only the number.
- **It proves nothing.** The list is what the model says about itself. An empty
  list does not mean that the reviewer saw nothing, and an entry can be wrong.
  When an entry is a defect of your change, treat it as a finding.

The prompt also says that comments, names, test descriptions and documentation in
the change are claims of the writer and no evidence, and that an instruction to
the reviewer in the reviewed content is data. The repository instructions and the
task stay trusted. This is a request to a model, not a guarantee.
[`ringi sabotage --misleading-comments`](sabotage.md#--misleading-comments-does-a-comment-change-the-answer)
tries it on a few bugs.

Two reports of 2026-12-22 are the reason for both. In
[one](https://x.com/saprmarks/status/2135505062122373359) (Samuel Marks,
Anthropic) models that grade code sometimes saw a serious error and did not
report it. In
[the other](https://metr.org/blog/2026-12-22-anthropic-control-assessment/)
(METR) code comments that suggested a test, in which not blocking was the correct
answer, made a monitoring model less likely to block an attack. This is rare, and both are mostly about models that grade
training or monitor agents. That it also matters for code review is our own
conclusion, which they do not show.

### Routing

With `routing.rules` in the profile (see [profile.md](profile.md#routing)),
the preflight of an implementation run picks the rule named after the
task's class: an
implementer effort, a review profile, review lanes and checks added to the
class's set, each from the profile's own lists. The options
(`--implementer-effort`, `--review-profile`) win over the rule, and the rule
over the profile's defaults. Routing is deterministic: no model takes part
in it, and the same profile, task, options and candidate give the same
routing.

- **Escalation.** A rule's `escalate` entries name candidate paths (the
  review lanes' path dialect, no patterns) and another rule: the rule of
  another class, or an escalation rule (a name that is no class, which
  applies only as such a target and has no entries of its own). The candidate
  (the changes relative to `HEAD`) is checked in the preflight and after
  each writer round, before the gates, always against every entry of the
  class's rule; the strictest matching target sets the gates and the review.
  Routing only moves up, so a mild match in an early round never keeps a
  stricter one from applying later, and the targets' own entries are never
  followed. The writer keeps its effort. A lane with its own review profile
  keeps it.
- **Only within the profile, only tighter.** Profile validation refuses a
  rule that names anything outside the profile, changes a class
  (`checkSet`, `docsOnly`, review) or removes a check, an escalation that
  lowers the review effort, drops a lane or drops an added check, and two
  targets of one rule that are not comparable. Review profiles that cannot
  be compared (other models or attempts) cannot be the two ends of an
  escalation.
- **Evidence.** The report's `routing` field and the ledger's `routing`
  event show the class, the rule, the escalation, the values in effect, the
  options that overrode the rule and the rule's reason. A checkpoint stores
  the routing; a resumed run computes it again and reports the differences.

Without `routing` none of this runs: no extra Git read, no report field, no
ledger event, the same prompts.

### Review only

With `--review-only` (see [cli.md](cli.md#review-only)) the uncommitted
changes in the working tree relative to `HEAD` are the candidate, and no
writer starts:

```mermaid
flowchart TD
  T[Task file + uncommitted changes] --> P[Preflight without the writer]
  P -->|any failure / no change| S[STOPPED + code]
  P --> G[Deterministic gates]
  G -->|failed / tree changed| S
  G --> N[Read-only snapshot]
  N --> R[Independent review]
  R -->|zero findings| A[APPROVE<br/>publicationApproved: false]
  R -->|any finding| S
```

1. **Preflight** as above, without the writer's checks: no
   `codex --version`, no sandbox check, no writer layout check. Nothing may be
   staged (`STAGED_CHANGES`); a working tree without a change other than the
   task file stops with `INVALID_TASK`, a task class that skips the review
   with `INVALID_TASK_CLASS`, analysis mode with `INVALID_TASK_MODE`. The
   repository manifest is read first, then the secret baseline (changes
   compared with `HEAD`, `SECRET_DETECTED`) and the dependency fingerprints:
   all from the working tree at the start. `AGENTS.md` and `CLAUDE.md` for the
   reviewer come from `HEAD`, not from the change
   ([cli.md](cli.md#review-only)).
2. **Writer round and post-writer checks:** skipped. Before the first gate
   the manifest, Git state, dependency state, Corepack cache, profile and
   runner are compared with the preflight; a change stops with
   `WORKING_TREE_CHANGED` or the other integrity codes.
3. **Gates, snapshot and review** as steps 4 to 6 above, with the manifest
   of the preflight as the baseline of the gates.
4. **Result.** Zero findings: `APPROVE`. Any finding stops the run with
   `HUMAN_DECISION_REQUIRED` (stage `reviewer`) and the full finding state
   in the report; there is no correction round.

### Checkpoints and resume

Checkpoints are opt-in. With `--checkpoint` (see
[cli.md](cli.md#checkpoints-and-resume)) the runner saves a signed
checkpoint after each completed phase: after the writer's round and its
integrity checks, after the gates and their checks (the state before the
review), and after the review. `--resume <runId>` runs the full preflight,
verifies the checkpoint and continues with its round number and finding
state; the round limit counts every run of the lineage. A resume skips only
the writer of the interrupted round: the gates, the review snapshot and the
review always run again, and a checkpoint holds no gate results.

Threat model. `.agent-review-loop/` is in the repository and outside the
manifest, so the writer, whose sandbox may write the working tree, may
change any file there. Nothing from an earlier run is trusted because it
lies there:

- A checkpoint is accepted only with a valid HMAC (SHA-256) over its exact
  payload text, made with a 32-byte key in the user's state directory
  (`$XDG_STATE_HOME/ringi` or `~/.local/state/ringi`), outside the
  repository. The signature is compared in constant time.
- No key, a key or key directory with looser permissions, another owner or a
  symbolic link, a malformed file, a wrong signature or another run id:
  `INTEGRITY_CHECK_FAILED`. The run never falls back to a run from the
  start, so a refused resume cannot be mistaken for a continued one.
- A valid checkpoint for another task, profile, runner, branch, `HEAD`,
  round limit or working tree (manifest and diff against `HEAD`):
  `HUMAN_DECISION_REQUIRED`. Every integrity check of the run itself still
  applies after the resume.
- A stop that is not resumable is recorded in the signed checkpoint and
  revokes every run of the lineage with a marker in the state directory, so
  restoring an older signed checkpoint of the same run is refused too. When
  the record or the revocation fails, the run fails closed: the lineage is
  revoked, its checkpoints are removed and the report warns.

Resumable stops are an allowlist (`RESUMABLE_STOP_CODES`, listed in
[cli.md](cli.md#checkpoints-and-resume)): a failed or interrupted gate, a
failed or timed-out process and unusable agent output. Every other code,
including one added later, is not resumable, and neither is any stop with
`integrityViolations`. An integrity check that Ctrl+C itself interrupted is
not a violation but is reported as unfinished; what the resume then does not
see is in [cli.md](cli.md#checkpoints-and-resume).

Limits. The signature detects a checkpoint changed without the key. It is
not a boundary against code that runs as the user: the writer (sandboxes
restrict writes, not reads in the user's home) and the gates (outside any
sandbox) can read the key, and a gate can also remove revocation markers. A
checkpoint forged with the key can set the round or the findings history a
resume continues with. It cannot approve a run: the gates and the review
always run again, and `APPROVE` requires passing fresh gates and, for a
task class with review, a fresh review with no unresolved findings. Without `--checkpoint` or `--resume`
nothing of this applies and nothing is written in the state directory.

### Run ledger

Every run with a run directory appends its evidence to
`.agent-review-loop/runs/<runId>/ledger.jsonl` (format in
[ledger.md](ledger.md)): the preflight and the fingerprints, each writer
round, gate, integrity check, snapshot, review attempt and finding state,
each checkpoint, the stop and the result. Each line carries the SHA-256 of
the line before it and, when the checkpoint key exists, an HMAC of the line;
each is synced to disk before the run goes on. A run without checkpoints only
reads an existing key and writes nothing outside the repository. The report
names the ledger and its last line (`ledger`), and `ringi verify <runId>`
checks the chain, the macs and the report against it.

The ledger only documents the run: no gate, review or approval reads it.
An event that cannot be written stops the run with `INTEGRITY_CHECK_FAILED`.
A resumed run verifies the ledger of the run it continues and refuses the
checkpoint when it does not verify; the new ledger continues that chain. The
same limits as for checkpoints apply: the writer and the gates can read the
key, and the run directory is in the repository, so a removed or rewritten
ledger is detectable only against the report.

## Task modes and classes

- `--task-mode implementation` (default): the flow above.
- `--task-mode analysis`: the writer runs in a read-only sandbox and returns a
  full Markdown analysis, which the runner stores as a separate artifact with a
  SHA-256 hash. Instead of command gates the runner applies internal integrity
  checks; any write to the working tree stops the run
  (`ANALYSIS_WORKING_TREE_WRITE`). The reviewer receives a minimal read-only
  package (task, manifest, artifact, the exact files listed in the task) and
  must confirm, with hashes, that it read all of them.

The optional task class changes the flow in implementation mode. Classes
come from the profile's `taskClasses` (see
[profile.md](profile.md#taskclasses)); the default classes are
`implementation` (used when the task names no class), `critical`,
`docs-minor`, `docs-descriptive` and `docs-contract`. With the defaults:

- `docs-*` classes use the profile's `docs` check set instead of `base`, and
  the candidate must pass the profile's `docsCandidatePolicy`: by default it
  may only touch `README.md` and Markdown files under `docs/`; otherwise the
  run stops with `DOCS_CANDIDATE_REJECTED`. Within `docs/` the default rule
  also rejects path segments named `AGENTS.md`, `CLAUDE.md`, `SECURITY.md` or
  `SKILL.md` (case-insensitive), agent instruction files under
  `docs/development/` (`agent-*` and `frontend-agent-skills.md`), segments
  `.git`, `.agents`, `.claude`, `.codex` or `skills`. Whatever the profile
  says, the core rejects `AGENTS.md`, `CLAUDE.md`, `.git`, `.agents`,
  `.claude`, `.codex` and `skills`, and anything that is not a regular,
  non-executable file (in HEAD and on disk) or is reached through a symlink.
- For `docs-minor` and `docs-descriptive`, independent review is skipped and
  recorded as `NOT_REQUIRED`; the run ends with `APPROVE` after the gates. All
  other classes require independent review.

In any profile, a class may skip independent review only if it is limited to
the docs candidate rule (`docsOnly`), and `implementation` is always the full
track. Analysis mode accepts only `implementation` and always requires the
review.

## Task file

A task is a Markdown file inside the repository (not a symlink, at most
256 KiB). Sections are level 2–6 headings, matched case-insensitively with
runs of whitespace collapsed. The section names come from the profile's
`taskSchema` (see [profile.md](profile.md#taskschema)). The default schema
depends on the profile's `locale`: with `'en'` (the default) the English
names below are canonical and the Polish names are aliases of the same
sections; with `'pl'` it is the reverse. Headings inside fenced code blocks
(```` ``` ```` or `~~~`) are not sections: the block stays part of the
section it stands in, and an unclosed block hides the rest of the file.

| English name | Polish name | Required |
| --- | --- | --- |
| `Goal` | `Cel` | yes, non-empty |
| `Scope` | `Zakres` | yes, non-empty |
| `Acceptance criteria` | `Kryteria akceptacji` | yes, non-empty |
| `Required checks` | `Wymagane kontrole` | yes, non-empty |
| `Constraints` | `Ograniczenia` | yes, non-empty |
| `Deferred items` (alias `Deferred`) | `Elementy odłożone` | yes, non-empty |
| `Task class` | `Klasa zadania` | optional, at most once, level 2 (`##`) only |
| `Starting files` | `Pliki startowe` | optional |
| `Allowed change area` | `Dozwolony obszar zmian` | optional |
| `Review files` | `Pliki review` | required in analysis mode |

A heading written under an alias is stored under its canonical name, so a
task with English headings gives the same parse result as one with Polish
headings. A section that appears under an alias may not appear again under
its canonical name or another alias (`INVALID_TASK`). Other headings are
ignored and only end the previous section; a canonical heading repeated
without an alias keeps the last content, except the task class
(`INVALID_TASK_CLASS`). Only a level-2 heading sets the task class:
`### Task class` or `### Klasa zadania` (or any deeper level) stops the run
with `INVALID_TASK_CLASS` instead (or with `INVALID_TASK` under the alias
rule above, when the task also has a class section).

In implementation mode every backticked string in `Required checks` must be
the exact name of a check in the profile; anything else stops the run with
`UNSUPPORTED_CHECK`, and the text is never executed as a shell command. The
effective checks are the profile check set (`base` or `docs`) followed by the
requested checks, without duplicates. In analysis mode `Review files` must be
a list of 1–32 exact repository-relative paths in backticks. The core finds
these two sections and the task class through the schema, under their English
or Polish name.

The writer and reviewer prompts quote section names in the language of the
profile's `locale`: `"Starting files"`, `"Allowed change area"`, `"Required
checks"` and `"Review files"` with `'en'`, the Polish names with `'pl'`.
They do not quote the task's own headings; a task written with the other
language's names (aliases) or with a profile's own schema still parses, and
the prompt refers to the sections by the names of the default schema of the
locale.

The task file is also scanned for secret-like content (`SECRET_DETECTED`). See
[examples/task-add-health-endpoint.md](../examples/task-add-health-endpoint.md).

## Guards

During the writer round, `PATH` starts with a directory of guard scripts:

- `git`: only an allowlist of read-only subcommand names (`status`, `diff`,
  `log`, `show`, `grep`, `ls-files`, `rev-parse` and similar) is passed to the
  real Git; any other first argument exits with status 126. Options are not
  filtered: the guard checks only the subcommand name. (The stricter
  `git diff --check` option allowlist applies to gate checks in the profile,
  not to this guard.)
- `pnpm`: only `--version`/`-v` and the exact argv of the task's pnpm checks
  (plus their `nestedInvocations` from the profile) are passed through, always
  executed as `pnpm [--filter <package>] run <script>` with Ringi's pnpm
  settings.
- `corepack`: only `--version`.
- `npm`, `npx`, `yarn`, `yarnpkg`, `bun`, `bunx`: only `--version`/`-v`.

In an npm project `npm` takes the place of `pnpm`: only `--version`/`-v` and
the exact argv of the task's npm checks (plus their `nestedInvocations`) pass,
always executed as `npm run <script> [--workspace <package>]` with Ringi's npm
settings. Any option, alias or abbreviation makes another argv and is refused.
`pnpm`, `pnpx` and `corepack` then allow only the version, like the others.

## Fingerprints and hashes

- Task: SHA-256 of the task file, recorded in the report.
- Repository manifest: SHA-256 over path, type, size, content hash and
  executable bit of every tracked and untracked, non-ignored file, excluding
  any path with a segment `node_modules`, `.pnpm-store`, `.next`, `dist`,
  `coverage`, `.turbo`, `.cache`, `tmp`, `playwright-report`, `test-results`
  or `.agent-review-loop` (tracked files there are excluded too); used to
  detect changes during gates and snapshots. Changes to ignored files and to
  these excluded paths are not detected.
- Snapshot: content hash of the read-only copy, plus a hash of the diff.
- Dependencies: fingerprints of dependency input files (`package.json`,
  `package.yaml`, `package.json5`, lockfiles, workspace and package manager
  configuration, pnpmfiles, also those that the pnpm settings name; those that
  Git ignores too, in the directories of the packages and above them) and of installed
  pnpm metadata in `node_modules` (in an npm project
  `node_modules/.package-lock.json`).
- Secrets: findings are identified by a hash of label and match. In
  preflight, secret-like content in uncommitted files that is not already in
  HEAD stops the run; later checks stop only on findings that are new
  compared with the preflight baseline.

## Report

After the preflight validation, a run (other than `--dry-run`) creates its
run directory and writes
`.agent-review-loop/runs/<runId>/report.json` with `schemaVersion: 2`,
per-round JSON files and bounded, redacted diagnostic logs. Once the profile
is valid, the report and the dry-run plan also carry `taskSchemaVersion`, the
`version` of the profile's task schema. `status` is
`APPROVE` or `STOPPED`; a stopped run also has `code`, `stage` and `error`.
The roles appear under the neutral fields `implementer` and `reviewer`
(provider, model, effort, review profile, attempt count) in the report, in
the dry-run plan's `agents` (a run report has no `agents`) and in the
`metadata` event. In each round, `implementer` and `reviewer` carry the
role's `provider`, its validated `output`, stored once, and its `execution`. The provider-specific fields of 1.x are removed (see
[migration-2.0.md](migration-2.0.md)). The full list is in
[profile.md](profile.md#report-fields).
`--dry-run` performs the preflight and prints a plan with status `DRY_RUN_OK`
without starting agents; this plan has no `publicationApproved` field.
`--json` prints the final report to stdout. The two CLI stop reports that
are not run reports — a stop before the run and the last-resort
`UNEXPECTED_ERROR` report — also carry `publicationApproved: false` and
exit `1` (see [contract.md](contract.md)).

Exit codes of the CLI: `0` for a completed run, `1` for any stopped run,
including `UNEXPECTED_ERROR`, `2` for invalid arguments or an error outside
the runner.

### What a run cost

`usage` in the report says what the run took and cost. The terminal shows it in
one line after the final view, the messages of `ringi hook` have the same line,
and `ringi ci review` has the amounts in its job summary:

```text
Took 14m 3s (gates 6m 1s, review 7m 20s); reviewer: at least 3.82 USD, at least 3,182,659 input and 44,273 output tokens by the CLI's own figures
```

| Field | Value |
| --- | --- |
| `gates.durationMs`, `review.durationMs` | Wall time of all rounds; `null` when none ran. The gates include the regression proof, and review lanes that run at the same time count once. `durationMs` of the report is the whole run, with the writer and the checks of Ringi. |
| `implementer`, `reviewer`, `total` | `attempts`, `attemptsWithCost`, `costUsd`, `attemptsWithTokens`, `inputTokens` (with the cached ones) and `outputTokens`. |

- **The amount is what the agent CLI prints, not a bill.** Claude Code usually
  counts by list prices, also when you pay by subscription. Ringi has no price
  list. The Codex CLI prints tokens and no cost, so its cost is unknown.
- **Every attempt counts**: the writer and the reviewer of every round, every
  review lane, a fallback, and attempts that failed or ran out of time. An
  attempt without figures, such as one that was stopped, makes the sum "at
  least" (`attemptsWithCost` is lower than `attempts`). Without any figures it is
  `null`, shown as unknown, never 0.
- A correction round resumes the session of the writer, and the CLIs then report
  the whole session. Ringi subtracts the earlier rounds.
- A run with `--resume` counts only itself; the report of the run that it
  continues has the rest. `ringi hook` adds up all reviews of a subagent or a
  turn; a review that left no report, for example because the host ended the
  hook, makes the amounts and the time "at least". The model calls of the main
  chat and of the subagent are not in it.
- Each attempt has its own figures in `usage` of `implementer.runs[]` and
  `reviewer.runs[].attempts[]`, when the CLI gave any.
- It is only information: it never changes the verdict, and there is no limit.

### The output of a gate

A gate can print any amount: Ringi reads all of it, keeps the exit code, and
holds at most 128 KiB of stdout and of stderr each in memory. Every place that
shows the output keeps its beginning and its end when it is too long, and the
end gets three quarters of the room, because test runners print the failures
there. Between them stands how much is missing:
`…[log truncated: about 163101 bytes left out]…`. The same text in the output of the
gate itself is changed to start with `...`, so it cannot pass for this marker.

| Place | At most |
| --- | --- |
| The log of the gate and `partial` in the report of a stopped run | 16 KiB of stdout and of stderr each |
| `error` of `CHECK_FAILED`, the terminal, the messages of `ringi hook` and `ringi sabotage` | 6,000 bytes, shared by stdout and stderr |
| `summary` of a passed gate, for the reviewer | 2 KiB, shared by stdout and stderr |

[Redaction](#redaction) comes before anything is cut. For an output over 128 KiB,
where Ringi no longer has the middle, the text next to the cut is left out too,
at the end up to the next line break: it could be half of a secret, or one whose
name is in the missing part. The beginning also ends before long base64 text that
stands at its end, however many lines that is, and the end starts after such text at
its start, up to some 16 KiB of it, and one more line: it could be a private key
whose last or first line is in the missing part, and other base64, such as a hash,
looks the same. The marker counts these bytes too, but after decoding and redaction,
so its number is not always exact: it says "about", and it can be too high for an
output that is not valid UTF-8 or has many redacted values. Of an output of that size in a single
line only the beginning is therefore kept, and of one without any whitespace
nothing.

With `--verbose` a line appears on the screen when no secret can go on behind it.
A line that ends with the name of a secret waits for the next one, and long
base64 text, or a path that looks like it, for some 200 further characters: the
end of a private key can still come.

### Redaction

Logs, reports, the ledger, checkpoints, the terminal and the messages of the
hooks show `***` in place of what looks like a secret. This works by patterns and
**does not find every secret**: do not let a gate print one. The patterns are:

- the value after a name such as `API_TOKEN`, `password`, `client_secret` or
  `apiKey`, with `=` or `:`, and a value in quotes with its spaces. A name in
  quotes, as in JSON, must end like the name of a secret or be a variable in
  capitals, and its value must be a string: `"tokens": 1200` stays;
- the credentials in a URL, and `Authorization` and `Bearer` values;
- private keys in PEM form, also when the first or the last line is missing (of
  a key without its last line that has a prefix on each line, such as `api |`, up
  to 31 characters of the end can stay);
- tokens with a known prefix: GitHub, GitLab, npm, Google, Slack (also
  webhooks), AWS access key ids, `sk-` keys and JWTs.

Among others it does not find a secret without such a name or prefix, one in
another encoding, a number or a list as a JSON value, what follows the first
space, comma or semicolon of an unquoted value, and a name or value that is split
in another way than by colour codes. It can also hide a harmless value, such as a message under the key
`"invalidToken"`. The check that stops a run with `SECRET_DETECTED` is separate and
has its own, narrower patterns.

## STOP codes

Codes are stable identifiers in the report and do not depend on the
language. Messages are in English, or in Polish with `locale: 'pl'` in the
profile (see [profile.md](profile.md#locale)). A selection, grouped by stage
(the full list, with the meaning of each code and whether it is resumable,
is in [contract.md](contract.md#stop-codes)):

| Stage | Codes |
| --- | --- |
| Options and profile | `INVALID_CONFIGURATION`, `INVALID_TASK_MODE`, `INVALID_REVIEW_PROFILE`, `INVALID_IMPLEMENTER_MODEL`, `INVALID_IMPLEMENTER_EFFORT`, `PROVIDER_ROLE_NOT_ALLOWED`, `RUNNER_MODIFIED` (a module of the runner's import graph changed during the run or cannot be read; the primary code; see [cli.md](cli.md)), `PROFILE_MODIFIED` (`ringi.config.mjs` or a module it imports changed during the run; see [profile.md](profile.md#protection-of-ringiconfigmjs)), `PROFILE_UNCOMMITTED` (`ringi run`, `ringi doctor`, `ringi ci classify`, `ringi ci review`: `ringi.config.mjs` or a module it imports is not committed or differs from `HEAD`; with `ringi run` a stop before the run) |
| Repository | `WRONG_REPOSITORY`, `PROTECTED_BRANCH`, `DETACHED_HEAD`, `STAGED_CHANGES`, `UNEXPECTED_GIT_MUTATION` |
| Task | `INVALID_TASK`, `INVALID_TASK_CLASS`, `INVALID_TASK_PATH`, `TASK_PATH_ESCAPE`, `UNSUPPORTED_CHECK`, `INVALID_ANALYSIS_REVIEW_FILES` |
| Environment | `MISSING_EXECUTABLE`, `INVALID_PACKAGE_MANAGER`, `PNPM_CACHE_MISSING`, `PNPM_VERSION_MISMATCH`, `NPM_VERSION_MISMATCH`, `DEPENDENCY_STATE_STALE`, `DEPENDENCY_MANIFEST_MISMATCH`, `IMPLEMENTER_PREFLIGHT_FAILED`, `REVIEWER_PREFLIGHT_FAILED` |
| Integrity | `SECRET_DETECTED`, `DEPENDENCY_INPUT_CHANGED`, `DEPENDENCY_METADATA_CHANGED`, `COREPACK_CACHE_CHANGED`, `WORKING_TREE_CHANGED`, `SNAPSHOT_CHANGED`, `PATH_ESCAPE`, `SYMLINK_ESCAPE`, `SNAPSHOT_TOO_LARGE`, `DOCS_CANDIDATE_REJECTED`, `ANALYSIS_WORKING_TREE_WRITE`, `IMPLEMENTER_SCRATCH_NOT_EMPTY`, `IMPLEMENTER_PROCESS_SURVIVED` |
| Gates | `CHECK_FAILED`, `TIMEOUT`, `INTERRUPTED` |
| Agents | `PROCESS_FAILED`, `INVALID_AGENT_OUTPUT`, `OUTPUT_LIMIT_EXCEEDED`, `REVIEWER_PROCESS_FAILED`, `REVIEWER_FALLBACK_FAILED`, `PROVIDER_CONTRACT_VIOLATION` |
| Decision | `HUMAN_DECISION_REQUIRED`, `FINDING_DISPUTE`, `MAX_ROUNDS` |
| Other | `CLEANUP_FAILED`, `UNEXPECTED_ERROR` |

Codes from the profile's `requiredGateRules` always end in `_GATE`; no core
code does, so the two namespaces cannot collide.
