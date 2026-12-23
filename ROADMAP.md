# Roadmap

Goal: a public repository of Ringi Gate that, after `npm install` and one
command, gives a working fail-closed agent pipeline on someone else's
project, with a README that shows what the code does today rather than what
is planned.

Everything below "Later (after 2.0)" is a plan, not a feature. The
[README](README.md) and [docs/](docs/) describe only what is implemented.

## Done

- Standalone core. `package.json` (Node.js 24 or newer, no runtime
  dependencies beyond Node.js built-ins, `typescript` as a development
  dependency only), a default project profile at the binding point
  (`scripts/agent-review-profile.mjs`), core tests that run on their own.
- Gate registry as profile configuration. `checks`, `checkSets` and
  `requiredGateRules` in the project profile, with fail-closed validation.
- Argv shape allowlist for gates. Allowed argv shapes for pnpm and git gate
  checks; pnpm checks always executed as
  `pnpm [--filter <package>] run <script>`; rule codes with the `_GATE`
  suffix.
- Task schema in the profile. `taskSchema` with required and optional
  sections, aliases and `taskSchemaVersion` in the report. Prompt texts moved out of the core into
  `scripts/agent-review-prompts.mjs`; profiles cannot change them.
- Task quality classes in the profile. `taskClasses` and
  `docsCandidatePolicy` in the profile, with core invariants (review may be
  skipped only for documentation-only classes).
- Neutral roles and provider adapters. Roles `implementer` and `reviewer` in
  the profile and the report, defined by their requirements; adapters for
  the Codex CLI and the Claude Code CLI as the default implementer and
  reviewer settings.
- The Claude Code CLI as an implementer (experimental). A profile may select
  `implementer.provider: 'claude'`: print mode without approval prompts,
  read-only tools in analysis, Bash only inside the CLI's offline sandbox, no
  user configuration, schema-checked output and explicit session resume,
  accepted CLI versions checked in preflight; the core fingerprints the Git
  directory around every round (see
  [docs/architecture.md](docs/architecture.md#claude-code-as-implementer)).
  The default implementer setting of the profile is `codex`.
- An open provider interface. A provider contract
  (`scripts/providers/contract.mjs`): roles with task modes, command and
  environment building, result and session reading, host preflight
  (required for the implementer, optional for the reviewer; the built-in
  `codex` and `claude` modules restrict only platforms), and a
  security declaration (`enforced` with its mechanism, or `not-supported`)
  for each safety guarantee, with `stable`/`experimental` stability and
  known limits. Role rules in the core refuse an `implementer` whose
  declaration does not mark the sandbox, network blocking, prompt-free
  operation and the other writer guarantees as `enforced`, or that has no
  preflight, and a `reviewer` that does not declare read-only tools. The
  declaration is the module's self-report: the core does not verify that a
  CLI keeps its sandbox, network blocking or approval settings, and its
  scan of the argv is a list of known bypass patterns, not a guarantee;
  review of the module is the guarantee. Independently of the declaration
  the core enforces the isolated environment, the guards, the Git directory
  fingerprint and private index for modules from a profile, the session
  rule, model and task mode checks, and argv taken as a frozen copy.
  `codex` and `claude` moved to modules on this contract without a change
  of behaviour. A profile can pass further modules in `providerModules`
  (objects, never paths); the core validates them and keeps its own checks.
  A conformance suite checks any module without a CLI or model; a template
  provider for a fictional CLI is in `examples/providers/`. No adapter for
  another real CLI is included. See [docs/providers.md](docs/providers.md).
- `ringi init`, `ringi doctor`, `ringi run`. One command (`bin/ringi.mjs`,
  installed from the npm package `ringi-gate` from 0.1.0 or run with
  Node.js from a checkout) for any Git
  repository: `init` writes `ringi.config.mjs` (gates inferred from
  `package.json`) and an English task template and never overwrites a file;
  `doctor` runs read-only checks with the runner's own preflight functions;
  `run` is the runner with the profile from `ringi.config.mjs` at the
  repository root. The profile is loaded once with a SHA-256 fingerprint of
  it and its local imports; a change during the run stops it with
  `PROFILE_MODIFIED`. `node scripts/agent-review-loop.mjs` works as before.
  See [docs/cli.md](docs/cli.md).
- Runner messages in English, with Polish as a localization. Every runner
  message for a person comes from a message catalog (`scripts/messages/`),
  English by default, Polish with `locale: 'pl'` in the profile. With
  `'pl'` full runs, the terminal output and the CLI parser are identical to
  the runner before the catalog (a test compares them with the code of that
  version), apart from texts that name the role instead of a provider. Stop codes
  and report field names are unchanged.
- English agent prompts and task headings. The profile's `locale` also
  selects the writer and reviewer prompts and the default task schema:
  `'en'` (default) prompts are neutral about providers, models and projects
  and quote English section names; the default schema has English canonical
  names with Polish aliases. With `'pl'` prompts and schema are the previous
  ones, apart from naming the role instead of a provider. Stop codes, report fields and agent result schemas
  are unchanged.
- Name and license. The project is Ringi Gate (package name `ringi-gate`,
  the command stays `ringi`), licensed under the Apache License 2.0
  (`LICENSE`, `NOTICE`).
- Integrity checks after the gates and the review. The Git directory
  fingerprint, the private index (against a new one built from `HEAD`) and
  the project profile are compared again after the gates and after the
  review (`UNEXPECTED_GIT_MUTATION`, `PROFILE_MODIFIED`). Preflight refuses
  symbolic links among the `.git` entries the fingerprint reads; without a
  private index a core Git command stops (`INTEGRITY_CHECK_FAILED`).
- Implementer process watch (best effort). While the implementer CLI runs, the
  default process runner reads the process table, kills the processes and
  process groups it saw when the CLI exits, and stops with
  `IMPLEMENTER_PROCESS_SURVIVED` when one survived or the table cannot be
  read. A process that escapes between two readings is not found (see
  [SECURITY.md](SECURITY.md#what-the-runner-does-not-guarantee)).
- Stricter provider argument checks. More refused `codex` `-c` overrides and
  options, `claude --settings` checked on parsed JSON (sandbox, network and
  plugin keys), a `claude` reviewer argv without `--tools` refused, and more
  reserved program names (`scripts/providers/`).
- npm package layout. `package.json` lists the packaged
  files in `files`; `scripts/ringi-package.test.mjs` checks the `npm pack`
  file list and installs the packed tarball offline with npm and pnpm in a
  synthetic repository.
- Runner fingerprint. The runner records the SHA-256 of every module it
  imports when it loads and stops with `RUNNER_MODIFIED` when one changes
  during the run; reports have a `runner` field. `ringi doctor` warns
  (`runner-location`) when the runner lies inside the repository, for
  example in `node_modules`.
- CI and release workflows. `.github/workflows/test.yml` runs `npm ci` and
  `npm test` on Linux and macOS with Node.js 24;
  `.github/workflows/release.yml` publishes to npm with provenance on a
  `v*` tag, behind the `release` GitHub environment, through npm trusted
  publishing, without an npm token, from the version after 0.1.0.
- Release 0.1.0. `package.json` has version `0.1.0` and
  `"private": false`; version 0.1.0 is published by hand, without
  provenance.
- Public repository at
  [github.com/kxmskx/ringi-gate](https://github.com/kxmskx/ringi-gate).
- Role names instead of provider names. Report stages `implementer`,
  `post-implementer` and `reviewer`; CLI options `--implementer-model` and
  `--implementer-effort`; log, dashboard and prompt texts name the role.
  Implementer requirements and stability criteria, equal for every module,
  are in [docs/providers.md](docs/providers.md#stability).
- An agent CLI that exits before reading its whole prompt. The runner no
  longer crashes on `EPIPE`; a failing exit stays the agent's own failure,
  and an exit with 0 without the whole prompt read stops with
  `PROCESS_ERROR`.
- Review only. `ringi run <task> --review-only` sends the uncommitted
  changes through the gates and a single independent review without
  starting the writer; any finding stops with `HUMAN_DECISION_REQUIRED`.
  See [docs/cli.md](docs/cli.md#review-only).
- Checkpoints and resume (opt-in). `ringi run <task> --checkpoint` saves a
  signed checkpoint after every phase; `--resume <runId>` continues a
  stopped run when the task, profile, runner, branch, `HEAD` and working
  tree match, skipping only the writer of the interrupted round: the gates
  and the review always run again. Only an allowlist of stops is resumable.
  See [docs/cli.md](docs/cli.md#checkpoints-and-resume).
- Run ledger. Every run appends the evidence of its phases to a hash-chained
  `ledger.jsonl`, signed with the checkpoint key when it exists;
  `ringi verify <runId>` checks it against the key and the report. The
  ledger documents a run and is never a source of trusted state. See
  [docs/ledger.md](docs/ledger.md).
- Review lanes (opt-in). `reviewLanes` in the profile runs 1 to 4
  reviewers in parallel on the same read-only snapshot, each with the
  guarantees of a single reviewer and a validated focus appended to the
  fixed prompt, then merges their findings by `findingId` and stops when a
  lane has no valid result. See
  [docs/architecture.md](docs/architecture.md#review-lanes).
- Context packages per review lane (opt-in). A lane's `paths` give it a
  read-only file with the part of the diff for its files and the names of
  every changed file, on the same complete snapshot; the runner stops before the
  reviewers when a changed file belongs to no lane. The report and the
  ledger measure each lane's prompt size and diff files. See
  [docs/profile.md](docs/profile.md#context-packages-paths).
- Risk routing, part 1 (opt-in). `routing.rules` in the profile picks, per
  task class, the implementer effort, the review profile, the review lanes
  and added checks, all from the profile's own lists and with a reason, and
  escalates to the strictest matching rule (of another class or an
  escalation rule), only ever upwards, when the candidate touches named
  paths. Other keys of `routing` are reserved for part 2.
  The options still win; the report and the ledger show the routing. See
  [docs/profile.md](docs/profile.md#routing).

- Contract review before 1.0. [docs/contract.md](docs/contract.md) lists
  what 1.0 promises (CLI, profile keys, report fields, STOP codes, ledger
  events, provider modules) and what stays outside; contract tests pin the
  lists against the code.

- Release 1.0: the contract in [docs/contract.md](docs/contract.md) is
  frozen; after it, a breaking change needs a major version (and, for the
  report, `schemaVersion` 2). The provider-specific names stay as
  deprecated aliases until 2.0; the built-in providers stay `experimental`.

- CI adapter for GitHub Actions, part 1 (1.1.0): `ringi ci classify`
  chooses the `docs` or `full` lane from the real diff of a pull request,
  fail-closed; `ringi ci aggregate` is the one required check; the example
  workflow and the CI budget policy are in [docs/ci.md](docs/ci.md). No
  model and no secret in CI.
- CI adapter, part 2 (1.1.0): `ringi ci review` with `ci.review`
  (opt-in), under the threat model of [docs/ci.md](docs/ci.md#threat-model):
  the secret in an `environment` with required reviewers, the base as the
  only code of the review job, the pull request as data; its evidence
  (`ci-review.json`, report and ledger, a job summary, `ringi verify`), a
  budget per workflow run (attempts and time; across runs, the approval of
  the environment) and the measurement for routing;
  the aggregator requires the review and can compare the lane jobs' checks;
  the example workflow uploads the evidence as an artifact with a pinned
  `actions/upload-artifact`.
- Prompts as configuration, part 1 (1.2.0): `prompts` in the profile
  (opt-in) adds the project's guidance for the writer and the reviewer in a
  quoted section of its own before the original task, after every fixed
  rule, which it cannot change; the report, the dry-run plan and the ledger
  carry only its SHA-256 (`promptGuidance`), and `ringi verify` checks it.
  See [docs/profile.md](docs/profile.md#prompts).
- 2.0 (breaking, 2.0.0): the provider-specific aliases of 1.x are
  removed (`--codex-model`, `--sol-effort`, the report fields `sol`,
  `review`, `rounds[].codex`, `rounds[].claude` and their execution keys,
  the dry-run `agents.codex*` and `agents.claude*`); the round's
  `implementer` and `reviewer` carry the output and the execution; STOP
  codes name the role; report, plan and ledger have `schemaVersion` and
  `ledgerVersion` 2. The terminal dashboard is a presenter behind one
  presentation boundary. See [docs/migration-2.0.md](docs/migration-2.0.md).
- `ringi sabotage`: planted bugs in a copy of the change, for the gates alone
  (2.1.0), for the reviewer (`--review`, 2.3.0), for several review profiles
  side by side (`--review-profiles`, 2.4.0) and with a misleading comment above
  the bug (`--misleading-comments`). See [docs/sabotage.md](docs/sabotage.md).
- What the reviewer saw and did not report (`notReported`): a required list in
  its answer, shown to a person also after `APPROVE`, without an effect on the
  result. See [docs/architecture.md](docs/architecture.md#what-the-reviewer-did-not-report).

## Later (after 2.0, not implemented)
- Provider modules for other agent CLIs, each with a checked security
  declaration and conformance fixtures from the real CLI, on the open
  provider interface.
- Risk routing, part 2 (open decision): a model as coordinator that
  proposes a routing within the profile's rules, only if measurements of
  part 1 show a gain. Expensive and publication decisions stay with a
  human.
- Token and cost measurements of review lanes, once a reviewer provider
  reports them to the runner.
- Remaining hardening of the core; small items are listed in
  [docs/good-first-issues.md](docs/good-first-issues.md).
- Entry point and branding. The presentation boundary is done (2.0.0):
  one flow for both entry points, the terminal dashboard as the built-in
  presenter `terminal`, the `createPresenters` hooks next to it (see
  [docs/architecture.md](docs/architecture.md#presentation-boundary)).
  Open: a second built-in presenter or a profile key to choose one, only
  if a project needs what `--no-animation`, `--json` and `createPresenters`
  do not give (for example a quiet CI mode with only the final summary).
- Built-in roles that meet the stability criteria and can be declared
  `stable`; see [docs/providers.md](docs/providers.md#stability). Probes
  on macOS are described in
  [docs/providers/probes/](docs/providers/probes/). Open: probes on Linux
  for every role; `codex`: `/etc/zshenv`, which the shell of commands
  still reads (a probe with a `.zshenv` showed that a `PATH` change there
  puts its directories before the guard directory, and it can export
  variables), the user configuration check, and a check of the sandbox
  start (the Codex CLI help documents no setting that makes the CLI fail when its
  sandbox cannot start), each with its criterion in
  [docs/providers.md](docs/providers.md#what-the-codex-implementer-lacks);
  `claude` implementer: probes of
  the user configuration directory, project settings files, hooks and MCP
  servers, and evidence of tool output beyond the model's report; `claude`
  reviewer: whether a project `.claude/settings.json` in the reviewed copy
  reaches the reviewer's environment, and evidence of the available tools
  beyond the model's report.
- Prompts as configuration, part 2: guidance for the `analysis` mode,
  if a project needs it (the key stays reserved). Part 1 is in 1.2.0.
- Tests split into a generic part and synthetic example repositories
  (Node.js/pnpm first).
- npm projects: a check of the npm program itself, as Corepack gives for pnpm,
  and the linked install strategy. npm projects are supported; see
  [docs/profile.md](docs/profile.md#npm-projects).
- Agent hosts: a verdict for a single subagent under Codex. Codex 0.179.0
  encrypts the brief of a subagent, so a hook cannot tell what the subagent was
  asked to do. The hooks for Claude Code (a verdict for each subagent) and for
  Codex (a verdict for each turn of the main chat) are implemented; see
  [docs/agent-hosts.md](docs/agent-hosts.md).
