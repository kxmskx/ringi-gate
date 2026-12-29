// Ringi Gate project profile, created by `ringi init`.
//
// The runner loads this file once, from the repository root, before the
// first round, and records the SHA-256 of this file and of every module it
// imports. If the writer (or a gate) changes any of them during a run, the
// run stops with PROFILE_MODIFIED. Imports must be relative paths or
// Node.js built-ins.
//
// Every field is described in docs/profile.md of Ringi Gate
// (ringi-gate). Fields left out (taskSchema, taskClasses,
// docsCandidatePolicy, implementer, reviewer) take the core defaults.
//
// checks: the only commands the runner may run as gates. An npm check
// names a script of package.json and always runs as
// `npm run <script> [--workspace <package>]`; a git check is limited to
// `git diff --check`. The check name must equal the program and its
// arguments joined with spaces.
export const PROFILE = {
  title: 'RINGI',
  tempPrefix: 'ringi-review-',
  checks: {
    'npm run lint': {
      program: 'npm',
      args: ['run', 'lint'],
      timeoutMs: 20 * 60_000,
    },
    'npm run test': {
      program: 'npm',
      args: ['run', 'test'],
      timeoutMs: 20 * 60_000,
    },
    'git diff --check': {
      program: 'git',
      args: ['diff', '--check'],
      timeoutMs: 2 * 60_000,
    },
  },
  // base: gates of every implementation task; docs: gates of
  // documentation-only task classes.
  checkSets: {
    base: ['npm run lint', 'npm run test', 'git diff --check'],
    docs: ['git diff --check'],
  },
  // Paths that require a check named in the task, for example
  // { check: 'npm run test', prefixes: ['src/db/'], paths: [],
  //   code: 'DATABASE_GATE' }.
  requiredGateRules: [],
  // A correction of such a finding must bring a test that fails on the code
  // before it (docs/profile.md, regressionProof):
  // regressionProof: { severities: ['BLOCKER', 'HIGH'] },
  // Language of the runner's messages, of the agent prompts and of the
  // default task schema: 'en' or 'pl'.
  locale: 'en',
};
