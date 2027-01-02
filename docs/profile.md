# Project profile

The project profile tells the runner which gate commands exist for a project,
which of them always run, which paths require a specific gate, which
section headings a task file may use, which task classes exist, which
paths a docs-only candidate may touch and which provider, model and effort
the implementer and reviewer roles use. It is the only project-specific
configuration of the runner today.

## Where it lives

A profile comes from exactly one of two places, depending on the entry
point:

- **`ringi` command** ([cli.md](cli.md)): `ringi.config.mjs` at the root of
  the Git repository of the current directory, exporting `PROFILE` or a
  default export (both only if they are the same object). No other path is
  used: not a parent directory above the repository root, not a path from
  an argument, an environment variable or the task. Because Git would take
  the repository from `GIT_DIR` or `GIT_WORK_TREE`, `ringi` refuses to run
  while either is set (`INVALID_CONFIGURATION`; `ringi doctor` fails the
  `git-repository` check). A missing file stops `ringi run` with
  `INVALID_CONFIGURATION` and the hint to run `ringi init`. See
  [Protection of `ringi.config.mjs`](#protection-of-ringiconfigmjs).
- **`node scripts/agent-review-loop.mjs`**: the module
  `scripts/agent-review-profile.mjs` next to the CLI, described below.

The CLI imports `PROFILE` from `scripts/agent-review-profile.mjs`. The file in
this repository contains a neutral default (`pnpm check`, `pnpm test`,
`git diff --check`). A project replaces that module with its own profile.
This CLI loads profiles only from this module. The core also contains a built-in
default profile with the same content, used by library functions when no
profile is passed; the CLI always passes the imported `PROFILE`. The module
does not declare `taskSchema`, `docsCandidatePolicy`, `implementer` or
`reviewer`, so the built-in defaults apply. It declares `taskClasses`: the built-in default classes plus
`policy`, which points to this repository's task quality policy document
(`docs/development/agent-task-quality-policy.md`). That is the only
difference from the built-in default: the core names no policy document, so
without a profile the report field `policy` is `null`.

Every entry point that uses the profile (task parsing, the writer's guards,
the gates, snapshots and the run itself) resolves it through the same
validation. An invalid profile stops the run in preflight with
`INVALID_CONFIGURATION` before any process is started.

A complete synthetic profile is in
[examples/project-profile.mjs](../examples/project-profile.mjs).

### Protection of `ringi.config.mjs`

The profile is code that the runner executes, and it lies in the repository
the writer edits. Today the runner's own files (`scripts/**` with
`scripts/agent-review-profile.mjs`) are protected only by being imported
once, when the CLI starts: a change the writer makes there is not used by
the running process; it is part of the diff the reviewer reads, and it is
outside the docs candidate rule (`.md` files under `README.md`/`docs/` by
default). `AGENTS.md` and `CLAUDE.md` are read once in the preflight (the
reviewer gets that copy; in a `--review-only` run and in the hooks it gets the
files as they are in `HEAD`), and the core excludes them from any docs
candidate, whatever the profile says. `ringi.config.mjs` gets at least this,
and a fingerprint check on top:

- **Committed only.** `ringi run` and `ringi doctor` run only a committed
  profile. Before the import, the runner reads `ringi.config.mjs` from disk
  (`lstat` first, only a regular file, opened without blocking), computes
  its Git blob id itself (SHA-1 or SHA-256, the object format of the
  repository, no filters or `.gitattributes` conversions) and compares it
  with the blob of `HEAD:ringi.config.mjs` and with the file's index entry.
  `git status` is not used: it trusts index flags, `core.fsmonitor` and
  `.gitattributes`. A different blob, a file missing from `HEAD` or the
  index, a `skip-worktree` or `assume-unchanged` flag, a mode other than a
  regular file (`100644`, `100755`), or Git that cannot be read stops
  `ringi run` with **`PROFILE_UNCOMMITTED`** (exit code `1`, stage
  `preflight`) and fails the doctor check `profile-committed`; the file is
  not imported. A missing `ringi.config.mjs`, or one that is not a regular
  file on disk, is left to the load, which refuses it without an import
  (`INVALID_CONFIGURATION`). The Git commands of this check only read the object
  database and the index (`git rev-parse --show-object-format`,
  `git ls-tree`, `git ls-files -s -v`, with `core.fsmonitor=false`,
  `GIT_NO_REPLACE_OBJECTS=1`, `GIT_NO_LAZY_FETCH=1`,
  `GIT_OPTIONAL_LOCKS=0` and literal pathspecs) and start no hook, filter
  or fsmonitor. The modules it imports are known only after the load, so
  they are checked right after it, before any agent process and before the
  dry-run plan, with the same code (in `doctor`: the check `profile`
  fails); their bytes must also be the ones that were loaded. Their code,
  and the code of `ringi.config.mjs`, has then already run. The blob in
  `HEAD` comes from the repository's object database: a writer that can
  write to `.git` could rewrite the history so that `HEAD` holds its
  change. The run in which it does that still stops with
  `UNEXPECTED_GIT_MUTATION` or `PROFILE_MODIFIED`, and the runner reverts
  nothing; after such a stop, check `git log` (and the profile files)
  before the next `ringi run`. `ringi init` commits nothing: commit
  `ringi.config.mjs` (and its modules) before `ringi run`.
- **Loaded once.** `ringi run` loads it before anything else runs, through
  `loadProjectProfile` in the core. The load reads each module file once,
  computes its SHA-256 and hands exactly those bytes to Node.js (module
  hooks), so the evaluated code is the fingerprinted code. Node.js opens
  the file a second time only to determine its module format, without the
  non-blocking open: a FIFO swapped in between the two would block the
  load. Every load tags
  its module URLs with its own query, so no module of another load is
  reused, and after the load the profile's modules may import Node.js
  built-ins only: a later (lazy) import of any file from a profile module
  is refused with `INVALID_CONFIGURATION`.
- **What is fingerprinted.** `ringi.config.mjs` and, recursively, every
  module it imports inside the repository: ES modules and JSON files
  (anything else, for example CommonJS, is refused), at most 64 modules and
  4 MiB together. Imports must be relative paths (`./`, `../`) or Node.js
  built-ins; package names, `#` subpath imports, absolute paths, URLs,
  queries and fragments are refused. `require` (through `createRequire`) of
  anything but a built-in is refused, during the load and later.
- **No other file of the repository is loaded as a module.** While the
  profile loads and for the rest of the process, a file inside the
  repository that is not a fingerprinted module of the profile is refused
  when anything tries to load it as a module (for example `require` from a
  `createRequire` with another base path). The only exception is the
  ringi-gate installation itself, see below.
- **A failed import fails the load.** An import that is refused, does not
  resolve or that Node.js cannot load (for example an unknown file
  extension) while the profile loads stops it with `INVALID_CONFIGURATION`,
  also when the profile catches the error. An optional import of a file
  that does not exist (`try { await import('./local.mjs') } catch {}`) is
  therefore refused: the writer could create that file for the next run.
- **Symbolic links and letter case.** `ringi.config.mjs` and every module
  must be a regular file with exactly that name; each is checked with
  `lstat` before it is opened, so a FIFO, a device or a socket is refused
  (`INVALID_CONFIGURATION`) without blocking, and one that replaces a
  fingerprinted file during the run counts as a change. The path an import names must be the path
  Node.js resolves, and the file must have exactly that name on disk, so an
  import through a symbolic link or with another letter case (on a file
  system that ignores case) is refused when the profile loads
  (`INVALID_CONFIGURATION`). Later, a fingerprinted file reached through a
  symbolic link counts as changed, even with the same content.
- **Imports outside the repository.** Refused, except modules of the
  ringi-gate installation that runs the command (for example its provider
  contract): they are runner code, loaded once like the runner itself, and
  not fingerprinted. Keep the ringi-gate checkout outside the repository
  and outside any directory the writer can write to.
- **Checked again.** The core compares every fingerprint at the end of the
  preflight (stage `preflight`), right after every writer round
  (`post-implementer`: for a failed round or an invalid report or analysis
  artifact before that failure is reported; for a valid report after it was
  validated and, in analysis mode, its artifact saved, together with the
  checks of the repository state), after the gates, also failed ones
  (`post-checks`), and before the review snapshot (`snapshot`). Any
  difference (content, a removed file, a symbolic link) stops the run with
  **`PROFILE_MODIFIED`**, in every task class and task mode, before any gate
  or review that would follow. In addition, once the profile record is
  verified, every stop of the run, whatever stage it comes from, compares
  the fingerprints first; the only exception is `CLEANUP_FAILED` after an
  approved run, which comes after the last of these checks.
  The change itself was never used: the profile in memory is the one loaded
  before the first round. `PROFILE_MODIFIED` is the primary code (only a
  change of the runner's own files, `RUNNER_MODIFIED`, comes before it):
  the failure it displaced (for example `INVALID_AGENT_OUTPUT`,
  `ANALYSIS_ARTIFACT_MISSING`, `CHECK_FAILED`, `WORKING_TREE_CHANGED` when a
  gate changed a tracked profile file, or `HUMAN_DECISION_REQUIRED` when the
  writer asked for a human decision) is listed in `integrityViolations`.
  The runner does not revert the change.
- **Docs candidate.** The fingerprinted files are excluded from the docs
  candidate of `docsOnly` classes (`DOCS_CANDIDATE_REJECTED`), in addition to
  the extension rule, which already excludes `.mjs` and `.json`.
- **Report.** The dry-run plan and every report after the profile record was
  verified and the Git state of its files was read (a report of a failed
  read at that point has no such field) carry
  `projectProfile: { path: 'ringi.config.mjs', sha256,
  files: [{ path, sha256 }], committed, uncommitted }`; `sha256` is the
  SHA-256 of the JSON text of `files`, paths are relative to the repository
  root. `uncommitted` lists the fingerprinted files that are not committed
  at the start of the run (the same byte comparison with `HEAD` and the
  index as in "Committed only"), `committed` is `true` when there is none. `ringi run`
  stops before the run for any of them (`PROFILE_UNCOMMITTED`, see
  "Committed only"), so its reports have `committed: true`; the core itself
  only reports them.

**Known limits.** Path aliases are a known gap: the protection is not
designed for files reached through an alias, for example a symbolic link
in the repository pointing to a checkout of the runner. The default
module loader (`nextLoad`) opens each profile module a second time only
to determine its format; the bytes that run are those read and hashed
first, and swapping the file between the two reads needs a writer process
still running during the load (a FIFO swapped in this way can block the
load).

**Between runs.** The fingerprint protects one run. A change a writer left
behind (for example after a `PROFILE_MODIFIED` stop) is not committed, so
the next `ringi run` stops with `PROFILE_UNCOMMITTED` and `ringi doctor`
fails: `ringi.config.mjs` before it is imported, a module it imports after
the load (its code, and that of `ringi.config.mjs`, has run then). Review
the diff (`git diff HEAD -- <files>`) and revert it, or commit what you
accept, before running again.

Not covered: files the profile reads by other means than `import` (for
example `fs.readFile`, `child_process`, `vm`), code a profile module starts
in a `Worker` thread (module hooks do not apply to other threads), a
`require` of a file outside the repository through `createRequire` with
another base path, and code that a profile module runs on purpose (it is
trusted like any profile). The record passed to the core must be the one
`loadProjectProfile` returned for the same profile object and repository;
anything else is `INVALID_CONFIGURATION`.

## Shape

```js
export const PROFILE = {
  title: 'EXAMPLE WORKFLOW',        // dashboard title
  tempPrefix: 'example-review-',    // prefix of temporary directories
  checks: { /* name -> check definition */ },
  checkSets: { base: [/* names */], docs: [/* names */] },
  requiredGateRules: [/* rules */],
  taskSchema: { /* task sections and aliases */ },
  taskClasses: { /* class name -> class definition */ },
  docsCandidatePolicy: { /* paths a docs-only candidate may touch */ },
  implementer: { /* provider, model and effort of the writer */ },
  reviewer: { /* provider and review profiles of the reviewer */ },
  locale: 'en',                     // language of messages, prompts and the default task schema
  // reviewLanes: optional list of parallel review lanes
  // routing: optional { rules }: per task class and for escalation (effort, review profile, lanes, added checks)
  // prompts: optional { implementer: { guidance }, reviewer: { guidance } }: project guidance in the prompts
  // providerModules: optional list of provider module objects
  // ci: optional { docsPaths, lanes } for ringi ci (the lanes of CI)
  // hosts: optional { checks } for ringi hook (changes under an agent host)
  // regressionProof: optional { severities }: a corrected finding needs a test that was red before
  // createPresenters: optional function returning presentation hooks
};
```

Top-level keys not listed above are rejected. Keys that are omitted take the
value from the built-in default profile.

### `locale`

The language of the runner's messages for a person: stop reasons (`error`,
`resume`) and warnings in the report, stage labels in events, the dry-run
plan's `sequence` and `mutations`, the texts of the built-in task classes,
the terminal dashboard and summary, and the argument parser's errors and
usage. `'en'` (the default when the field is left out) or `'pl'`. Any other
value, including a different letter case, is `INVALID_CONFIGURATION`. The
locale comes only from the profile, never from environment variables
(`LANG` and so on), command-line options or the task.

The locale also selects:

- **the writer and reviewer prompts** (`scripts/agent-review-prompts.mjs`).
  `'en'` prompts are neutral about providers and projects: they speak of
  "the writer", "the reviewer" and "the runner", name no model or product,
  and quote the English canonical section names (`"Required checks"`,
  `"Starting files"`, `"Allowed change area"`, `"Review files"`). `'pl'`
  prompts are the original Polish texts, except that they name the role
  ("wykonawca", "reviewer") instead of a provider. Both carry the same
  contract rules, the same JSON field names and the same constants passed by
  the core (analysis sentinel, size limit). Profiles still cannot change
  prompt texts; [`prompts`](#prompts) only adds the project's guidance in a
  section of its own. A run's prompts follow the locale of its messages, which is
  the profile's locale when the profile is passed to the run. Neutrality
  covers the prompt text only: values the core inserts (the analysis
  sentinel, which keeps a historical name, and the model identifier chosen
  for the run) appear as given;
- **the default `taskSchema`** (see [`taskSchema`](#taskschema)): English
  canonical section names with the Polish names as aliases for `'en'`, the
  reverse for `'pl'`. A profile that declares `taskSchema` keeps it whatever
  the locale.

Not affected by the locale: stop codes, report and event field names,
`stage` values, `schemaVersion`, `taskSchemaVersion` (1 for both default
schemas), the JSON schemas of agent results, the texts of task classes a
profile declares itself, and the messages of the `ringi` command (always
English). The report has no `locale` field.

Outside of a run, profile validation, task validation
(`validateTaskMarkdown`) and the argument parser (`parseAgentArguments`)
write their messages in the locale of the profile they receive. Other
library functions called outside of a run, such as `loadTaskFile` and
`createReviewSnapshot`, write their own messages in English whatever the
profile says; only the profile and task validation they call follows its
locale. With `locale: 'pl'` the runner's output is identical to the runner
before the message catalog (2026-10-19), which a test checks against the
code of that version, apart from texts that name the role instead of a
provider. One exception: truncation and omission markers in
agent output (such as `[summary truncated]` and `log omitted`) are
recognized in both languages, whatever the locale.

### pnpm settings

Ringi needs pnpm 11.3.0 or newer. An older version in `packageManager` stops a
run, and fails `ringi doctor`, with `INVALID_PACKAGE_MANAGER` before pnpm
starts:

- pnpm 10 (measured with 10.33.4) also takes the settings below from the `.npmrc`
  of the project and of the directories below it. It does not read the variables
  with which Ringi overrides them, `pnpm-workspace.yaml` wins over those it reads,
  and a value `false` does not reach a pnpm that a script starts. A check could
  pass although its script did not run or failed.
- pnpm 11.0 to 11.2 do not have `--trust-lockfile`, with which Ringi checks the
  manifests against the lockfile offline.

In a pnpm project some settings and gates make `pnpm run` exit with 0 although
the script of the gate did not run. Measured with pnpm 11.20.0, which reads
settings from `pnpm-workspace.yaml`, but not from the `.npmrc` of the project
or the `pnpm` field of `package.json`:

- Ringi sets `filter` and `filterProd` to empty, and `workspaceRoot` and `verifyDepsBeforeRun` to `false` for every pnpm
  it starts, also for one that a gate itself starts. A `--filter` on the command
  line still works there.
- `ifPresent`, `dir`, `resumeFrom` and `recursive` cannot be overridden from
  outside. When `pnpm-workspace.yaml` sets one of them (not to `false`) and the
  profile has a pnpm check, the run stops with `INVALID_CONFIGURATION`;
  `recursive` only matters for a check without `--filter`.
- `legacyDirFiltering: true` makes `pnpm -r run` inside a script leave out every
  package below the root and pass. Ringi does not check it: do not combine the two.
- The same code stops a run when a check of the profile has a `--filter` that
  matches no package, a `--filter` package without the script `test` (pnpm
  accepts only that missing script), or an empty script.
- `scriptShell`, `shellEmulator` and `nodeOptions` stay as the project sets
  them, like the scripts themselves. So does what the `updateConfig` hook of a
  pnpmfile changes: Ringi does not check it. With `enablePrePostScripts: false`
  the `pre` and `post` scripts of a gate do not run, as the project asks.
- The files that `pnpmfile` (also as a list) and `globalPnpmfile` name are
  dependency inputs, like `.pnpmfile.cjs`: a change during the run stops it
  with `DEPENDENCY_INPUT_CHANGED`. Ringi reads the settings without running
  a pnpmfile. What such a file loads is not followed (see
  [SECURITY.md](../SECURITY.md#what-the-runner-does-not-guarantee)).
- `pnpm -r` and `pnpm --filter` inside a script follow the rules of pnpm: a
  filter that matches nothing, or a missing `test`, is no error there.

### npm projects

`packageManager` in `package.json` decides which package manager a project
uses: `pnpm@<exact version>` or `npm@<exact version>`. A hash after the npm
version is refused, because Ringi would not check it. Without the field, a
project is an npm project when it has `package-lock.json` and no
`pnpm-lock.yaml`, `yarn.lock`, `bun.lock` or `bun.lockb`; more than one lockfile
stops with `INVALID_PACKAGE_MANAGER`. `npm-shrinkwrap.json` is not supported.
Without the field, any lockfile and `pnpm-workspace.yaml`, Ringi does not guess:
`ringi init`, `doctor` and `run` stop with the same code. With npm, run
`npm install --package-lock` in the root of the repository; with pnpm, pin a version.

```js
checks: {
  'npm test': { program: 'npm', args: ['test'], timeoutMs: 20 * 60_000 },
  'npm run lint --workspace @example/api': {
    program: 'npm',
    args: ['run', 'lint', '--workspace', '@example/api'],
    timeoutMs: 10 * 60_000,
  },
},
```

- pnpm and Corepack are not needed. npm comes from `PATH`; another version than
  the one in `packageManager` stops with `NPM_VERSION_MISMATCH`.
- Every gate runs with the package manager of the project or with `git`; a
  `pnpm` check in an npm project, or the other way round, stops the run before
  any model (`INVALID_CONFIGURATION`).
- Ringi sets `if-present`, `usage`, `workspaces`, `global` and `location` for
  every npm it starts, so that `.npmrc` cannot make a gate pass without running
  its script. `workspace` in `.npmrc`, and a gate whose script is empty, stop
  with `INVALID_CONFIGURATION`. `script-shell` and `node-options` stay as the
  project sets them.
- `ignore-scripts` stays as the project sets it, also for an npm that a gate
  itself starts, so Ringi never turns on install scripts that the project
  turned off. npm then also leaves out `pre` and `post` scripts: a gate that
  has one stops with `INVALID_CONFIGURATION`. The `pre` and `post` scripts of
  scripts that a gate calls (`npm run` inside a script) are left out by npm
  without a message.
- The user's `~/.npmrc` is not read, as in a pnpm project: an `ignore-scripts`
  that is set only there does not hold in the gates. Set it in the project.
- The global npm configuration of the machine is not read. `globalconfig` in
  `.npmrc` stops with `INVALID_CONFIGURATION`: npm lets it win over the
  environment, and Ringi would not see a change of the file it names.
- Dependencies must be installed with `npm ci`. Before the first round Ringi
  compares `node_modules/.package-lock.json` with `package-lock.json` (only an
  optional package may be missing), the version of every installed package on
  disk with that record, the dependencies in every `package.json` with the
  lockfile, and runs `npm ls --all` and `npm ci --dry-run`, both offline.
  The lockfile must have version 2 or 3 and must not be ignored by Git. A
  project that ignores it has to track it: `git add -f :/package-lock.json` and a
  commit.
- Known limits: a file changed by hand inside an installed package is not
  detected, only another version. The two npm commands take about 2 seconds each
  for 1,500 packages, but 20 seconds and more for 4,000 (`npm ci` has the same
  cost); after 5 minutes each stops the run with `TIMEOUT`. A project that
  needs `legacy-peer-deps` can fail the check of `npm ls`, which then stops the
  run. `install-strategy=linked` is not supported. The directory of a `file:`
  dependency must not be ignored by Git or be inside an excluded directory such
  as `dist`, `coverage` or `tmp`. A `.npmrc` next to a `package.json` must be a
  regular file.

### `checks`

A record of 1–64 checks. The key is the check name and must equal the program
and its arguments joined with single spaces, so a task cannot name one command
and run another.

| Field | Type | Rules |
| --- | --- | --- |
| `program` | string | `pnpm`, `npm` or `git` only. A run accepts only `git` and the package manager of the project. |
| `args` | string[] | 1–64 items; each non-empty, at most 200 characters, without whitespace, backticks or control characters; shape rules below. |
| `timeoutMs` | integer | 1 000 to 14 400 000 (4 hours). |
| `nestedInvocations` | string[][] | Optional, `pnpm` and `npm` checks only. Exact argv lists that the writer's guard of that program also allows while this check is part of the task. Each must follow the shape of the program. |
| `passDockerHost` | boolean | Optional. The check receives the validated `DOCKER_HOST`; otherwise it is removed from the check environment. |
| `unsetCiOnDarwin` | boolean | Optional. On macOS the check runs without the `CI` variable. |

Other fields are rejected.

**pnpm argv shape.** `args` must be one of:

- `[script]`
- `['run', script]`
- `['--filter', package, script]`
- `['--filter', package, 'run', script]`

`script` starts with a letter or digit and continues with letters, digits,
`:`, `.`, `_` or `-`, and must not be a pnpm built-in command or alias (for
example `install`, `add`, `exec`, `dlx`, `publish`). `package` is a lowercase
npm package name, optionally scoped, without `..`, globs or other pnpm
selectors. Whatever shape the profile uses, the runner and the writer's guard
always execute `pnpm [--filter <package>] run <script>`, so pnpm never falls
back to a built-in command or a binary of the same name. The check name keeps
the argv from the profile.

**npm argv shape.** `args` must be one of:

- `['test']`
- `['run', script]`
- `['run', script, '--workspace', package]`

`script` and `package` follow the same rules as for pnpm. No other option,
alias or abbreviation is accepted, and nothing after `--`. The runner and the
writer's guard always execute `npm run <script> [--workspace <package>]`. See
[npm projects](#npm-projects).

**git argv shape.** `args` must start with `diff` and contain `--check`;
the only other options allowed, in any order and without repetition, are
`--cached`, `--staged`, `--no-ext-diff` and `--no-textconv`. Any other
subcommand, option or positional argument is rejected.

### `checkSets`

Exactly two keys, both required:

- `base`: checks added to implementation tasks whose class uses
  `checkSet: 'base'` (every class except `docs-*` in the default classes);
- `docs`: checks added instead of `base` for classes with
  `checkSet: 'docs'` (the `docs-*` default classes).

Each is a non-empty list of unique names that exist in `checks`. A task's
effective checks are its check set followed by the checks it requests in the
`Required checks` section (`Wymagane kontrole`).

### `requiredGateRules`

A list of at most 64 rules:

| Field | Rules |
| --- | --- |
| `check` | Name of an existing check. |
| `prefixes` | Optional list of repository-relative directory prefixes (a trailing `/` is allowed). |
| `paths` | Optional list of exact repository-relative paths. |
| `code` | Upper-case code ending in `_GATE`, at most 64 characters, e.g. `API_INTEGRATION_GATE`. |
| `message` | Optional text, at most 500 characters. |

At least one prefix or path is required. Prefixes and paths are at most 500
characters and must be relative: no leading `/`, no empty, `.` or `..`
segments, no backslashes or control characters.

In implementation mode the runner checks the rules in preflight, after the
writer round and after the gates. If the candidate (all changes against HEAD
plus untracked files) touches a listed path or a path under a listed prefix,
and the rule's `check` is not among the task's effective checks, the run stops
with the rule's `code` (and `message`, if set). Core stop codes never end in
`_GATE`, so a rule cannot impersonate one.

### `taskSchema`

The section headings accepted in task files. Optional: a profile without
`taskSchema` uses the built-in default of its `locale` (below). If present,
it must contain exactly these four keys:

| Field | Type | Rules |
| --- | --- | --- |
| `version` | integer | 1 to 1 000 000. Copied to the run report as `taskSchemaVersion`; the core does not interpret it otherwise. |
| `requiredSections` | string[] | 1–64 canonical section names. Each must be present and non-empty in every task (`INVALID_TASK`). |
| `optionalSections` | string[] | 0–64 canonical section names that are recognised when present. |
| `aliases` | object | At most 256 entries `alias: canonical name`. A heading equal to an alias is read as that canonical section. |

Names and aliases are non-empty strings of at most 100 characters without
control characters. They are compared in normalised heading form (trimmed,
lower case, runs of whitespace collapsed to one space), and the resolved
profile stores them in that form. The profile is rejected if:

- a section name appears twice, in one list or across both lists;
- the schema does not declare the three sections the core reads: the
  requested checks (`required checks` or `wymagane kontrole`, which must be
  a required section), the task class (`task class` or `klasa zadania`) and
  the analysis review files (`review files` or `pliki review`). Each may use
  its English or its Polish name; when a schema declares both names as
  separate sections, the core reads the Polish one (the rule before the
  English default schema);
- an alias equals a section name or another alias;
- an alias points to a name that is not in `requiredSections` or
  `optionalSections` (an alias cannot point to another alias).

The parse result keys sections by canonical name: required sections first,
in schema order, then the optional sections present in the task. In a task,
a section written under an alias may appear only once in total: a second
heading for the same section, canonical or alias, stops the run with
`INVALID_TASK`. Headings that are neither names nor aliases are ignored, as
before. Profiles cannot change prompts (only add guidance, see
[`prompts`](#prompts)); the prompt texts are fixed in
`scripts/agent-review-prompts.mjs` and quote the canonical names of the
default schema of the locale.

The built-in default for `locale: 'en'` (also used by
`scripts/agent-review-profile.mjs`, which does not declare `taskSchema`):

```js
taskSchema: {
  version: 1,
  requiredSections: [
    'goal',
    'scope',
    'acceptance criteria',
    'required checks',
    'constraints',
    'deferred items',
  ],
  optionalSections: [
    'task class',
    'starting files',
    'allowed change area',
    'review files',
  ],
  aliases: {
    cel: 'goal',
    zakres: 'scope',
    'kryteria akceptacji': 'acceptance criteria',
    'wymagane kontrole': 'required checks',
    ograniczenia: 'constraints',
    deferred: 'deferred items',
    'elementy odłożone': 'deferred items',
    'klasa zadania': 'task class',
    'pliki startowe': 'starting files',
    'dozwolony obszar zmian': 'allowed change area',
    'pliki review': 'review files',
  },
},
```

The built-in default for `locale: 'pl'`, unchanged from the versions before
the English default:

```js
taskSchema: {
  version: 1,
  requiredSections: [
    'cel',
    'zakres',
    'kryteria akceptacji',
    'wymagane kontrole',
    'ograniczenia',
    'elementy odłożone',
  ],
  optionalSections: [
    'klasa zadania',
    'pliki startowe',
    'dozwolony obszar zmian',
    'pliki review',
  ],
  aliases: {
    goal: 'cel',
    scope: 'zakres',
    'acceptance criteria': 'kryteria akceptacji',
    'required checks': 'wymagane kontrole',
    constraints: 'ograniczenia',
    deferred: 'elementy odłożone',
    'deferred items': 'elementy odłożone',
    'task class': 'klasa zadania',
    'starting files': 'pliki startowe',
    'allowed change area': 'dozwolony obszar zmian',
    'review files': 'pliki review',
  },
},
```

Both defaults accept the same headings and map them to the same sections,
so a task file in either language parses with either locale; only the keys
of the parse result (`sections`) and the name in the missing-section message
differ. One difference: a section repeated under an alias is always
`INVALID_TASK`, and so is a repeated canonical heading under the default
`'en'` schema (its names were aliases before they became canonical), so two
`## Goal` or two `## Required checks` stop with `'en'`. Under the default
`'pl'` schema and under a schema the profile declares, a heading repeated
under the canonical name keeps the last content, so a task that repeats
`## Cel` parses with `'pl'` but stops with `'en'`. Both defaults have
`version: 1`: the version is the profile's own number for its schema, and
the report records it as `taskSchemaVersion` without the locale. So
`taskSchemaVersion` does not tell the default `'en'` and `'pl'` schemas
apart (both `1`), and the report does not record the locale either: which
default schema a run used follows only from the profile it ran with.

A project that wants an extra required section copies the default and adds
it, for example `requiredSections: [...default, 'risks']` with
`aliases: { ...default, ryzyka: 'risks' }`.

### `taskClasses`

The task classes a task may name in its `Task class` section (Polish:
`Klasa zadania`). Optional:
a profile without `taskClasses` uses the built-in default below. If present,
it is a record of 1–64 classes. The key is the class name: lower-case letters
and digits in groups joined by single hyphens (for example `docs-minor`), at
most 64 characters. Each class has these fields:

| Field | Type | Rules |
| --- | --- | --- |
| `independentReviewRequired` | boolean | Required. `false` skips the independent review (reported as `NOT_REQUIRED`). |
| `checkSet` | string | Required. `base` or `docs`, a key of `checkSets`. |
| `docsOnly` | boolean | Required. `true`: in implementation mode the candidate must pass `docsCandidatePolicy` in preflight, after the writer and after the gates (`DOCS_CANDIDATE_REJECTED`). |
| `reason` | string | Required, at most 500 characters. Copied to the report (`quality.reason`, and `review.reason` when the review is skipped). |
| `remainingAssurance` | string | Required, at most 500 characters. Copied to the report in the same places. |
| `policy` | string | Optional. Repository-relative path of the document that approves the class (same path rules as `requiredGateRules` paths). Copied to the report as `policy`; `null` when absent. |

Other fields are rejected; there are no patterns or functions. The core
enforces these invariants for every profile, so a profile cannot weaken the
fail-closed behaviour (each violation is `INVALID_CONFIGURATION`):

- a class with `independentReviewRequired: false` must have `docsOnly: true`;
  a class without `docsOnly` always requires review;
- a class with `checkSet: 'docs'` must have `docsOnly: true`;
- the class `implementation` must exist and be the full track:
  `independentReviewRequired: true`, `docsOnly: false`, `checkSet: 'base'`.
  A task without a `Task class` (`Klasa zadania`) section uses it;
- if any class has `docsOnly: true`, `docsCandidatePolicy` must allow at
  least one path or prefix.

Independently of the profile, the core keeps two task rules: in analysis
mode only `implementation` may be named (any other class is
`INVALID_TASK_CLASS`), and analysis always requires the review, without the
docs rule or command gates. A class name that the profile does not declare,
an empty or repeated class section, or a class heading below level 2 (for
example `### Klasa zadania`) stops the run with `INVALID_TASK_CLASS`. When
one of the two class headings is an alias (for example `## Klasa zadania`
with `### Task class`, or `## Task class` with `## Klasa zadania`), the
parser stops first with `INVALID_TASK`, as for any section repeated under an
alias (see [architecture.md](architecture.md#task-file)). For the same
reason a repeated `## Task class` stops with `INVALID_TASK` under the default
`'en'` schema, while a repeated `## Klasa zadania` under the default `'pl'`
schema stops with `INVALID_TASK_CLASS`.

The built-in default (the classes used before profiles could declare them;
`scripts/agent-review-profile.mjs` declares the same classes with `policy`):

| Class | `independentReviewRequired` | `checkSet` | `docsOnly` |
| --- | --- | --- | --- |
| `docs-minor` | `false` | `docs` | `true` |
| `docs-descriptive` | `false` | `docs` | `true` |
| `docs-contract` | `true` | `docs` | `true` |
| `implementation` | `true` | `base` | `false` |
| `critical` | `true` | `base` | `false` |

The library export `TASK_CLASSES` lists these default names; a profile may
declare other names. For a correction review, a `docsOnly` class with
required review (`docs-contract` by default) gets the findings-first
reviewer prompt; other classes keep the diff-first prompt.

### `docsCandidatePolicy`

The paths that the whole candidate of a `docsOnly` class may touch: all
changes against HEAD, untracked files, deletions and both ends of a rename.
Optional: a profile without it uses the built-in default below. If present,
it must contain exactly these six lists (each at most 64 unique strings):

| Field | Rules |
| --- | --- |
| `allowedPaths` | Exact repository-relative paths. Each must end with one of `allowedExtensions`. |
| `allowedPrefixes` | Repository-relative directory prefixes ending in `/`. |
| `allowedExtensions` | At least one of `.md`, `.markdown`, `.rst`, `.adoc` (the core allowlist). Any other value, including `.txt`, is `INVALID_CONFIGURATION`: build and dependency inputs such as `requirements.txt` or `CMakeLists.txt` use `.txt`, so a class without review can never accept them. |
| `excludedNames` | File or directory names (one path segment: at most 255 characters, no `/` or `\`, no surrounding spaces, not `.` or `..`), rejected at any depth. |
| `excludedSegments` | Directory or file names with the same rules, rejected at any depth. |
| `excludedPrefixes` | Repository-relative path prefixes, rejected from the start of the path. |

A path passes when it is in `allowedPaths` or starts with a prefix from
`allowedPrefixes`, ends with an extension from `allowedExtensions`
(case-sensitive), and matches no exclusion. `excludedNames` and
`excludedPrefixes` compare ASCII letters case-insensitively;
`excludedSegments` compare in lower case. The core always adds the base
exclusions `AGENTS.md` and `CLAUDE.md` (names) and `.git`, `.agents`,
`.claude`, `.codex` and `skills` (segments). A profile must list them too
(in any letter case), so removing one is `INVALID_CONFIGURATION`; it may add
more. Whatever the lists say, the core also rejects empty, `.` and `..`
segments, backslashes and control characters, paths that are not a regular
non-executable file in HEAD and on disk, and paths reached through a
symlink.

Case folding in the exclusions covers ASCII letters only (`excludedSegments`
use JavaScript `toLowerCase`, which also maps a few non-ASCII letters). A
case-insensitive file system may fold more: for example U+017F (long s) to
`S` or U+212A (Kelvin sign) to `k`, so a name written with them could reach
an excluded name. To stay fail-closed, the core rejects every docs candidate
path that contains a non-ASCII character whose Unicode upper- or lower-case
form, or the other case of that form, contains an ASCII letter (such as
U+017F, U+212A, U+0130, U+0131, the ligature U+FB01 or U+1E9E, whose
lower-case U+00DF uppercases to `SS`). Other non-ASCII names, for example
Polish file names, are not affected.

The built-in default, the rule used before profiles could declare it:

```js
docsCandidatePolicy: {
  allowedPaths: ['README.md'],
  allowedPrefixes: ['docs/'],
  allowedExtensions: ['.md'],
  excludedNames: ['AGENTS.md', 'CLAUDE.md', 'SECURITY.md', 'SKILL.md'],
  excludedSegments: ['.git', '.agents', '.claude', '.codex', 'skills'],
  excludedPrefixes: [
    'docs/development/agent-',
    'docs/development/frontend-agent-skills.md',
  ],
},
```

Example: a project whose documentation lives in `handbook/` adds a light
class for typo fixes and keeps the default classes:

```js
taskClasses: {
  ...defaultClasses, // copy of the table above, with reason and remainingAssurance
  'handbook-typo': {
    independentReviewRequired: false,
    checkSet: 'docs',
    docsOnly: true,
    reason: 'Approved policy for typo fixes in the handbook.',
    remainingAssurance: 'No independent review; checkpoint before publication.',
    policy: 'handbook/task-classes.md',
  },
},
docsCandidatePolicy: {
  allowedPaths: ['README.md'],
  allowedPrefixes: ['docs/', 'handbook/'],
  allowedExtensions: ['.md'],
  excludedNames: ['AGENTS.md', 'CLAUDE.md', 'SECURITY.md', 'SKILL.md'],
  excludedSegments: ['.git', '.agents', '.claude', '.codex', 'skills'],
  excludedPrefixes: ['handbook/agents/'],
},
```

### `implementer`

The profile chooses the provider of each role, `implementer` and
`reviewer`. A role is defined by its requirements
([implementer requirements](providers.md#implementer-requirements),
[role rules](providers.md#role-rules)); any provider module that meets them
can serve it. The default profile setting is `codex` as the implementer and
`claude` as the reviewer, a default the user changes here, not an
assumption of the runner. Built-in modules, as examples, by role and
declared stability: all three roles (`codex` implementer, `claude`
implementer, `claude` reviewer) are experimental; see
[docs/providers.md](providers.md#stability) for the stability criteria.

The role that writes each round (the implementer; older text and option
names call it the writer). Optional: a profile without
`implementer` uses the built-in default below. If present, it must contain
exactly these four keys:

| Field | Type | Rules |
| --- | --- | --- |
| `provider` | string | A provider that serves this role: a built-in one, `codex` (Codex CLI, the default) or `claude` (Claude Code CLI), or the `id` of a module in [`providerModules`](#providermodules). Any other value is `INVALID_CONFIGURATION`. |
| `model` | string | One model identifier: 1–128 ASCII letters, digits, `.`, `_` or `-`, starting with a letter or digit; a module from `providerModules` may restrict it further (its `isValidModel`). |
| `effort` | string | Default effort; must be in `allowedEfforts`. |
| `allowedEfforts` | string[] | Non-empty list of unique efforts the run may use; each must be in the provider's allowlist (`codex`: `medium`, `high`, `xhigh`, `max`; `claude`: `medium`, `high`, `xhigh`). |

The built-in default (the values used before profiles could declare them):

```js
implementer: {
  provider: 'codex',
  model: 'gpt-6.1-sol',
  effort: 'high',
  allowedEfforts: ['medium', 'high', 'xhigh', 'max'],
},
```

`--implementer-model` overrides `model` with any identifier that follows
the model rule; `--implementer-effort` overrides `effort` with a value from
`allowedEfforts`. Both apply to the implementer of any provider.
The CLI rejects any other value as an argument error: it prints the error
and the usage message and exits with code 2, before a run starts. The
library options `implementerModel` and `implementerEffort` of
`runAgentReviewLoop` follow the same rules; there an invalid value stops the
run with `INVALID_IMPLEMENTER_MODEL` or `INVALID_IMPLEMENTER_EFFORT` (stage
`preflight`). The options removed in 2.0 are listed in
[migration-2.0.md](migration-2.0.md).

Before the first round the runner reads the version of each role's CLI and
calls its module's preflight. With `provider: 'codex'` any Codex CLI
version is accepted (the declarations were probed on 0.160.0, 0.164.0, 0.179.0
and 0.180.0 only), and a platform other than macOS or Linux stops the run with
`IMPLEMENTER_PREFLIGHT_FAILED` (stage `preflight`); a version command
that fails still stops the run. When a review is
required, the `claude` reviewer accepts any Claude Code version on the
same platforms as the `claude` implementer (below; probed on 2.1.285,
2.1.311, 2.1.355 and 2.1.358); a refused host stops the run with `REVIEWER_PREFLIGHT_FAILED`
(stage `preflight`).

With `provider: 'claude'` the implementer is Claude Code in print mode. The
profile chooses only the model and the efforts; permissions, tools, sandbox
and session handling are fixed by the core (see
[architecture.md](architecture.md#claude-code-as-implementer)):

```js
implementer: {
  provider: 'claude',
  model: 'claude-opus-5',
  effort: 'high',
  allowedEfforts: ['medium', 'high', 'xhigh'],
},
```

Before the first round the runner checks `claude --version` and the
platform: any Claude Code version is accepted, and a platform without the
Claude Code command sandbox (anything other than macOS or Linux) stops the
run with `IMPLEMENTER_PREFLIGHT_FAILED` (stage `preflight`); a version
command that fails still stops the run. The sandbox settings were probed
on 2.1.285, 2.1.311, 2.1.355 and 2.1.358 only, and the CLI ignores unknown sandbox settings without an
error, so another version runs unchecked (a limitation of the module). When the
reviewer uses the same provider as the implementer, the report's `reviewer`
field gets `warnings: ['SAME_PROVIDER_REVIEW']` (weaker independence; the
run is not blocked and the review still runs in a new session).

`implementer.provider: "claude"` is experimental, not for untrusted tasks.
With Claude Code as writer the preflight also refuses, before any `claude`
process, a repository whose `.git` is not a directory (linked worktree,
submodule) or that has `.gitmodules`, entries in the Git directory's
`modules/` or `worktrees/`, `objects/info/alternates`, or symbolic links
among the `.git` entries the fingerprint reads as plain files and
directories (`IMPLEMENTER_PREFLIGHT_FAILED`). Around every round of the
Claude Code writer the core kills the CLI's process group and the
processes and process groups its process watch saw when the CLI exits
(best effort; a process is identified by its PID and start time;
`IMPLEMENTER_PROCESS_SURVIVED` when one survives or the process table is
unreadable), compares a fingerprint of the Git directory
(`UNEXPECTED_GIT_MUTATION`) after the round, after the gates and after the
review, runs its own Git commands with a private index built from `HEAD`
(compared again at the same points), removes the empty
`.claude/.cc-writes` directory the CLI creates (one that existed before the
round is kept; `IMPLEMENTER_SCRATCH_NOT_EMPTY` when it is not empty), and
stores the
tool calls the CLI denied in `rounds[].implementer.execution.permissionDenials`; see
[architecture.md](architecture.md#claude-code-as-implementer). Known
limits: a background process started by Claude Code's Bash that left the
CLI's process tree between two readings of the process watch is not
killed and outlives the CLI (the escape itself was confirmed by a probe of
2.1.285); it can change `.git`, the working tree or the private index, and
only changes before the last comparison (after the review) are detected.

The writer runs in the same isolated environment as `codex`, which does not
pass `CLAUDE_CONFIG_DIR`: Claude Code uses its default configuration
directory and login (as the user's own `claude` would without the
variable). With a custom `CLAUDE_CONFIG_DIR`, which the reviewer keeps, the
writer may stop with `PROCESS_FAILED` for lack of a login, or run under
another account.

### `reviewer`

The role that runs the independent review. Optional: a profile without
`reviewer` uses the built-in default below. If present, it must contain
exactly these four keys:

| Field | Type | Rules |
| --- | --- | --- |
| `provider` | string | A provider that serves this role: the built-in `claude` (Claude Code CLI) or the `id` of a module in [`providerModules`](#providermodules) that declares the reviewer role. `codex` and any other value are `INVALID_CONFIGURATION`. |
| `profiles` | object | 1–64 review profiles. The key is the profile name (lower-case letters and digits in groups joined by single hyphens, at most 64 characters); the value is a list of attempts `{ model, effort }`, with no other fields. `model` follows the model rule above; `effort` must be in the provider's allowlist (`claude`: `medium`, `high`, `xhigh`). |
| `defaultProfile` | string | Name of a profile in `profiles`; used when no review profile is selected. |
| `fallbackProfile` | string or `null` | Name of the profile that may fall back, or `null` for none. |

The fallback profile has exactly two attempts: the second runs only when the
first fails with model unavailability, capacity or usage limit errors. Every
other profile has exactly one attempt. A profile that breaks this rule is
`INVALID_CONFIGURATION`, so every planned attempt can run.

The built-in default (these models since 2.8.0; a minor version can change them,
see [contract.md](contract.md)):

```js
reviewer: {
  provider: 'claude',
  profiles: {
    critical: [
      { model: 'claude-opus-5-6', effort: 'high' },
      { model: 'claude-fable-5-2', effort: 'high' },
    ],
    'critical-opus': [{ model: 'claude-opus-5-6', effort: 'xhigh' }],
    standard: [{ model: 'claude-opus-5-6', effort: 'high' }],
    economy: [{ model: 'claude-opus-5-6', effort: 'medium' }],
  },
  defaultProfile: 'critical',
  fallbackProfile: 'critical',
},
```

In this default `standard` is the first attempt of `critical` without its fallback.

`--review-profile` selects a profile from `profiles`. The CLI rejects any
other name as an argument error (error and usage message, exit code 2). The
library option `reviewProfile` of `runAgentReviewLoop` stops the run with
`INVALID_REVIEW_PROFILE` (stage `preflight`) for a name that is not a profile
in `profiles`, including any value that is not a string. The usage message
lists the profile's efforts and review profiles.

The name `invalid` is reserved: the report of a run stopped for an unknown
review profile names it `invalid`, so a profile with this name is
`INVALID_CONFIGURATION`. Only the profile named in `fallbackProfile` allows a
fallback; with `fallbackProfile: null` no profile does.

The library exports `REVIEW_PROFILES` and `DEFAULT_REVIEW_PROFILE`, and
`scripts/agent-review-providers.mjs` `DEFAULT_IMPLEMENTER` and
`DEFAULT_REVIEWER`, which keep the built-in default values.

### `reviewLanes`

Optional. Without it a single reviewer reviews each round, exactly as
before. With it, each review round runs one reviewer per lane, all in
parallel on the same read-only snapshot, and merges their findings (see
[architecture.md](architecture.md#review-lanes)). A list of 1 to 4 lanes,
each with exactly these keys:

| Field | Type | Rules |
| --- | --- | --- |
| `id` | string | `[a-z][a-z0-9-]{0,31}`, unique within the list. |
| `focus` | string | 1 to 200 characters: Latin letters `A-Z` `a-z`, digits, spaces and `, . ; : ( ) / -` (no letters of other scripts, so no look-alike letters); it starts with a letter or digit and ends with a letter, digit, `.` or `)`; no two spaces in a row, so no line break, tab, quote, bracket other than parentheses, Markdown or code. A focus that contains `json`, `schema`, `verdict`, `approv`, `severit`, `finding`, `check`, `confirmednochanges`, `format`, `prompt`, `instruct`, `ignor` or `overrid` anywhere, in any letter case, is refused, so `approved`, `findings`, `checks` and `information` are refused too. This guards against mistakes, not against prompt injection: the profile is trusted code, and the focus is not a security barrier. |
| `profile` | string | Optional. A review profile in `reviewer.profiles`; without it the lane uses the run's review profile (`--review-profile` or `defaultProfile`). |
| `paths` | string[] | Optional. The lane's context package: 1 to 32 relative POSIX paths. An entry ending with `/` is a directory prefix, any other entry is the exact path of a file. Entries are compared by segments after normalization (`./src//` is `src/`) and case-sensitively. There are no glob patterns: `*`, `?`, `[` and `{` are refused, as are an absolute path, a `..` segment, a backslash, a control character (C0, DEL or C1), an entry that is empty after normalization and a duplicate. |

Every lane uses `reviewer.provider`; a lane has no provider of its own. Any
other value, key or a getter is `INVALID_CONFIGURATION`.

#### Context packages (`paths`)

A lane without `paths` gets the fixed prompt with its focus line (see
below) and reads the full diff, unchanged. For a lane with `paths`, the
part of the full diff for the changed files that match its paths is written
to `.review-context/lane-<id>.diff`, next to the full diff and before the
snapshot is made read-only and hashed, so it has the protection of the full
diff. After the fixed prompt the lane gets its context package: the path
and SHA-256 of that file and the names of every changed file of the change
(one JSON string per line, with U+0085, U+2028 and U+2029 escaped, so it
knows what it does not see). The prompt carries no diff content. It asks
the lane to start from that file instead of the full diff and to read other
changed files only for a direct dependency, a regression or a contract,
naming such reads in `checks`.

This saves context; it is not isolation. Every lane, with or without
`paths`, runs on the same complete read-only snapshot with one hash and can
still read the full diff and every file in it. A package limits where the
review starts, not what the reviewer may read.

The changed files are the files of the snapshot's full diff: both sides of a
renamed file count as changed files of their own, and so does a deleted
file. Before any reviewer of a round starts, every changed file must belong
to at least one lane (a lane without `paths` covers every file); otherwise
the run stops with `INVALID_CONFIGURATION`, stage `reviewer`, and the
message names up to 20 uncovered files. The check runs in every review
round, also in a review-only run and when a stopped run resumes. A section
of the diff whose file names cannot be read for certain goes into the lane
file of every lane; its files are not in the list of names, in `diffFiles`
or in the coverage check, since their names are not known for certain. In
the `analysis` task mode there is no diff, so `paths` changes nothing and
every lane gets the analysis prompt.

In an implementation run the coverage can only be checked after the
writer's round, when the change exists. `INVALID_CONFIGURATION` cannot be
resumed, and resume refuses a changed profile, so after fixing `paths` the
change needs a new run, or `ringi run <task> --review-only` to review the changes
already in the working tree.

The reviewer prompt stays the fixed prompt of
`scripts/agent-review-prompts.mjs`: a lane only appends one line after it,
naming the lane and its focus and stating that the focus directs attention
only, that every rule, the result schema and the zero findings policy apply
unchanged and that findings outside the focus are still reported. The
profile cannot change or remove any part of the fixed prompt.

```js
reviewLanes: [
  { id: 'correctness', focus: 'logic errors, regressions and contracts' },
  { id: 'security', focus: 'auth, secrets, injection and unsafe input' },
  { id: 'tests', focus: 'missing, weak or misleading tests', profile: 'standard' },
],
```

With context packages, a lane per area of the repository:

```js
reviewLanes: [
  { id: 'api', focus: 'API contracts and errors', paths: ['apps/api/'] },
  { id: 'web', focus: 'UI regressions', paths: ['apps/web/'] },
  { id: 'rest', focus: 'everything else' }, // covers every file
],
```

Each lane is a full review with its own process, so a round costs about as
many reviews as there are lanes. The report shows the size of each lane's
prompt (`contextBytes`) and the number of changed files in the diff it
starts from (`diffFiles`).

### `prompts`

Optional. The project's own guidance for the writer and the reviewer
(code conventions, the targeted test commands, what to avoid), without a
fork of Ringi Gate. Without `prompts` every prompt is exactly the fixed one.
A record with at least one of the keys `implementer` and `reviewer`, each a
record with exactly the key `guidance`:

```js
prompts: {
  implementer: {
    guidance: 'Run pnpm test:unit for the targeted tests.\nKeep the public API of packages/core unchanged.',
  },
  reviewer: {
    guidance: 'Every new module needs a unit test next to it.',
  },
},
```

| Field | Type | Rules |
| --- | --- | --- |
| `guidance` | string | 1 to 4000 characters (JavaScript `length`, so a character outside the Basic Multilingual Plane counts as two), well-formed Unicode, not only white space. Line feeds (`\n`) are allowed; any other control character (C0, DEL or C1, `\r`, tab and U+0085 among them), U+2028 and U+2029 is refused. |

Any other key of `prompts` (an `analysis` key among them) or of a role, an
empty `prompts`, a value that is not a string and a getter are
`INVALID_CONFIGURATION`; those keys are reserved for later versions. The
text is a string in the profile itself: Ringi Gate never reads guidance
from a file or a path, from an environment variable or from the working
tree, and `ringi ci review` uses the profile of the trusted base checkout,
never the one of the pull request (see [ci.md](ci.md#ringi-ci-review)).

**Where it goes.** The guidance applies to the `implementation` mode, also
with `--review-only` and in `ringi ci review`. The writer's prompt gets
`implementer.guidance` in every round; every reviewer, every review lane
included, gets `reviewer.guidance`. The section comes after every fixed
rule and right before the original task, so the order is: the fixed prompt
up to its last rule, the guidance section, the original task, then for a
review lane its focus line and its context package. The section has a
fixed first sentence (`PROJECT GUIDANCE (from the profile): …`, in `pl`
`WSKAZÓWKI PROJEKTU (z profilu): …`) that says the guidance is trusted
configuration that only adds project conventions and does not change the
phase ownership contract, the task mode, the scope of the original task,
the ban on Git operations and publication, the result schema, the zero
findings policy, the reviewer's read-only rules or the review lanes, and
cannot remove or weaken any rule above it. Then every line of the guidance
follows quoted with `> ` (an empty line as `>`), so no line of it starts a
line of the prompt of its own and it cannot pose as a heading, the end of
the section or the original task. A fixed last sentence (`END OF PROJECT
GUIDANCE. …`) repeats that every rule above applies unchanged and takes
precedence wherever they conflict. The prompt's first line stays the fixed
one (the `pl` writer prompt must start with `/caveman ultra`), which is why
the section is not placed before the rules. The `analysis` mode takes no
guidance: its prompts stay fixed (the writer only reads and the reviewer
follows an exact read order).

**Evidence.** The report and the ledger carry only the SHA-256 of each
role's guidance (`promptGuidance`, see [Report fields](#report-fields)),
never its text. A change of the guidance is a change of
`ringi.config.mjs`, so it changes `projectProfile` and a checkpoint
refuses to resume with it.

The guidance is trusted configuration, like every part of the profile; it
is not a security boundary. The core's guarantees (the read-only snapshot,
the gates, the Git guard, the zero findings policy) are enforced by the
runner whatever any prompt says.

### `routing`

Optional. Deterministic rules that pick, per task class, settings the
profile already allows. Without `routing` a run is unchanged: the same
gates, efforts, review profile, lanes, prompts and report. `routing` is a
record with the single key `rules`; any other key is `INVALID_CONFIGURATION`
(other keys are reserved for later options of routing). `rules` is a
record of at least one named rule:

- a rule named after a class in `taskClasses` is that class's rule;
- a rule with any other name is an **escalation rule**: it applies only as
  the target (`to`) of an escalation, never to a class by itself. It has no
  `escalate` of its own (no chains) and no `implementerEffort` (an
  escalation keeps the writer's effort), and at least one rule must
  escalate to it, so a misspelt class name is `INVALID_CONFIGURATION`
  instead of a rule that never applies. Its `reviewProfile` and
  `reviewLanes` take effect only for a run of a class with review; when a
  class without review escalates to it, only its `addChecks` apply.

Rule names follow class names: lowercase letters and digits in groups
joined by `-`, at most 64 characters. Each rule has these keys, all
optional except `reason`:

| Field | Type | Rules |
| --- | --- | --- |
| `implementerEffort` | string | An effort in `implementer.allowedEfforts`. Not in an escalation rule. |
| `reviewProfile` | string | A name in `reviewer.profiles`. In a class's rule only for a class with `independentReviewRequired: true`. |
| `reviewLanes` | string[] or `'all'` | Ids of the profile's `reviewLanes` (1 or more, unique), or `'all'`. Only with `reviewLanes` in the profile, and in a class's rule only for a class with review. Without it, every lane runs. |
| `addChecks` | string[] | Names in `checks` (1 or more, unique) added to the class's check set and the task's checks. They never replace a check. |
| `reason` | string | 1 to 500 characters without control characters; copied to the report. |
| `escalate` | object[] | 1 to 16 entries `{ paths, to }`, see below. Not in an escalation rule. |

`paths` of an escalation entry has the dialect and the validator of the
`paths` of a review lane (see [`reviewLanes`](#reviewlanes)): 1 to 32
relative POSIX paths, an entry ending with `/` is a directory prefix, any
other entry an exact file, no glob patterns. `to` names another rule in
`rules`: the rule of another class or an escalation rule. When the candidate (the changes relative to `HEAD`, new files
included) touches a path of an entry, rule `to` applies to the gates and
the review; the implementer effort stays the one of the class's rule,
since the writer already ran with it. The candidate is checked in the
preflight and after each writer round, always against every entry of the
class's rule and the whole candidate. Of the entries that match, the
strictest target applies (among equally strict targets, the first in list
order), and `escalatedBy` names its first changed file in sorted order.
Routing only moves up: a later round switches to a stricter target, never
to a looser or equally strict one, so a change to a path of a mild entry in
an early round cannot keep a stricter entry from applying later. There are
no chains: the escalate entries of a target are never followed.

The invariants hold whatever a rule declares; any breach is
`INVALID_CONFIGURATION` in preflight:

- A rule picks nothing outside the profile: no provider, no model, an
  effort only from `allowedEfforts`, a review profile only from
  `reviewer.profiles`, lanes only from `reviewLanes`, checks only from
  `checks`. Whatever costs more must be allowed by the profile first.
- A rule cannot switch the review off, remove a gate or change a class:
  keys such as `independentReviewRequired`, `checkSet`, `docsOnly`,
  `checks`, `provider` or `model` are refused, like any unknown key, and
  `addChecks` only adds.
- An escalation only tightens. Every target is at least as strict as the
  rule that escalates, where rule B is at least as strict as rule A when:
  - the review effort is not lower: the two review profiles (a rule
    without `reviewProfile` uses `defaultProfile`) must be the same, or have
    the same number of attempts with the same model in each attempt and an
    effort in each attempt that is not lower in the order of the reviewer
    provider's efforts (for example `economy` to `standard`). Any other pair,
    such as profiles with other models, cannot be compared and is refused;
  - its lanes are a superset (a rule without `reviewLanes` has every lane);
  - its `addChecks` are a superset.
- The targets of one rule are pairwise comparable by the same relation, so
  the strictest matching target is always defined. Two targets where each
  is stricter in another field (for example one adds `pnpm lint`, the other
  `pnpm test`) are refused.

Precedence: `--implementer-effort` and `--review-profile` (see
[cli.md](cli.md)) win over the rule, and the rule wins over the profile's
`implementer.effort` and `reviewer.defaultProfile`. An option that sets a
value lower than the rule's is allowed, as a human decision; the report
lists such options in `routing.overriddenBy`.

A review lane with its own `profile` keeps it: the review profile of a rule,
of an escalation and of `--review-profile` applies to the lanes that name
none, as `--review-profile` does without routing. To raise the review of
such a lane, name it in `reviewLanes` of a stricter rule only if its own
profile already fits, or leave `profile` out of the lane.

Routing applies in the `implementation` task mode, also with
`--review-only` and when a run resumes. The `analysis` mode has no gates
and only the default class, so routing does not apply there and its report
has no `routing` field. A required gate rule (`requiredGateRules`) is
satisfied by a check that `addChecks` adds, since that check runs.

```js
routing: {
  rules: {
    // The rule of class implementation.
    implementation: {
      reviewProfile: 'standard',
      reviewLanes: ['correctness', 'tests'],
      reason: 'Ordinary changes: two lanes at the standard effort.',
      escalate: [
        { paths: ['docs/api/'], to: 'api-docs' },
        { paths: ['src/auth/', 'src/payments/'], to: 'critical' },
      ],
    },
    // An escalation rule: no class has this name.
    'api-docs': {
      reviewProfile: 'standard',
      reviewLanes: ['correctness', 'tests'],
      addChecks: ['pnpm docs:check'],
      reason: 'The public API docs changed: the docs check too.',
    },
    // The rule of class critical, also a target of implementation.
    critical: {
      implementerEffort: 'xhigh',
      reviewProfile: 'critical-opus',
      reviewLanes: 'all',
      addChecks: ['pnpm docs:check', 'pnpm test'],
      reason: 'Auth and payments: every lane at the highest effort and the tests.',
    },
  },
},
```

Here a task of class `implementation` gets two lanes with `standard`. When
its candidate touches `docs/api/`, the escalation rule `api-docs` adds
`pnpm docs:check`. When it touches `src/auth/` or `src/payments/` (also
after `docs/api/` in an earlier round, since `critical` is stricter), its
gates add `pnpm docs:check` and `pnpm test` and every lane runs, each lane
without its own `profile` with `critical-opus`, while its writer keeps the
profile's effort. A task of class `critical` always gets the `critical`
rule, including `xhigh` for its writer. `critical` adds `pnpm docs:check`
too, since the two targets of `implementation` must be comparable.

### `providerModules`

Optional list of provider modules: code objects that describe an agent CLI
the built-in providers do not cover. How to write one is in
[providers.md](providers.md). The profile imports the module and passes the
object itself; the runner never loads a provider from a path, a URL, a CLI
option or the task file, and a provider is never a raw command line:

```js
// A module kept in the project, outside the runner's scripts/providers/.
import exampleProvider from '../agent-providers/example-provider.mjs';

export const PROFILE = {
  // ...
  providerModules: [exampleProvider],
  implementer: {
    provider: 'example-agent',
    model: 'example-large-1',
    effort: 'medium',
    allowedEfforts: ['low', 'medium', 'high'],
  },
};
```

`examples/providers/example-provider.mjs` is a template for a fictional CLI;
it does not describe a real tool. Each module is validated before any
process starts:

- a module that does not match the provider contract (unknown or missing
  fields, a missing function, a getter, a `Symbol` key, a prototype other
  than `Object`, a proxy, a reserved program name), a string or URL instead
  of a module, an `id` equal to a built-in provider (`codex`, `claude`) or
  to another module: `INVALID_CONFIGURATION`;
- a module whose security declaration does not allow a role it declares
  (see [providers.md](providers.md#role-rules)):
  `PROVIDER_ROLE_NOT_ALLOWED`.

Both stop the run in preflight. The role rules read the module's own
declaration; the core does not verify that the CLI keeps the declared
sandbox, network blocking, prompt-free operation or ignored user
configuration, so review the module before you register it (see
[providers.md](providers.md#security-declaration)). For a module from
`providerModules` the core always applies the checks it applies to the
Claude Code writer (repository layout, process group, Git directory
fingerprint, private index), whatever the module declares.

### `ci`

Optional; only `ringi ci` reads it (see [ci.md](ci.md)). A profile without
`ci` behaves exactly as before, and `ringi ci` without it stops with
`INVALID_CONFIGURATION`.

```js
ci: {
  docsPaths: ['README.md', 'docs/'],
  lanes: {
    docs: ['git diff --check'],
    full: ['git diff --check', 'pnpm test'],
  },
},
```

- `docsPaths`: the paths of plain documentation, 1 to 32 entries in the
  dialect and with the validator of review lane `paths` (see
  [reviewLanes](#reviewlanes)): a directory prefix ending with `/` or an
  exact file path, relative, compared by segments and case-sensitively, no
  glob. An exact file path must end with `.md`. A file under these paths
  is in the `docs` lane only when it also meets the other rules of
  [ci.md](ci.md#lanes) (`.md`, mode `100644`, not an instruction or
  security file, not excluded by the exclusions of
  [docsCandidatePolicy](#docscandidatepolicy), not a file of the profile,
  no segment starting with a dot).
- `lanes`: exactly `docs` and `full`, each a non-empty list of names from
  `checks` without duplicates. Every check of `docs` must also be in `full`:
  the `docs` lane is a subset, so routing a change to `full` never drops a
  check (see [ci.md](ci.md#lanes)).

- `review` (optional; only `ringi ci review` reads it, see
  [ci.md](ci.md#ringi-ci-review) and its threat model): the review by a
  model in CI. Without it `ci` is exactly the section above.

  ```js
  review: {
    profiles: { docs: 'economy', full: 'critical' },
    maxAttempts: 2,
    timeoutMinutes: 30,
    credentials: ['ANTHROPIC_API_KEY'],
  },
  ```

  Every key is required:
  - `profiles`: exactly `docs` and `full`, each the name of a review
    profile of `reviewer.profiles`. The `docs` lane gets its own, usually
    cheaper, profile; there is no way to give it none.
  - `maxAttempts`: an integer from 1 to 10, the attempts of the review job
    in one workflow run (`run_attempt`, re-runs included). Across runs the
    limit is the approval of the environment (see
    [ci.md](ci.md#budget-policy)).
  - `timeoutMinutes`: an integer from 1 to 360, the time limit of the
    review run; the job's `timeout-minutes` must be larger.
  - `credentials`: 1 to 4 distinct names of environment variables, each in
    upper case and ending in `_KEY` or `_TOKEN`, none starting with
    `GITHUB_`, `ACTIONS_`, `RUNNER_`, `GIT_`, `NODE_`, `NPM_`, `PNPM_` or
    `COREPACK_` (so never `PATH`, `NODE_OPTIONS` or a variable of the
    runner), handed to the reviewer's process and to no other one. They
    name the variables the reviewer CLI reads (for Claude Code
    `ANTHROPIC_API_KEY`); the values come from the workflow, never from
    the profile, and a value shorter than 8 characters is refused.

  The review runs the full-track class (`implementation`) with only the
  `git` checks of its check set as gates, so that set must have one (the
  profile is `INVALID_CONFIGURATION` otherwise). There is no cost limit:
  the key stays reserved and the limits are the attempts and the time.

Any other key of `ci`, of `ci.lanes`, of `ci.review` or of
`ci.review.profiles` is `INVALID_CONFIGURATION`, reserved for later
options. The lanes name checks; which workflow jobs run them is set in the
workflow (see [ci.md](ci.md#ringi-ci-aggregate)).

### `hosts`

Optional; only `ringi hook` reads it (see
[agent-hosts.md](agent-hosts.md)), the same key for every host. A profile without
`hosts` behaves exactly as before, and `ringi hook` then answers `NO VERDICT`.

```js
hosts: { checks: ['pnpm run test'] },
```

- `checks`: the gates of a change that the hook checks, a non-empty list of names from
  `checks` without duplicates. The review runs the full-track class
  (`implementation`), so the gates of its check set always run too: `hosts`
  adds gates and never removes one. All gates and the review together have 28
  minutes.

Any other key of `hosts` is `INVALID_CONFIGURATION`, reserved for later
options.

### `regressionProof`

Optional. When the reviewer finds a bug that the gates missed, the writer
corrects it, and nothing asks for a test. With this key the correction must
bring one that fails on the code before it and passes after it. Ringi checks
this itself, without a model. A profile without the key behaves exactly as
before.

```js
regressionProof: { severities: ['BLOCKER', 'HIGH'] },
```

- `severities`: the severities of the findings that need a proof, a non-empty
  list from `BLOCKER`, `HIGH`, `MEDIUM` and `LOW` without duplicates.

After a correction round with such a finding and green gates, Ringi makes a
temporary copy of the repository (as [`ringi sabotage`](sabotage.md) does),
puts the changed files back to the version that was reviewed, keeps the
corrected tests and runs the gates of the task there, except the `git` ones,
in their order until one fails. Then the same gates, from the first up to the
one that failed, run with the corrected code, and all must pass. Then they run
with the reviewed code again, and the same one must fail again. Only this
sequence is a proof. The run then goes on to the review. Otherwise it stops
with `REGRESSION_NOT_PROVEN`, which cannot be resumed: no test was added or
changed, every gate also passed with the old code, the first gate that did not
pass ran out of time, or the second or third step had another result. A gate that did not start, was killed or was interrupted stops the
run with its own code and is never a proof. The repository itself is only read.

A test is a file named `*.test.*` or `*.spec.*`, or any file in a directory
`test`, `tests` or `__tests__`. The writer is told in the correction round
which findings need a test, and to answer `NEEDS_HUMAN` when none can be
written. No proof is needed:

- for a finding on a test file or on a `.md` or `.mdx` file, and for one the
  writer rejected;
- when the correction changed nothing but tests: there is no other version of
  the code to compare (`no-code-change` in the report);
- with `--review-only`, in `ringi ci review`, in the `analysis` mode, in a
  documentation class and in a class without review.

`ringi hook` ignores the key: it does not keep the reviewed version of the
files ([agent-hosts.md](agent-hosts.md)).

What a proof does not say:

- There is one proof per round, not one per finding.
- The test may be red on the old code for another reason than the bug: it
  imports something, or a file at a new place, that did not exist there. Then a
  move of a file with a changed import in an existing test is already a proof.
  A type check or a lint gate that goes red counts too. `detail` in the report
  shows the output of the gate, and the reviewer still judges the round.
- A gate that fails now and then can still fail, pass and fail in just this
  order. One that fails half of the time does so in 1 of 8 runs, one that
  fails in 1 of 10 in fewer than 1 of 100.
- Files that Git ignores and files in directories that the review leaves out
  (`dist`, `coverage`, `tmp` and others) stay as the gates leave them, also a
  file that only a changed `.gitignore` hides or shows. When the writer itself
  changed such a file and no gate builds it, for example a generated client,
  both versions of the code run with the new file: the old code can be red
  because of it and not because of a test. Let a gate build such files. A
  database or a
  container is the same one that the gates of the run use.

What stops a run although the correction may be good:

- tests with other names, such as `foo_test.go` or `e2e/login.ts`;
- code in a directory named `test`, which counts as a test;
- a test that needs a helper or a configuration outside the test files that the
  same correction changed, because that file goes back too;
- a gate that does not pass in a copy of the repository at another path;
- tests that read files that Git ignores and that only the writer built: the
  reviewed code then runs with the corrected build and is green;
- a correction that writes a file and changes `.gitignore` so that Git no
  longer ignores the file, also a new one: its earlier content is not known.
  This stop names the file and adds no entry to `regressionProof`.

A task that has only `git` gates stops in the preflight with
`INVALID_CONFIGURATION`. The cost is one copy of the repository and at most
three runs of each gate up to the one that fails (one run of every gate when
none fails). An interrupt (Ctrl+C, also a second one, `Ctrl+\`, `SIGTERM` or a
closed terminal) during the proof ends its gate, removes the copy and stops the
run. With `--checkpoint` the changed files as they were reviewed are stored in
the checkpoint, not redacted (see
[cli.md](cli.md#checkpoints-and-resume)); more than 8 MB of them stop the run
with `SNAPSHOT_TOO_LARGE`.

Any other key of `regressionProof` is `INVALID_CONFIGURATION`, reserved for
later options.

### `title`, `tempPrefix`, `createPresenters`

- `title` and `tempPrefix` are non-empty strings without control characters;
  `tempPrefix` must not contain `/` or `\`.
- `createPresenters` is the only function allowed in a profile outside
  provider modules. The CLI calls it to obtain optional presentation hooks;
  errors in it never change the report or the exit code.

  `ringi run` and `scripts/agent-review-loop.mjs` call it once, after the
  terminal dashboard is created and before the run, with a new object: the
  parsed options and `repositoryRoot`. It returns an object with any of
  these methods (others are ignored); the dashboard is the built-in
  presenter, and the hooks observe the run next to it
  ([architecture.md](architecture.md#presentation-boundary)):

  | Method | Called | Arguments |
  | --- | --- | --- |
  | `event` | after the dashboard has shown each event of the loop (not with `--dry-run`) | the event, the dashboard's state |
  | `beforeFinish` | before the dashboard's final summary; with `--dry-run` only when the run stops | the report |
  | `afterFinish` | after the final summary (not with `--dry-run`) | the dashboard's state |
  | `interrupt` | at the second `SIGINT` or `SIGTERM`, before the signal is sent again to the process; awaited | the dashboard's state |
  | `flush`, then `dispose` | at the end of every run, each awaited | none |

  The arguments are copies: a hook may change them without an error, and
  what it changes reaches neither the report, the ledger, the `--json`
  output, the exit code nor the dashboard. Each call gets its own copy
  (the state as it is at that call). Hooks never receive the process
  runner. An exception, a rejected promise or a failing property of the
  returned object is swallowed. Only the key `createPresenters` is part of
  the [contract](contract.md#profile); the methods, their order and
  arguments and the events are presentation and outside it. The table
  describes the current version.

## Validation details

- Every level must be a plain object or array. Only data properties are read,
  so getters never run; functions other than `createPresenters` and the
  functions of provider modules (checked by the provider contract) are
  rejected.
- The resolved profile is frozen; resolving it again gives the same result.
- Failures of the profile itself do not explain which field is wrong: the
  error is `INVALID_CONFIGURATION` with stage `preflight`. Failures of a
  provider module name the field in the message, and a refused role is
  `PROVIDER_ROLE_NOT_ALLOWED`.

## Example

```js
checks: {
  'pnpm --filter @example/api run test:integration': {
    program: 'pnpm',
    args: ['--filter', '@example/api', 'run', 'test:integration'],
    timeoutMs: 30 * 60_000,
    passDockerHost: true,
  },
  'git diff --check': {
    program: 'git',
    args: ['diff', '--check'],
    timeoutMs: 2 * 60_000,
  },
},
requiredGateRules: [
  {
    check: 'pnpm --filter @example/api run test:integration',
    prefixes: ['packages/api/src/db/'],
    code: 'API_INTEGRATION_GATE',
  },
],
```

Rejected, each with `INVALID_CONFIGURATION`:

```js
{ 'pnpm install': { program: 'pnpm', args: ['install'], timeoutMs: 60_000 } } // built-in command
{ 'git status': { program: 'git', args: ['status'], timeoutMs: 60_000 } }     // not diff --check
{ 'npm test': { program: 'npm', args: ['test'], timeoutMs: 60_000 } }         // program not allowed
{ 'pnpm lint': { program: 'pnpm', args: ['test'], timeoutMs: 60_000 } }       // name differs from argv
{ check: 'pnpm test', paths: ['src/a.ts'], code: 'API_CHECK' }               // code without _GATE
// below, schema is a valid task schema such as the default
taskSchema: { ...schema, extra: true }                                        // unknown field
taskSchema: { ...schema, aliases: { objective: 'goals' } }                    // alias to a missing section
taskSchema: { ...schema, aliases: { aim: 'goal', AIM: 'scope' } }             // aliases collide
taskSchema: { ...schema, aliases: { goal: 'scope' } }                         // alias equals a section name
taskSchema: { ...schema, requiredSections: [] }                               // no required section
taskSchema: { ...schema, requiredSections: [...schema.requiredSections, ''] } // empty section name
// below, classes and docsPolicy are valid values such as the defaults
taskClasses: { ...classes, quick: { ...classes.critical, independentReviewRequired: false } } // no review without docsOnly
taskClasses: { ...classes, light: { ...classes.critical, checkSet: 'docs' } }  // docs check set without docsOnly
taskClasses: { ...classes, critical: { ...classes.critical, checkSet: 'full' } } // unknown check set
taskClasses: { critical: classes.critical }                                    // no implementation class
taskClasses: { ...classes, critical: { ...classes.critical, pattern: '^src/' } } // unknown field
docsCandidatePolicy: { ...docsPolicy, excludedNames: ['SECURITY.md'] }          // base exclusions removed
docsCandidatePolicy: { ...docsPolicy, allowedPaths: [], allowedPrefixes: [] }   // nothing allowed for docs classes
docsCandidatePolicy: { ...docsPolicy, allowedExtensions: ['.md', '.js'] }       // extension outside the allowlist
docsCandidatePolicy: { ...docsPolicy, allowedPrefixes: [/^docs\//] }            // a pattern instead of a string
// below, implementer and reviewer are valid values such as the defaults
implementer: { ...implementer, provider: 'other-cli' }                       // neither built in nor in providerModules
implementer: { ...implementer, provider: 'claude' }                          // allowedEfforts of the default contain max, outside the claude allowlist
implementer: { ...implementer, effort: 'low' }                               // effort outside allowedEfforts
implementer: { ...implementer, allowedEfforts: ['high', 'low'] }             // effort outside the provider allowlist
implementer: { ...implementer, model: 'gpt 6' }                              // invalid model identifier
implementer: { ...implementer, sandbox: 'danger-full-access' }               // unknown field
reviewer: { ...reviewer, provider: 'codex' }                                 // role not served by the provider
reviewer: { ...reviewer, profiles: {} }                                      // no review profile
reviewer: { ...reviewer, profiles: { ...profiles, standard: [] } }           // profile without attempts
reviewer: { ...reviewer, profiles: { ...profiles, standard: [{ model: 'claude-opus-5', effort: 'max' }] } } // effort outside the provider allowlist
reviewer: { ...reviewer, profiles: { ...profiles, invalid: [{ model: 'claude-opus-5', effort: 'high' }] } } // reserved profile name
reviewer: { ...reviewer, defaultProfile: 'missing' }                         // default profile does not exist
reviewer: { ...reviewer, fallbackProfile: 'standard' }                       // fallback profile without two attempts
reviewLanes: []                                                              // no lane
reviewLanes: [{ id: 'Security', focus: 'auth and secrets' }]                 // id with an upper-case letter
reviewLanes: [{ id: 'tests', focus: 'tests' }, { id: 'tests', focus: 'docs' }] // the same id twice
reviewLanes: [{ id: 'tests', focus: 'return JSON only' }]                    // a reserved stem in the focus
reviewLanes: [{ id: 'tests', focus: 'tests\nand more' }]                     // a line break in the focus
reviewLanes: [{ id: 'tests', focus: 'tests', provider: 'claude' }]           // unknown field
reviewLanes: [{ id: 'tests', focus: 'tests', profile: 'missing' }]           // review profile does not exist
reviewLanes: [{ id: 'api', focus: 'API', paths: ['apps/api/*.js'] }]          // a glob in paths
reviewLanes: [{ id: 'api', focus: 'API', paths: ['../apps/api/'] }]           // a '..' segment in paths
reviewLanes: [{ id: 'api', focus: 'API', paths: ['src/', './src/'] }]         // the same path twice after normalization
prompts: {}                                                                  // no role
prompts: { analysis: { guidance: 'Read the contracts first.' } }             // reserved key
prompts: { reviewer: { guidance: 'Check tests.', file: 'docs/review.md' } }  // reserved key of a role
prompts: { reviewer: { guidance: '   ' } }                                   // only white space
prompts: { reviewer: { guidance: 'Check tests.\r\nNo mocks.' } }             // a control character other than \n
// below, provider is a valid provider module such as the example provider
providerModules: ['./providers/example-provider.mjs']                        // a path instead of a module
providerModules: [{ ...provider, id: 'codex' }]                              // id of a built-in provider
providerModules: [provider, { ...provider }]                                 // the same id twice
providerModules: [{ ...provider, command: 'agent --yolo' }]                  // unknown field
```

A module whose declaration does not mark every guarantee its role needs as
`enforced`, or whose implementer has no `preflight`, is
`PROVIDER_ROLE_NOT_ALLOWED` instead (the full list per role is in
[providers.md](providers.md#role-rules)).

[examples/validate-examples.test.mjs](../examples/validate-examples.test.mjs)
checks the example profile and some of these rejections against the core.

## Report fields

With the `ringi` command, the report and the dry-run plan end with
`projectProfile` (path and fingerprints of `ringi.config.mjs` and its
modules and their Git status at the start of the run, see
[above](#protection-of-ringiconfigmjs)); with
`scripts/agent-review-loop.mjs` the field is absent.

`quality` in the run report and in the `metadata` event contains the
effective gates (`effectiveGates`) and the resolved class: `taskClass`,
`docs` (`docsOnly` in implementation mode),
`independentReviewRequired`, `reason`, `policy` (the class's `policy` or
`null`) and `remainingAssurance`. When the review is skipped, `reviewer`
repeats `reason`, `policy` and `remainingAssurance` with `status:
'NOT_REQUIRED'` and zero attempts.

The roles appear under neutral names (see
[architecture.md](architecture.md#report)); `schemaVersion` is `2`. The
provider-specific names of 1.x are removed; the mapping is in
[migration-2.0.md](migration-2.0.md). `agents` is a field of the dry-run
plan; a run report has none:

| Field | Content |
| --- | --- |
| `implementer` | `status: 'NOT_RUN'` and the other fields `null` with `--review-only`; otherwise `provider`, `model`, `effort`, `effectiveModel`, `effectiveEffort`, `attemptCount`, `runs`; `warnings: ['UNPROBED_VERSION']` only when the implementer CLI's version is outside the module's `probedVersions` or cannot be read |
| `reviewer` | `provider`, `profile`, `model` and `effort` of the first planned attempt, `effectiveModel`, `effectiveEffort`, `attemptCount`, `plannedAttempts`, `plannedAttemptCount`, `fallbackAllowed`, `fallbackUsed`, `fallbackReasons`, `runs` (for a skipped review `status`, `reason`, `policy`, `remainingAssurance`); `warnings` only when not empty: `SAME_PROVIDER_REVIEW` when both roles use the same provider and a review is required, then `UNPROBED_VERSION` as for `implementer` |
| `agents.implementer` | `provider`, `version`, `model`, `effort`; `warnings` as in `implementer`, version warning only |
| `agents.reviewer` | `provider`, `version`, `profile`, `plannedAttemptCount`, `fallbackAllowed`, `plannedAttempts`; `warnings: ['UNPROBED_VERSION']` as for `implementer` |
| `rounds[].implementer` | `provider`, `output` (the writer's validated result) and `execution` (the writer's execution); both `null` with `--review-only` |
| `rounds[].reviewer` | `provider`, `output` (the review result, `null` when no review ran) and `execution` (`null` with review lanes; for a skipped review, the record of the skipped review) |
| `findings.rejectedByImplementer` | findings the implementer rejected |
| `findings.notReported` | what the last review of this run saw and did not report as a finding: `file`, `anchor`, `location`, `observation`, `reason`, with review lanes `lane`; `null` before the first review (see [architecture.md](architecture.md#what-the-reviewer-did-not-report)) |
| `metadata` event | `implementer` (`provider`, `model`, `effort`), `reviewer` (`provider`, `profile`, `attempts`, `fallbackAllowed`) |
| writer and reviewer `stage:*` and `activity` events | `actor` (`implementer` or `reviewer`) and `provider`; `badge` `IMPLEMENTER` or `REVIEWER` |

The fields describe the role, whatever the provider: with
`implementer.provider: 'claude'`, `implementer`, `agents.implementer` (the
version printed by `claude --version`) and `rounds[].implementer` refer to
the Claude Code implementer. Stage values name the role for any provider:
`implementer` (writer round), `post-implementer` (checks after a writer
round) and `reviewer` (review).

Each agent output is serialized once in `report.json`, `round-N.json` and
the `--json` output, under the round's `implementer` or `reviewer`.

`warnings` of a role is optional and absent when empty. `UNPROBED_VERSION`
(see [providers.md](providers.md#contract)) is set once the preflight has
read the CLI versions, so a run stopped before that has none; it is a
warning only and changes no status, stop code or exit code.

A run with `--review-only` (see [cli.md](cli.md#review-only)) adds
`runMode: 'review-only'` to the report (`APPROVE` and `STOPPED`), the
dry-run plan and the `metadata` event; any other run has no `runMode`
field. In such a run the writer does not run: `implementer` has
`status: 'NOT_RUN'`, `attemptCount: 0` and `runs: []` (its `model` and
`effort` are the profile's, unused), `agents.implementer.version` is
`null`, and the single round's `implementer` has `output: null` and
`execution: null`, as `reviewer.output` is `null` when no review ran. The
dry-run plan has `maxRounds: 1`.

A run with `--checkpoint` or `--resume` (see
[cli.md](cli.md#checkpoints-and-resume)) adds `checkpoint` to the report
(`APPROVE` and `STOPPED`): `path` (the checkpoint relative to the
repository, or `null` when no phase completed), `signature`
(`'hmac-sha256'`), `phase` (`implementer`, `checks` or `review`, or `null`)
and `round` of the last saved checkpoint, and in a stopped run `resumable`
(`false`, with `path` `null` and an entry in `warnings`, when the stop could
not be recorded and the checkpoint was removed). A resumed run adds
`resumedFrom` (the run id it continues); its rounds keep the numbers of the
lineage, and in a round resumed after the writer's phase
`implementer.execution` is `null` (no writer ran in it). Its gate results
always come from gates run in that run. A run without these options has
none of these fields.

Every run with a run directory adds `ledger` to the report (`APPROVE` and
`STOPPED`, not the dry-run plan): `path` (the run's `ledger.jsonl` relative
to the repository), `events` (the number of its events) and `headHash` (the
SHA-256 of its last line); see [ledger.md](ledger.md).

A run with [`prompts`](#prompts) adds `promptGuidance` to the report
(`APPROVE`, `STOPPED` once the preflight read the task's class, and the
dry-run plan): `{ implementer, reviewer }`, each the SHA-256 (lower-case
hex) of the UTF-8 text of the guidance that role's prompts get, or would get, in this run,
or `null` when they get none: the profile has no guidance for the role, the
task mode is `analysis`, the implementer with `--review-only`, the reviewer
of a class without review. The text of the guidance is never in the report,
the dry-run plan or the ledger. The ledger's `fingerprints` event carries
the same `promptGuidance`, and [`ringi verify`](cli.md#ringi-verify)
fails when the report and the ledger differ in it (one has it and the other
does not, or a hash differs). A run without `prompts` has no such field in
the report or the ledger.

A run with [`regressionProof`](#regressionproof) in which a correction needed
a proof adds `regressionProof` to the report, one entry per such round:
`round`, `findings` (their ids), `tests` (the test files added or changed),
`result` (`proven`, `not-proven` or `no-code-change`), `gate` and `detail` (the
gate that failed on the reviewed code and the
[beginning and the end of its output](architecture.md#the-output-of-a-gate), only when
`proven`) and `reason` (only when `not-proven`: `no-test-change`, `green`,
`timeout` or `unstable`). A resumed run lists only its own rounds.

A run with [`reviewLanes`](#reviewlanes) adds, once a review stage ran:
`reviewer.lanes` (one entry per lane and review round: `round`, `id`,
`provider`, `profile`, `model` and `effort` of the completed attempt, or of
the last attempt when none completed, `status` (`COMPLETED`, `FAILED` when
the lane's reviewer did not complete, `INVALID` when its result was not
valid), `findingCount` (the lane's own findings, `null` without a valid
result), `durationMs`, `contextBytes` (the size of the lane's prompt in
UTF-8 bytes) and `diffFiles` (the number of changed files in the diff the
lane starts from: every changed file of the full diff for a lane without
`paths`, the files of its lane file for a lane with `paths`, `null`
without a diff, as in
the `analysis` mode)); the ledger's `review-lane` event carries the same
entry. The entry has no cost or tokens; those of each attempt are in
`reviewer.runs[].attempts[].usage`, and their sum in
[`usage`](architecture.md#what-a-run-cost). In each review round,
`reviewer.output` is the merged result, `reviewLanes` lists each lane's
entry with its `execution` (the lane's review execution) and
`reviewer.execution` is `null`; every finding has `lanes` (the ids of the
lanes that reported it, in profile order); `reviewer.runs` has one
execution per lane and round, each with its `lane`. A run stopped by a lane
has `lane` (the lane's id) next to `code`. A run without `reviewLanes` has
none of these fields.

A run in the `implementation` mode with [`routing`](#routing) adds
`routing` to the report (`APPROVE`, `STOPPED` once the preflight applied
it, and the dry-run plan):

| Field | Value |
| --- | --- |
| `class` | The task class. |
| `rule` | The name of the rule in effect: the class's own, or after an escalation its target (the rule of another class or an escalation rule); `null` when the class has no rule. |
| `escalatedBy` | `{ path, to }` of the escalation in effect (the last one, since routing only moves up): the changed file that matched and the rule it escalated to; `null` without an escalation. |
| `applied` | The values in effect: `implementerEffort` (`null` with `--review-only`), `reviewProfile` and `reviewLanes` (lane ids; `null` for a class without review, `reviewLanes` also `null` without lanes in the profile) and `addChecks` of the rule. `reviewProfile` is the profile of the single reviewer and of every lane without its own `profile`; a lane with its own `profile` keeps it, as `reviewer.lanes[].profile` shows. |
| `overriddenBy` | The options that replaced a value the rule sets: `--implementer-effort`, `--review-profile` (empty when none did). |
| `reason` | The rule's `reason`, or `null`. |
| `checkpointDifferences` | Only in a resumed run: the fields of the routing computed again that differ from the checkpoint's (`rule`, `escalatedBy`, `applied.implementerEffort`, `applied.reviewProfile`, `applied.reviewLanes`, `applied.addChecks`, `overriddenBy`); empty when none differs. |

`quality.effectiveGates` and `rounds[].gates` include the added checks. The
ledger records a `routing` event with the same fields and `round`: `null`
for the preflight, the round number for each escalation after a writer round
(see [ledger.md](ledger.md)). A checkpoint stores the routing it was made
with. A run without `routing` has none of these fields.
