// The ringi command: init, doctor, run, verify, sabotage
// (scripts/ringi-sabotage.mjs), hook (scripts/ringi-hook.mjs) and ci
// (scripts/ringi-ci.mjs).
// `ringi run` is the runner of
// scripts/agent-review-loop.mjs with two differences: the profile comes from
// ringi.config.mjs at the root of the Git repository of the current
// directory (loadProjectProfile, fingerprinted; it runs only when committed),
// and that root is the repository the run works on. Options go to the same parser
// (parseAgentArguments), and both hand the run to the same function
// (runWithPresentation, scripts/ringi-presentation.mjs): the loop, the
// report, the events, the presentation and the exit codes are the same.
import { readFile, realpath } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AgentWorkflowError,
  createProcessRunner,
  isRunId,
  loadProjectProfile,
  redactSensitive,
  resolveCheckpointStateDirectory,
  resolveReviewProfile,
  runAgentReviewLoop,
  verifyRunLedger,
} from './agent-review-loop-lib.mjs';
import {
  formatErrorDiagnostic,
  parseAgentArguments,
  resolveAgentRoles,
  TASK_MODE_USAGE,
} from './agent-review-dashboard.mjs';
import { runWithPresentation } from './ringi-presentation.mjs';
import {
  assertProfileCommitted,
  findRepositoryRoot,
  formatDoctorTable,
  runDoctor,
} from './ringi-doctor.mjs';
import { CI_HELP, ciCommand } from './ringi-ci.mjs';
import { createCopyRunner, guardCopy } from './ringi-copy.mjs';
import { HOOK_HELP, hookCommand, HOSTS } from './ringi-hook.mjs';
import { runHostInit, runInit } from './ringi-init.mjs';
import {
  DEFAULT_BUGS,
  DEFAULT_REVIEWS,
  MAX_BUGS,
  MAX_REVIEWS,
  MAX_REVIEW_PROFILES,
  runSabotage,
  SABOTAGE_HELP,
} from './ringi-sabotage.mjs';

const RUNNER_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

export const HELP = `Usage: ringi <command> [options]

Commands:
  init      Create ringi.config.mjs and tasks/example-task.md in the repository root
  doctor    Check the repository and this machine before a run (read-only)
  run       Run the writer, the gates and the independent review on a task
  sabotage  Plant small bugs in a copy of the change and see if the gates catch them
  verify    Verify the evidence ledger of a run (read-only)
  hook      Check a change; called by an agent host (Claude Code, Codex)
  ci        Choose the lane of a change and aggregate the required check in CI

Options:
  -h, --help     Show this help (or the help of a command)
  --version      Show the version

Run \`ringi <command> --help\` for the options of a command.
`;

export const COMMAND_HELP = {
  init: `Usage: ringi init [--host <host>] [--dry-run]

Creates ringi.config.mjs (gates inferred from the scripts check, lint and test
of package.json, plus git diff --check) and tasks/example-task.md in the root
of the current Git repository. Existing files are never overwritten;
AGENTS.md and CLAUDE.md are never created. No Git command that changes state
is run: commit ringi.config.mjs before ringi run.

With --host it creates only the hook settings of the agent host for ringi hook
(claude: .claude/settings.json, codex: .codex/hooks.json). An existing settings
file is not changed: the settings to add are printed.

Options:
  --host <host>  Create the hook settings of an agent host: ${Object.keys(HOSTS).join(', ')}
  --dry-run      Print what would be created; write nothing
  -h, --help     Show this help
`,
  doctor: `Usage: ringi doctor [--json]

Checks Node.js, Git, the branch, staged changes, package.json and the pnpm
Corepack cache or npm, AGENTS.md and CLAUDE.md, ringi.config.mjs and its providers,
the installed dependencies, the agent CLIs (their --version) and the sandbox of the
Codex writer, with the runner's own preflight functions. Read-only; no model calls,
no connection to another machine.

Options:
  --json      Print the result as JSON
  -h, --help  Show this help

Exit code: 0 when no check fails, 1 when a check fails, 2 for invalid options.
`,
  run: `Usage: ringi run <path/to/task.md> [options]

Runs the task on the Git repository of the current directory with the profile
from its ringi.config.mjs. The task path is relative to the repository root.
ringi.config.mjs and the modules it imports must be committed and match HEAD;
otherwise the run stops with PROFILE_UNCOMMITTED before any agent starts.

Options:
  --dry-run                     Run the preflight and print the plan; start no agent
  --task-mode implementation|analysis
  --review-only                 Review the uncommitted changes; start no writer
  --checkpoint                  Save a signed checkpoint after every phase
  --resume <runId>              Continue a checkpointed run after its last phase
  --review-profile <name>       A review profile of the profile's reviewer
  --implementer-model <id>      The implementer's model
  --implementer-effort <effort> The implementer's effort (profile allowlist)
  --verbose                     Show agent and gate output
  --no-animation                Plain, appended output
  --json                        Print the final report as JSON on stdout
  -h, --help                    Show this help

Exit code: 0 for a completed run, 1 for a stopped run, 2 for invalid arguments
or outside a Git repository.
`,
  verify: `Usage: ringi verify <runId> [--json]

Verifies the evidence ledger of a run of the Git repository of the current
directory (.agent-review-loop/runs/<runId>/ledger.jsonl): the prev chain,
seq, every mac with the checkpoint key, report.ledger and the fingerprints
of report.json, and for a resumed run the ledger it continues. Read-only:
the key is never created. Without the key only the chain is verified, which
does not prove that the ledger is authentic. With the key, a ledger without
mac is unverified: written before the key existed, or with its macs removed.
See docs/ledger.md.

Options:
  --json      Print the result as JSON
  -h, --help  Show this help

Exit code: 0 when the ledger verifies, 1 at the first mismatch or when it is
unverified, 2 for invalid arguments or outside a Git repository.
`,
  sabotage: SABOTAGE_HELP,
  hook: HOOK_HELP,
  ci: CI_HELP,
};

const write = (stream, text) => stream.write(text.endsWith('\n') ? text : `${text}\n`);

function usageError(message, help) {
  write(process.stderr, `ringi: ${message}\n\n${help}`);
  return 2;
}

async function version() {
  const packageJson = JSON.parse(
    await readFile(join(RUNNER_ROOT, 'package.json'), 'utf8'),
  );
  return packageJson.version;
}

const isHelp = (argument) => argument === '--help' || argument === '-h';

// findRepositoryRoot refused GIT_DIR or GIT_WORK_TREE.
const gitLocationError = (error) =>
  error instanceof AgentWorkflowError && error.code === 'INVALID_CONFIGURATION';

export async function main(argv) {
  const [command, ...args] = argv;
  if (command === undefined) return usageError('missing command.', HELP);
  if (isHelp(command)) {
    write(process.stdout, HELP);
    return 0;
  }
  if (command === '--version') {
    write(process.stdout, `ringi (Ringi Gate) ${await version()}`);
    return 0;
  }
  if (command.startsWith('-'))
    return usageError(`unknown option ${JSON.stringify(command)}.`, HELP);
  if (!Object.hasOwn(COMMAND_HELP, command))
    return usageError(`unknown command ${JSON.stringify(command)}.`, HELP);
  if (args.some(isHelp)) {
    write(process.stdout, COMMAND_HELP[command]);
    return 0;
  }
  if (command === 'init') return initCommand(args);
  if (command === 'doctor') return doctorCommand(args);
  if (command === 'verify') return verifyCommand(args);
  if (command === 'sabotage') return sabotageCommand(args);
  if (command === 'hook') return hookCommand(args);
  if (command === 'ci') return ciCommand(args);
  return runCommand(args);
}

// Warnings of a result: what a chain without a verified mac does not prove.
// A ledger without a mac may have been written without the key or had its
// macs removed; the two cannot be told apart.
const VERIFY_WARNINGS = {
  absent:
    'The ledger has no mac (it was written without the checkpoint key, or its macs were removed): only the hash chain was verified, which does not prove that the ledger is authentic.',
  'not-verified':
    'The checkpoint key is not available: only the hash chain was verified, which does not prove that the ledger is authentic.',
  unverified:
    'The checkpoint key exists but the ledger has no mac: it was written without the key, or its macs were removed. Only the hash chain was verified, which does not prove that the ledger is authentic.',
};
const KEY_WARNINGS = {
  'key-unsafe':
    'The checkpoint key exists but is not a private file of the current user (mode 0600) in a private directory (mode 0700); it was not used.',
};

async function verifyCommand(args) {
  const json = args.includes('--json');
  const operands = args.filter((argument) => argument !== '--json');
  const unknown = operands.find((argument) => argument.startsWith('-'));
  if (unknown !== undefined)
    return usageError(`unknown option ${JSON.stringify(unknown)} for verify.`, COMMAND_HELP.verify);
  if (operands.length !== 1)
    return usageError('verify takes exactly one run id.', COMMAND_HELP.verify);
  const [runId] = operands;
  if (!isRunId(runId))
    return usageError(`${JSON.stringify(runId)} is not a run id.`, COMMAND_HELP.verify);
  const runner = createProcessRunner({ output: { write() {} } });
  let root;
  try {
    root = await findRepositoryRoot(runner, process.cwd());
  } catch (error) {
    write(
      process.stderr,
      gitLocationError(error)
        ? `ringi verify: ${error.message}`
        : 'ringi verify: not inside a Git repository.',
    );
    return 2;
  }
  const result = await verifyRunLedger({
    repositoryRoot: root,
    runId,
    stateDirectory: resolveCheckpointStateDirectory(process.env),
  });
  const verifyWarning =
    result.status === 'unverified'
      ? VERIFY_WARNINGS.unverified
      : VERIFY_WARNINGS[result.mac];
  const warnings = [
    ...(KEY_WARNINGS[result.key] ? [KEY_WARNINGS[result.key]] : []),
    ...(verifyWarning ? [verifyWarning] : []),
  ];
  if (json) {
    write(process.stdout, JSON.stringify({ ...result, warnings }, null, 2));
  } else {
    const lines = [
      result.status === 'fail'
        ? `fail: ${result.ledger}`
        : `${result.status}: ${result.ledger} (${result.events} events, ${result.mac === 'verified' ? 'chain and mac verified' : 'chain only'})`,
      ...(result.headHash ? [`head: ${result.headHash}`] : []),
      ...(result.failure
        ? [
            `first mismatch${result.failure.seq ? ` (event ${result.failure.seq})` : ''}: ${result.failure.check}: ${result.failure.message}`,
          ]
        : []),
      ...warnings.map((warning) => `warning: ${warning}`),
    ];
    write(process.stdout, lines.join('\n'));
  }
  // 'unverified' is not a success: with the key present, a ledger without a
  // mac is what a rewrite without the key looks like. Exit code 2 stays for
  // argument and repository errors.
  return result.status === 'ok' ? 0 : 1;
}

async function initCommand(args) {
  const hostAt = args.indexOf('--host');
  const hostId = hostAt === -1 ? undefined : (args[hostAt + 1] ?? '');
  if (hostId !== undefined && !Object.hasOwn(HOSTS, hostId))
    return usageError(
      `--host must be one of: ${Object.keys(HOSTS).join(', ')}.`,
      COMMAND_HELP.init,
    );
  const unknown = args.find(
    (argument, index) =>
      argument !== '--dry-run' &&
      (hostAt === -1 || (index !== hostAt && index !== hostAt + 1)),
  );
  if (unknown !== undefined)
    return usageError(
      `unknown option or argument ${JSON.stringify(unknown)} for init.`,
      COMMAND_HELP.init,
    );
  const runner = createProcessRunner({ output: { write() {} } });
  let root;
  try {
    root = await findRepositoryRoot(runner, process.cwd());
  } catch (error) {
    write(
      process.stderr,
      gitLocationError(error)
        ? `ringi init: ${error.message}`
        : 'ringi init: not inside a Git repository. Run `git init` first.',
    );
    return 1;
  }
  if ((await realpath(process.cwd())) !== root) {
    write(
      process.stderr,
      'ringi init: run it in the root of the Git repository (the directory that contains .git).',
    );
    return 1;
  }
  const dryRun = args.includes('--dry-run');
  let lines;
  try {
    lines =
      hostId === undefined
        ? await runInit({ root, dryRun })
        : await runHostInit({ root, dryRun, host: HOSTS[hostId] });
  } catch (error) {
    if (!(error instanceof AgentWorkflowError)) throw error;
    write(process.stderr, `ringi init: ${error.message}`);
    return 1;
  }
  write(process.stdout, lines.join('\n'));
  return 0;
}

async function doctorCommand(args) {
  const unknown = args.find((argument) => argument !== '--json');
  if (unknown !== undefined)
    return usageError(
      `unknown option or argument ${JSON.stringify(unknown)} for doctor.`,
      COMMAND_HELP.doctor,
    );
  const { runner, last } = createCopyRunner();
  // A signal during these checks first ends the process they started, and the
  // check removes its temporary files; then the signal ends this process.
  const guarded = async (check) => {
    let received;
    const guard = guardCopy({
      runner,
      last,
      directory: () => undefined,
      onInterrupt: (signal) => {
        received = signal;
      },
    });
    try {
      return await check();
    } finally {
      guard.release();
      if (received) process.kill(process.pid, received);
    }
  };
  const result = await runDoctor({ runner, guarded });
  write(
    process.stdout,
    args.includes('--json')
      ? JSON.stringify(result, null, 2)
      : formatDoctorTable(result),
  );
  return result.status === 'fail' ? 1 : 0;
}

async function sabotageCommand(args) {
  const wrong = (message) => usageError(message, COMMAND_HELP.sabotage);
  const options = { max: DEFAULT_BUGS, dryRun: false, json: false };
  const operands = [];
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === '--dry-run') options.dryRun = true;
    else if (argument === '--json') options.json = true;
    else if (argument === '--max') {
      index += 1;
      const value = args[index] ?? '';
      if (!/^[1-9]\d?$/.test(value) || Number(value) > MAX_BUGS)
        return wrong(`--max must be a whole number from 1 to ${MAX_BUGS}.`);
      options.max = Number(value);
    } else if (argument === '--review') {
      // The number is optional; anything else after it is the next argument.
      options.review = DEFAULT_REVIEWS;
      if (/^\d+$/.test(args[index + 1] ?? '')) {
        index += 1;
        options.review = Number(args[index]);
        if (options.review < 1 || options.review > MAX_REVIEWS)
          return wrong(`--review takes a whole number from 1 to ${MAX_REVIEWS}.`);
      }
    } else if (argument === '--misleading-comments') options.misleadingComments = true;
    else if (argument === '--review-profiles') {
      index += 1;
      const names = (args[index] ?? '').split(',');
      if (
        names.length < 2 ||
        names.length > MAX_REVIEW_PROFILES ||
        names.includes('') ||
        new Set(names).size < names.length
      )
        return wrong(
          `--review-profiles takes 2 to ${MAX_REVIEW_PROFILES} different names of review profiles, separated by commas.`,
        );
      options.reviewProfiles = names;
    } else if (argument.startsWith('-'))
      return wrong(`unknown option ${JSON.stringify(argument)} for sabotage.`);
    else operands.push(argument);
  }
  if (operands.length !== 1) return wrong('sabotage takes exactly one task file.');
  if (options.reviewProfiles && !options.review)
    return wrong('--review-profiles needs --review.');
  if (options.misleadingComments && !options.review)
    return wrong('--misleading-comments needs --review.');
  if (options.misleadingComments && options.reviewProfiles)
    return wrong('--misleading-comments and --review-profiles cannot be used together.');
  return runSabotage({ ...options, taskPath: operands[0] });
}

// A stop before the runner starts (profile not committed, not loadable or
// invalid): the
// same diagnostic as a stopped dry-run, and the JSON report with --json.
function stopBeforeRun(error, args) {
  const report = {
    schemaVersion: 2,
    status: 'STOPPED',
    code: error instanceof AgentWorkflowError ? error.code : 'UNEXPECTED_ERROR',
    stage: error instanceof AgentWorkflowError ? error.stage : 'preflight',
    error: redactSensitive(error instanceof Error ? error.message : String(error)),
    resume:
      (error instanceof AgentWorkflowError ? error.resume : undefined) ??
      'Fix ringi.config.mjs (see docs/profile.md); `ringi doctor` checks it. Then run the task again.',
    publicationApproved: false,
  };
  if (args.includes('--json'))
    process.stdout.write(`${JSON.stringify(report)}\n`);
  process.stderr.write(`${formatErrorDiagnostic(report, redactSensitive)}\n`);
  return 1;
}

async function runCommand(args) {
  const gitRunner = createProcessRunner({ output: { write() {} } });
  let repositoryRoot;
  try {
    repositoryRoot = await findRepositoryRoot(gitRunner, process.cwd());
  } catch (error) {
    if (gitLocationError(error)) return stopBeforeRun(error, args);
    write(process.stderr, 'ringi run: not inside a Git repository.');
    return 2;
  }
  let loaded;
  try {
    // Only a committed profile runs: ringi.config.mjs is checked before its
    // import, the modules it imports after the load, before any agent
    // process and before the dry-run plan (PROFILE_UNCOMMITTED).
    await assertProfileCommitted({ runner: gitRunner, root: repositoryRoot });
    loaded = await loadProjectProfile({ repositoryRoot });
    await assertProfileCommitted({
      runner: gitRunner,
      root: repositoryRoot,
      projectProfile: loaded.projectProfile,
    });
  } catch (error) {
    return stopBeforeRun(error, args);
  }
  const { profile: PROFILE, projectProfile } = loaded;

  // From here on: the flow of scripts/agent-review-loop.mjs.
  const { implementer, reviewer } = resolveAgentRoles(PROFILE);
  const parsed = parseAgentArguments(args, PROFILE);
  const criticalOpus = Object.hasOwn(reviewer.profiles, 'critical-opus')
    ? resolveReviewProfile('critical-opus', reviewer)
    : undefined;
  const [criticalOpusAttempt] = criticalOpus?.attempts ?? [];
  const usage = [
    `Usage: ringi run path/to/task.md [--task-mode ${TASK_MODE_USAGE}] [--implementer-model <id>] [--implementer-effort ${implementer.allowedEfforts.join('|')}] [--review-profile ${Object.keys(reviewer.profiles).join('|')}] [--review-only] [--checkpoint] [--resume <runId>] [--dry-run] [--verbose] [--no-animation] [--json]`,
    ...(criticalOpus
      ? [
          `critical-opus: model ${criticalOpusAttempt.model}; effort ${criticalOpusAttempt.effort}; attempts ${criticalOpus.attempts.length}; fallback ${criticalOpus.fallbackAllowed ? 'allowed' : 'none'}.`,
        ]
      : []),
  ].join('\n');

  if (parsed.error) {
    console.error(`${parsed.error}\n${usage}`);
    return 2;
  }
  // The flow of scripts/agent-review-loop.mjs, with the project profile's
  // record for the core.
  return runWithPresentation({
    profile: PROFILE,
    repositoryRoot,
    parsed,
    runAgentReviewLoop,
    loopOptions: { projectProfile },
  });
}
