// ringi sabotage: would the gates of a task catch a bug in this change? It
// plants small bugs (scripts/ringi-sabotage-mutations.mjs) in the changed
// lines of the uncommitted candidate, one at a time, runs the task's gates
// and reports which bugs they caught and which survived. No model, no agent
// CLI. See docs/sabotage.md.
//
// Two rules come before everything else here:
// - The repository is only read. The bugs are written in a copy of it in a
//   private temporary directory, which is removed at the end, also after an
//   error or an interrupt. Git runs in the repository with settings that keep
//   it from refreshing the index.
// - Nothing but a verdict of a gate counts as caught: a gate that finished
//   with a failure, or that ran out of time. A gate that did not start, was
//   killed or interrupted, or changed files stops the measurement, a gate that
//   failed while the machine or this process was paused is run again, and the
//   gates must pass on the clean copy before the first bug and after the last.
//   What a gate leaves running in its process group is killed when it exits.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants as fsConstants, rmSync } from 'node:fs';
import {
  chmod,
  copyFile,
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import {
  basename,
  delimiter,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { formatErrorDiagnostic, stripAnsi } from './agent-review-dashboard.mjs';
import {
  AgentWorkflowError,
  createProcessRunner,
  internal,
  loadProjectProfile,
  loadTaskFile,
  redactSensitive,
} from './agent-review-loop-lib.mjs';
import { withLocale } from './messages/index.mjs';
import { assertProfileCommitted, findRepositoryRoot } from './ringi-doctor.mjs';
import {
  applyMutation,
  findMutations,
  isMutationSource,
  mutationLines,
  selectMutations,
} from './ringi-sabotage-mutations.mjs';

export const DEFAULT_BUGS = 10;
export const MAX_BUGS = 50;

export const SABOTAGE_HELP = `Usage: ringi sabotage <path/to/task.md> [--max <n>] [--dry-run] [--json]

Would the gates catch a bug in this change? Plants small bugs in the changed
lines of the uncommitted changes, one at a time, in a temporary copy of the
repository, runs the gates of the task there and shows which bugs were caught
and which survived. The repository itself is not changed. No model and no
agent CLI. The gates run once per bug and twice without one.

Options:
  --max <n>   At most n bugs, 1 to ${MAX_BUGS} (default ${DEFAULT_BUGS})
  --dry-run   Print the chosen bugs; make no copy and run no gate
  --json      Print the result as JSON on stdout
  -h, --help  Show this help

Exit code: 0 when the measurement is complete (also when bugs survived), 1
when there is no valid measurement, 2 for invalid arguments or outside a Git
repository.
`;

// The time limit of a gate with a bug in place: this many times its slowest
// green run, at least the minimum, never above the profile's limit.
const LIMIT_FACTOR = 5;
const MIN_LIMIT_MS = 2 * 60_000;
const MAX_LINE_WIDTH = 110;
// A longer gap between two ticks of a timer means that this process or the
// machine was paused; a gate that failed or ran out of time then is run again.
const TICK_MS = 500;
const MAX_GAP_MS = 2_000;
const MAX_ATTEMPTS = 3;
// How long a process that left the group of an ended gate may keep the output
// open, and how long a killed group may take to end.
const OUTPUT_GRACE_MS = 1_000;
const GROUP_END_MS = 5_000;
// The runner drops the whole output of a stream that is too long; this much of
// its end is kept here for NOT_FOUND.
const TAIL_BYTES = 8 * 1024;
// How many entries of node_modules outside the repository are looked at.
const MAX_OUTSIDE_ENTRIES = 50_000;
const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGQUIT'];
// A gate that ended this way was stopped from outside or did not start (126
// and 127 of a shell, 128 plus the signal): no verdict.
const OUTSIDE_SIGNALS = new Set([...SIGNALS, 'SIGKILL']);
const NO_VERDICT_CODES = new Set([126, 127, 129, 130, 131, 137, 143]);
// pnpm turns the exit code 127 of a script (program not found) into 1; only
// these lines of pnpm and of the shell tell it from a failure. npm keeps it.
const NOT_FOUND =
  /^(?:\s*\[?ELIFECYCLE\]?\s+Command failed\.|spawn ENOENT|(?:.*\s)?sh: (?:(?:line )?\d+: )?.*: (?:command )?not found)\s*$/m;
const UNSAFE_CHARACTERS =
  /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]+/g;

const write = (stream, text) => stream.write(text.endsWith('\n') ? text : `${text}\n`);
const note = (text) => write(process.stderr, `ringi sabotage: ${text}`);

// Text from the repository for the terminal and the JSON output: one line,
// no control or invisible characters, secrets redacted.
const printable = (value) =>
  redactSensitive(stripAnsi(value).replace(UNSAFE_CHARACTERS, ' ')).trim();
const shortened = (text) =>
  text.length > MAX_LINE_WIDTH ? `${text.slice(0, MAX_LINE_WIDTH - 1)}…` : text;

const stopped = (message, code, stage, resume) =>
  new AgentWorkflowError(message, { code, stage, resume });

// options: { taskPath, max, dryRun, json }; the arguments are read in
// ringi-cli.mjs. Returns the exit code.
export async function runSabotage(options) {
  // The process started last. When it exits, the rest of its group is killed.
  const last = {};
  const runner = createProcessRunner({
    output: { write() {} },
    spawnImpl: (...parameters) => {
      const child = spawn(...parameters);
      last.child = child;
      child.once('exit', () => killGroup(child));
      return child;
    },
  });
  const git = repositoryRunner(runner);
  let root;
  try {
    root = await findRepositoryRoot(git, process.cwd());
  } catch (error) {
    write(
      process.stderr,
      error instanceof AgentWorkflowError && error.code === 'INVALID_CONFIGURATION'
        ? `ringi sabotage: ${error.message}`
        : 'ringi sabotage: not inside a Git repository.',
    );
    return 2;
  }
  // What a stop report can already say.
  const known = {};
  try {
    // Only a committed profile is loaded, as in ringi run.
    await assertProfileCommitted({ runner: git, root });
    const { profile, projectProfile } = await loadProjectProfile({
      repositoryRoot: root,
    });
    await assertProfileCommitted({ runner: git, root, projectProfile });
    const report = await withLocale(internal.profileLocale(profile), async () => {
      const plan = await planBugs({
        git,
        root,
        profile: internal.resolveRunnerProfile(profile),
        profileFiles: projectProfile.files.map(({ path }) => path),
        options,
        known,
      });
      return options.dryRun
        ? { ...plan.report, status: 'DRY_RUN_OK' }
        : measure({ runner, git, last, root, plan });
    });
    write(
      process.stdout,
      options.json ? JSON.stringify(report, null, 2) : formatReport(report),
    );
    return 0;
  } catch (error) {
    return reportStop(error, { json: options.json, known });
  }
}

// Kills the process group of a process started here (the runner gives each
// one a group of its own) and tells whether something of it was still there.
// The system does not give the number of a group to a new process while the
// group exists. So the number is ours as long as the process has not been
// reaped, and after that unless a process with that number exists again.
function killGroup(child) {
  if (!child?.pid || process.platform === 'win32') return false;
  if (child.exitCode !== null || child.signalCode !== null) {
    try {
      process.kill(child.pid, 0);
      return false;
    } catch (error) {
      if (error?.code !== 'ESRCH') return false;
    }
  }
  try {
    process.kill(-child.pid, 'SIGKILL');
    return true;
  } catch (error) {
    // EPERM: what is left has ended but was not reaped yet.
    return error?.code !== 'ESRCH';
  }
}

// Watches for a pause of this process (Ctrl+Z) or of the machine (sleep):
// the returned function ends the watch and tells whether there was one.
function watchPauses() {
  const clocks = () => [Date.now(), performance.now()];
  let before = clocks();
  let paused = false;
  const tick = () => {
    const now = clocks();
    if (now.some((value, index) => value - before[index] > MAX_GAP_MS)) paused = true;
    before = now;
  };
  const timer = setInterval(tick, TICK_MS);
  return () => {
    clearInterval(timer);
    tick();
    return paused;
  };
}

function reportStop(error, { json, known }) {
  const workflowError = error instanceof AgentWorkflowError ? error : undefined;
  const report = {
    schemaVersion: 1,
    status: 'STOPPED',
    code: workflowError?.code ?? 'UNEXPECTED_ERROR',
    stage: workflowError?.stage ?? 'workflow',
    error: redactSensitive(error instanceof Error ? error.message : String(error)),
    resume:
      workflowError?.resume ??
      'Fix the cause and run ringi sabotage again. There is no result of this run.',
    ...known,
  };
  if (json) write(process.stdout, JSON.stringify(report, null, 2));
  write(process.stderr, formatErrorDiagnostic(report, redactSensitive));
  return 1;
}

// Git in the repository and in its copy: without optional locks and without
// the index refresh of git diff (which ignores that setting), without a file
// system monitor, a lazy fetch or hooks, and without the GIT_* variables of
// the caller, which could name another index or object directory. The user's
// Git configuration stays.
export function repositoryRunner(runner) {
  const kept = ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM', 'GIT_CONFIG_NOSYSTEM'];
  return {
    ...runner,
    run(program, args, options = {}) {
      if (program !== 'git') return runner.run(program, args, options);
      const env = Object.fromEntries(
        Object.entries(options.env ?? process.env).filter(
          ([name]) => !name.startsWith('GIT_') || kept.includes(name),
        ),
      );
      return runner.run(
        program,
        [
          '-c', 'core.fsmonitor=false',
          '-c', 'core.hooksPath=/dev/null',
          '-c', 'diff.autoRefreshIndex=false',
          ...args,
        ],
        {
          ...options,
          env: {
            ...env,
            GIT_OPTIONAL_LOCKS: '0',
            GIT_NO_LAZY_FETCH: '1',
            GIT_TERMINAL_PROMPT: '0',
          },
        },
      );
    },
  };
}

async function gitOutput(git, cwd, args, stage) {
  const result = await internal.requiredRun(
    git,
    'git',
    args,
    { cwd, stage, exactStdoutLimitBytes: internal.MAX_DIFF_BYTES },
    `git ${args.find((argument) => !argument.startsWith('-'))}`,
  );
  return result.stdout;
}

const nullSeparated = (text) => text.split('\0').filter(Boolean);
const isInside = (directory, path) => {
  const rest = relative(directory, path);
  return rest !== '..' && !rest.startsWith(`..${sep}`) && !isAbsolute(rest);
};
const fileState = (content, executable) =>
  `file ${executable ? 'x' : '-'} ${createHash('sha256').update(content).digest('hex')}`;

// HEAD, the branch, the staged paths and every tracked or not ignored file
// of a working tree, for an exact comparison. Used by ringi hook too.
export async function readState(git, root, stage) {
  const text = async (...args) => (await gitOutput(git, root, args, stage)).trim();
  const state = {
    head: await text('rev-parse', 'HEAD'),
    branch: await text('rev-parse', '--symbolic-full-name', 'HEAD'),
    staged: await text('diff', '--cached', '--name-only', '-z'),
    files: new Map(),
  };
  const paths = nullSeparated(
    await gitOutput(
      git,
      root,
      ['ls-files', '-z', '--cached', '--others', '--exclude-standard'],
      stage,
    ),
  );
  for (const path of new Set(paths)) {
    if (path.split('/')[0] === internal.STATE_DIRECTORY) continue;
    if (path.endsWith('/'))
      throw stopped(
        `${JSON.stringify(path)} is another Git repository inside this one.`,
        'UNSUPPORTED_FILE_TYPE',
        stage,
      );
    const absolute = join(root, path);
    const metadata = await lstat(absolute).catch((error) => {
      if (['ENOENT', 'ENOTDIR'].includes(error?.code)) return undefined;
      throw error;
    });
    state.files.set(
      path,
      metadata === undefined
        ? 'missing'
        : metadata.isSymbolicLink()
          ? `link ${await readlink(absolute)}`
          : metadata.isFile()
            ? fileState(await readFile(absolute), (metadata.mode & 0o111) !== 0)
            : 'other',
    );
  }
  return state;
}

// What differs between two states, or undefined.
function stateDifference(expected, actual) {
  if (expected.head !== actual.head) return 'HEAD';
  if (expected.branch !== actual.branch) return 'the branch';
  if (expected.staged !== actual.staged) return 'the Git index';
  for (const path of new Set([...expected.files.keys(), ...actual.files.keys()]))
    if (expected.files.get(path) !== actual.files.get(path)) return JSON.stringify(path);
  return undefined;
}

// The added and changed lines of a tracked file, as line numbers.
async function changedLines(git, root, path) {
  const diff = await gitOutput(
    git,
    root,
    [
      '--literal-pathspecs', 'diff', '--no-ext-diff', '--no-textconv', '--no-renames',
      '--no-color', '--text', '--unified=0', '--inter-hunk-context=0', 'HEAD', '--', path,
    ],
    'preflight',
  );
  const lines = new Set();
  for (const [, start, count = '1'] of diff.matchAll(
    /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm,
  ))
    for (let index = 0; index < Number(count); index += 1)
      lines.add(Number(start) + index);
  return lines;
}

// The preflight: the task, the candidate and the chosen bugs. Read-only.
async function planBugs({ git, root, profile, profileFiles, options, known }) {
  await internal.readBranch(git, root);
  await internal.assertNoStagedChanges(git, root);
  const task = await loadTaskFile({ repositoryRoot: root, taskPath: options.taskPath, profile });
  known.task = { path: printable(task.path), sha256: task.hash };
  const state = await readState(git, root, 'preflight');
  known.head = state.head;
  const untracked = new Set(
    nullSeparated(
      await gitOutput(git, root, ['ls-files', '-z', '--others', '--exclude-standard'], 'preflight'),
    ),
  );
  const candidate = [
    ...new Set([
      ...nullSeparated(
        await gitOutput(
          git,
          root,
          ['diff', '--no-ext-diff', '--no-renames', '--name-only', '-z', 'HEAD', '--'],
          'preflight',
        ),
      ),
      ...untracked,
    ]),
  ].sort();
  if (!candidate.some((path) => path !== task.path))
    throw stopped(
      'There are no uncommitted changes relative to HEAD, so there is no line to plant a bug in.',
      'INVALID_TASK',
      'preflight',
    );
  const places = [];
  const sources = new Map();
  const unreadable = [];
  for (const path of candidate) {
    if (
      !isMutationSource(path) ||
      path === task.path ||
      profileFiles.includes(path) ||
      internal.isDependencyInputPath(path) ||
      !state.files.get(path)?.startsWith('file ')
    )
      continue;
    const absolute = join(root, path);
    // Not through a symbolic link in a parent directory.
    if ((await realpath(absolute)) !== absolute) continue;
    const content = await readFile(absolute);
    const executable = state.files.get(path).startsWith('file x');
    if (fileState(content, executable) !== state.files.get(path))
      throw stopped(
        `${JSON.stringify(path)} changed while it was being read.`,
        'WORKING_TREE_CHANGED',
        'preflight',
      );
    const source = content.toString('utf8');
    const found = Buffer.from(source, 'utf8').equals(content)
      ? findMutations(
          source,
          path,
          untracked.has(path) ? null : await changedLines(git, root, path),
        )
      : undefined;
    if (found === undefined) unreadable.push(path);
    else if (found.length > 0) {
      places.push(...found);
      sources.set(path, { content, source, executable });
    }
  }
  if (places.length === 0)
    throw stopped(
      `No place for a bug in the changed lines of JavaScript and TypeScript files${unreadable.length > 0 ? ` (not read with certainty: ${unreadable.map((path) => JSON.stringify(path)).join(', ')})` : ''}.`,
      'INVALID_TASK',
      'preflight',
      'See docs/sabotage.md for the kinds of bugs and the files that are left out.',
    );
  const bugs = selectMutations(places, options.max);
  return {
    profile,
    task,
    state,
    sources,
    bugs,
    report: {
      schemaVersion: 1,
      status: 'COMPLETED',
      ...known,
      baseline: null,
      mutations: bugs.map((site) => {
        const { before, after } = mutationLines(sources.get(site.path).source, site);
        return {
          file: printable(site.path),
          line: site.line,
          kind: site.kind,
          before: printable(before),
          after: printable(after),
        };
      }),
      summary: {
        places: places.length,
        files: sources.size,
        unreadable: unreadable.map(printable),
        planted: options.dryRun ? 0 : bugs.length,
      },
    },
  };
}

// Where a path leads, links followed; for a missing end, where it would be
// created. undefined for a loop of links.
async function linkTarget(path, depth = 0) {
  if (depth > 40) return undefined;
  try {
    return await realpath(path);
  } catch (error) {
    if (!['ENOENT', 'ENOTDIR'].includes(error?.code)) return undefined;
  }
  const directory = await linkTarget(dirname(path), depth + 1);
  if (directory === undefined) return undefined;
  const target = await readlink(path).catch(() => undefined);
  return target === undefined
    ? join(directory, basename(path))
    : linkTarget(resolve(directory, target), depth + 1);
}

// The directories of the repository: this working tree, its Git directory
// and its other working trees.
async function repositoryDirectories(git, root) {
  const common = (
    await gitOutput(
      git,
      root,
      ['rev-parse', '--path-format=absolute', '--git-common-dir'],
      'preflight',
    )
  ).replace(/\n$/, '');
  const worktrees = nullSeparated(
    await gitOutput(git, root, ['worktree', 'list', '--porcelain', '-z'], 'preflight'),
  )
    .filter((line) => line.startsWith('worktree '))
    .map((line) => line.slice('worktree '.length));
  return Promise.all(
    [root, common, ...worktrees].map((path) => realpath(path).catch(() => path)),
  );
}

// A copy of the repository with ignored files and node_modules, and with a
// Git directory of its own: every object and ref, but no remote, hook or
// configuration of the original.
async function copyRepository({ runner, git, root, copy, directories }) {
  const run = (cwd, ...args) => gitOutput(git, cwd, args, 'snapshot');
  await mkdir(dirname(copy), { mode: 0o700 });
  await run(
    root,
    'clone', '--quiet', '--origin', 'origin', '--no-checkout', '--no-hardlinks',
    '--template=', '--', root, copy,
  );
  // The clone names the original as its remote; its refs come as they are.
  await run(copy, 'remote', 'remove', 'origin');
  await run(
    copy,
    'fetch', '--quiet', '--no-auto-maintenance', '--no-write-fetch-head',
    '--no-recurse-submodules', '--update-head-ok', '--update-shallow', '--',
    root, '+refs/*:refs/*',
  );
  // Ignore rules that are not in the working tree.
  const exclude = (
    await run(root, 'rev-parse', '--path-format=absolute', '--git-path', 'info/exclude')
  ).replace(/\n$/, '');
  await mkdir(join(copy, '.git', 'info'), { recursive: true });
  await copyFile(exclude, join(copy, '.git', 'info', 'exclude')).catch((error) => {
    if (error?.code !== 'ENOENT') throw error;
  });
  await cp(root, copy, {
    recursive: true,
    verbatimSymlinks: true,
    preserveTimestamps: true,
    mode: fsConstants.COPYFILE_FICLONE,
    async filter(source) {
      assertRunning(runner);
      if (source === root) return true;
      // Also in subdirectories: the .git file of a linked worktree names the
      // Git directory of the original.
      if (basename(source).toLowerCase() === '.git') return false;
      if (source === join(root, internal.STATE_DIRECTORY)) return false;
      const metadata = await lstat(source);
      return metadata.isFile() || metadata.isDirectory() || metadata.isSymbolicLink();
    },
  }).catch((error) => {
    if (!['EACCES', 'EPERM'].includes(error?.code)) throw error;
    throw stopped(
      `The repository cannot be copied: no permission for ${JSON.stringify(error.path ?? root)}.`,
      'INVALID_CONFIGURATION',
      'snapshot',
      'Every file of the repository must be readable, also the ignored ones. Change the permissions or move the file out of the repository, then run ringi sabotage again.',
    );
  });
  await run(copy, 'reset', '--quiet');
  const outside = new Set();
  await detachCopy({ runner, root, copy, directories, outside, directory: copy });
  await assertOutsideDetached({ runner, directories, outside });
}

// Nothing in the copy may lead back to the original: a symbolic link that
// does stops the measurement, and the paths pnpm writes into the scripts of
// node_modules/.bin (NODE_PATH) are changed to the copy. Adds the ends of the
// links that lead somewhere else to outside.
async function detachCopy({ runner, root, copy, directories, outside, directory }) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    assertRunning(runner);
    const path = join(directory, entry.name);
    if (entry.isSymbolicLink()) {
      const end = await linkTarget(path);
      const targets = [resolve(directory, await readlink(path)), end].filter(
        (target) => target !== undefined,
      );
      if (targets.some((target) => directories.some((original) => isInside(original, target))))
        throw stopped(
          `The symbolic link ${JSON.stringify(relative(copy, path))} leads to the original repository, so a gate in the copy could change it.`,
          'SYMLINK_ESCAPE',
          'snapshot',
          'Replace the link by a relative link inside the repository, then run ringi sabotage again.',
        );
      if (end !== undefined && !isInside(copy, end)) outside.add(end);
    } else if (entry.isDirectory()) {
      if (path !== join(copy, '.git'))
        await detachCopy({ runner, root, copy, directories, outside, directory: path });
    } else if (entry.isFile() && basename(directory) === '.bin') {
      const { mode, size } = await lstat(path);
      if (size > 64 * 1024) continue;
      const script = await readFile(path);
      if (!script.includes(root)) continue;
      await chmod(path, mode | 0o200);
      await writeFile(path, script.toString('latin1').replaceAll(
        Buffer.from(root).toString('latin1'),
        () => Buffer.from(copy).toString('latin1'),
      ), 'latin1');
    }
  }
}

// A package outside the repository can import the original through a link in
// a node_modules directory where Node.js looks for its imports: its own and
// those of the directories above it. The links there are followed as well.
async function assertOutsideDetached({ runner, directories, outside }) {
  const seen = new Set();
  let entries = 0;
  // The loop also reaches what is added to the set on the way.
  for (const start of outside) {
    let directory = start;
    let parent = dirname(directory);
    do {
      const modules = join(directory, 'node_modules');
      directory = parent;
      parent = dirname(directory);
      if (seen.has(modules)) continue;
      seen.add(modules);
      const paths = [];
      for (const name of await readdir(modules).catch(() => [])) {
        const path = join(modules, name);
        if (!name.startsWith('@')) paths.push(path);
        else
          for (const inner of await readdir(path).catch(() => []))
            paths.push(join(path, inner));
      }
      for (const path of paths) {
        assertRunning(runner);
        entries += 1;
        if (entries > MAX_OUTSIDE_ENTRIES) {
          note('not every package outside the repository was checked for links to it');
          return;
        }
        const target = await linkTarget(path);
        if (target === undefined) continue;
        if (directories.some((original) => isInside(original, target)))
          throw stopped(
            `${JSON.stringify(path)} leads to the original repository, and a package that the repository links to can import it, so a gate would test the original and not the copy.`,
            'SYMLINK_ESCAPE',
            'snapshot',
            'Remove one of the two links, then run ringi sabotage again.',
          );
        outside.add(target);
      }
    } while (directory !== parent);
  }
}

const interrupted = (stage = 'checks') =>
  stopped(
    'Interrupted. There is no result.',
    'INTERRUPTED',
    stage,
    'Run ringi sabotage again.',
  );

function assertRunning(runner) {
  if (runner.isCancelled()) throw interrupted('snapshot');
}

// Runs work(tempRoot) with a private temporary directory that is removed
// whatever happens. The first signal cancels the running process and the
// work; further ones change nothing, because the removal is already due.
async function withTemporaryDirectory({ runner, last, profile, directories }, work) {
  const parent = await realpath(tmpdir());
  if (directories.some((directory) => isInside(directory, parent)))
    throw stopped(
      `The system temporary directory (${parent}) is inside the repository; the copy must be outside it.`,
      'INVALID_CONFIGURATION',
      'preflight',
      'Set TMPDIR to a directory outside the repository, then run ringi sabotage again.',
    );
  const runId = internal.createRunId();
  let tempRoot;
  const onSignal = () => {
    if (runner.isCancelled()) return;
    note('interrupted; stopping the gate and removing the temporary copy');
    runner.cancel();
    // The runner kills the process group within 3 seconds. A process that
    // left the group could still hold the pipes open and block the end.
    setTimeout(() => {
      for (const stream of last.child?.stdio ?? []) stream?.destroy();
    }, 4_000).unref();
  };
  // The last resort: an error nothing caught ends the process.
  const onExit = () => {
    killGroup(last.child);
    if (tempRoot) rmSync(tempRoot, { recursive: true, force: true });
  };
  const ignore = () => {};
  for (const signal of SIGNALS) process.on(signal, onSignal);
  process.on('exit', onExit);
  // A closed terminal or pipe must not end the process before the removal.
  for (const stream of [process.stdout, process.stderr]) stream.on('error', ignore);
  try {
    let result;
    let failure;
    try {
      tempRoot = await mkdtemp(join(parent, `${profile.tempPrefix}${runId}-`));
      result = await work(tempRoot);
    } catch (error) {
      failure = error;
    }
    if (tempRoot) {
      try {
        await removeTemporaryDirectory({ tempRoot, runId, profile });
        tempRoot = undefined;
      } catch (error) {
        const message = `The temporary copy ${tempRoot} could not be removed (${error instanceof Error ? error.message : String(error)}). Remove it by hand.`;
        if (!failure) throw stopped(message, 'CLEANUP_FAILED', 'cleanup');
        note(printable(message));
      }
    }
    if (runner.isCancelled()) throw interrupted();
    if (failure) throw failure;
    return result;
  } finally {
    for (const signal of SIGNALS) process.off(signal, onSignal);
    process.off('exit', onExit);
  }
}

async function removeTemporaryDirectory({ tempRoot, runId, profile }) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      // cleanupOwnedTemp also removes read-only directories, more slowly.
      if (attempt === 1) await rm(tempRoot, { recursive: true, force: true });
      else await internal.cleanupOwnedTemp(tempRoot, runId, profile);
      return;
    } catch (error) {
      if (attempt === 5) throw error;
      await delay(200 * attempt);
    }
  }
}

function duration(ms) {
  if (ms < 60_000) return `${Math.max(1, Math.round(ms / 1_000))} s`;
  return `${Math.round(ms / 60_000)} min`;
}

async function measure({ runner, git, last, root, plan }) {
  const { profile, task, state: original, sources, bugs, report } = plan;
  const directories = await repositoryDirectories(git, root);
  const results = await withTemporaryDirectory(
    { runner, last, profile, directories },
    async (tempRoot) => {
      note('copying the repository');
      const copy = join(tempRoot, 'copy', basename(root));
      await copyRepository({ runner, git, root, copy, directories });
      const clean = await readState(git, copy, 'snapshot');
      // The copy may show more files as not ignored (ignore rules in the
      // original's Git configuration), never fewer or different ones.
      const copied = { ...clean, files: new Map(original.files) };
      for (const path of original.files.keys())
        copied.files.set(path, clean.files.get(path));
      const difference = stateDifference(original, copied);
      if (difference !== undefined)
        throw stopped(
          `The copy is not the same as the repository (${difference}); it may have changed while it was copied.`,
          'WORKING_TREE_CHANGED',
          'snapshot',
        );
      // Programs from the original's node_modules/.bin come from the copy.
      const path = (process.env.PATH ?? '')
        .split(delimiter)
        .map((directory) =>
          isAbsolute(directory) && isInside(root, directory)
            ? join(copy, relative(root, directory))
            : directory,
        )
        .join(delimiter);
      const { environment, dockerHost } = await internal.createCheckEnvironment({
        runner,
        repositoryRoot: copy,
        tempRoot,
        source: { ...process.env, PATH: path, TMPDIR: tempRoot },
        profile,
      });
      const outcome = await plantBugs({
        gate: createGate({ runner, git, last, copy, profile, environment, dockerHost }),
        checks: task.checks,
        limits: createLimits(profile),
        copy,
        clean,
        sources,
        bugs,
      });
      // The result is valid only for the repository that was measured.
      const changed = stateDifference(original, await readState(git, root, 'checks'));
      if (changed !== undefined)
        throw stopped(
          `The repository changed during the measurement (${changed}), so the result does not describe it.`,
          'WORKING_TREE_CHANGED',
          'checks',
          'Run ringi sabotage again and leave the repository unchanged meanwhile.',
        );
      return outcome;
    },
  );
  const caught = results.mutations.filter(({ result }) => result === 'caught');
  return {
    ...report,
    baseline: results.baseline,
    mutations: report.mutations.map((mutation, index) => ({
      ...mutation,
      ...results.mutations[index],
    })),
    summary: {
      ...report.summary,
      caught: caught.length,
      survived: bugs.length - caught.length,
      gates: task.checks.map((name) => {
        const own = caught.filter(({ gate }) => gate === name);
        return {
          name,
          caught: own.length,
          timeouts: own.filter(({ reason }) => reason === 'timeout').length,
        };
      }),
    },
  };
}

// Runs one gate in the copy: { result: 'passed' | 'failed' | 'timeout',
// durationMs, message }. Anything that is not a verdict of the gate throws.
function createGate({ runner, git, last, copy, profile, environment, dockerHost }) {
  // Nothing that a gate started in its group may live on: it could answer the
  // next gate with the code of this one.
  const run = async (program, args, options) => {
    last.child = undefined;
    const finished = runner.run(program, args, options);
    const { child } = last;
    const tails = [child?.stdout, child?.stderr].map((stream) => {
      const tail = { text: '' };
      stream?.on('data', (chunk) => {
        tail.text = (tail.text + chunk.toString('latin1')).slice(-TAIL_BYTES);
      });
      return tail;
    });
    // The gate ends with its exit, also when a process that left its group
    // still holds the output open.
    child?.once('exit', () =>
      setTimeout(() => {
        for (const stream of child.stdio) stream?.destroy();
      }, OUTPUT_GRACE_MS),
    );
    const result = await finished;
    const until = performance.now() + GROUP_END_MS;
    while (killGroup(child)) {
      if (performance.now() > until)
        throw stopped(
          `Processes of ${program} ${args.join(' ')} could not be stopped, so the next bug would not be measured alone.`,
          'PROCESS_FAILED',
          'checks',
        );
      await delay(20);
    }
    return { result, tails: tails.map(({ text }) => text) };
  };
  // One run of a gate; unclear tells why it gave no verdict, and result is
  // then what the same outcome in every run means.
  const once = async (name, limitMs, expected) => {
    let output = [];
    let paused = false;
    try {
      const [report] = await internal.runChecks({
        runner: {
          ...runner,
          async run(program, args, options) {
            const wasPaused = watchPauses();
            try {
              const { result, tails } = await run(program, args, {
                ...options,
                timeoutMs: limitMs,
              });
              output = [result.stdout, result.stderr, ...tails];
              return result;
            } finally {
              paused = wasPaused();
            }
          },
        },
        repositoryRoot: copy,
        checks: [name],
        profile,
        environment,
        dockerHost,
        async afterEach() {
          const difference = stateDifference(expected, await readState(git, copy, 'checks'));
          if (difference !== undefined)
            throw stopped(
              `Gate ${name} changed tracked or not ignored files (${difference}), so the next bug would not be measured alone.`,
              'WORKING_TREE_CHANGED',
              'checks',
              'Use gates that only check, or add what they write to .gitignore.',
            );
        },
      });
      return { result: 'passed', durationMs: report.durationMs };
    } catch (error) {
      if (runner.isCancelled()) throw interrupted();
      // A failed gate that also changed files is no verdict either.
      const [violation] = error.integrityViolations ?? [];
      if (violation) throw stopped(violation.error, violation.code, violation.stage);
      const { code, signal, durationMs } = error.report?.at?.(-1) ?? {};
      if (error.code === 'TIMEOUT') {
        if (paused) return { unclear: 'was paused' };
        const timeout = { result: 'timeout', durationMs, message: error.message };
        // It passed as the time ran out, or takes an interrupt for a success.
        return code === 0 && !signal
          ? { ...timeout, unclear: 'ran out of time with exit code 0' }
          : timeout;
      }
      if (error.code !== 'CHECK_FAILED') throw error;
      if (
        OUTSIDE_SIGNALS.has(signal) ||
        NO_VERDICT_CODES.has(code) ||
        output.some((text) => NOT_FOUND.test(text))
      )
        throw stopped(
          `Gate ${name} was stopped from outside or did not start (${signal ?? `exit code ${code}`}); this is not a verdict. ${error.message}`,
          'PROCESS_FAILED',
          'checks',
        );
      if (paused) return { unclear: 'was paused' };
      return { result: 'failed', durationMs, message: error.message };
    }
  };
  return async (name, limitMs, expected) => {
    // Whether every run so far ran out of time, none of them paused.
    let hangs = true;
    for (let attempt = 1; ; attempt += 1) {
      const outcome = await once(name, limitMs, expected);
      if (outcome.unclear === undefined) return outcome;
      hangs &&= outcome.result === 'timeout';
      if (attempt === MAX_ATTEMPTS && hangs) return outcome;
      if (attempt === MAX_ATTEMPTS)
        throw stopped(
          `Gate ${name} gave no verdict in ${MAX_ATTEMPTS} runs; the last one ${outcome.unclear}.`,
          'PROCESS_FAILED',
          'checks',
        );
      note(`${printable(name)} ${outcome.unclear}; running it again`);
    }
  };
}

// The time limits of the gates. A clean run can be answered from a cache
// that a bug invalidates, so a gate that ran out of a shorter limit before
// it was ever green with a bug in place is run again with the profile's.
function createLimits(profile) {
  const slowest = new Map();
  const green = new Set();
  const full = (name) => profile.checks[name].timeoutMs;
  return {
    full,
    of: (name) =>
      Math.min(full(name), Math.max(MIN_LIMIT_MS, LIMIT_FACTOR * slowest.get(name))),
    isCertain: (name, limitMs) => green.has(name) || limitMs >= full(name),
    passed(name, durationMs, withBug) {
      slowest.set(name, Math.max(slowest.get(name) ?? 0, durationMs));
      if (withBug) green.add(name);
    },
  };
}

async function plantBugs({ gate, checks, limits, copy, clean, sources, bugs }) {
  // Every gate on the copy without a bug: all of them must pass.
  const cleanRun = async (limitOf, failure) => {
    let total = 0;
    for (const name of checks) {
      const { result, durationMs, message } = await gate(name, limitOf(name), clean);
      if (result !== 'passed')
        throw stopped(
          `${failure} ${message}`,
          result === 'timeout' ? 'TIMEOUT' : 'CHECK_FAILED',
          'checks',
          'Make the gates pass without a planted bug, then run ringi sabotage again.',
        );
      limits.passed(name, durationMs, false);
      total += durationMs;
    }
    return total;
  };
  note('running the gates without a bug');
  const beforeMs = await cleanRun(
    limits.full,
    'The gates do not pass on a clean copy, so nothing was measured.',
  );
  note(
    `the gates pass in ${duration(beforeMs)}; ${bugs.length} bug${bugs.length === 1 ? '' : 's'} and a last clean run take about ${duration(beforeMs * (bugs.length + 1))}`,
  );

  const firstRed = async (expected) => {
    for (const name of checks) {
      let limitMs = limits.of(name);
      let run = await gate(name, limitMs, expected);
      if (run.result === 'timeout' && !limits.isCertain(name, limitMs)) {
        limitMs = limits.full(name);
        run = await gate(name, limitMs, expected);
      }
      if (run.result !== 'passed')
        return { result: 'caught', gate: name, reason: run.result };
      limits.passed(name, run.durationMs, true);
    }
    return { result: 'survived' };
  };
  const mutations = [];
  for (const [index, bug] of bugs.entries()) {
    const { content, source, executable } = sources.get(bug.path);
    const file = join(copy, bug.path);
    const planted = Buffer.from(applyMutation(source, bug), 'utf8');
    await writeFile(file, planted);
    const outcome = await firstRed({
      ...clean,
      files: new Map(clean.files).set(bug.path, fileState(planted, executable)),
    });
    // The next state check compares this file with the original again.
    await writeFile(file, content);
    mutations.push(outcome);
    note(
      `${index + 1}/${bugs.length} ${outcome.result}${outcome.gate ? ` by ${printable(outcome.gate)}` : ''}`,
    );
  }
  note('running the gates without a bug again');
  const afterMs = await cleanRun(
    limits.of,
    'The gates pass no longer after the last bug was taken out, so they are not stable and the result was discarded.',
  );
  return { baseline: { beforeMs, afterMs }, mutations };
}

function formatReport({ status, mutations, summary }) {
  const count = (number, noun) => `${number} ${noun}${number === 1 ? '' : 's'}`;
  const list = (entries) =>
    entries.flatMap(({ file, line, kind, before, after }) => [
      `  ${file}:${line}  ${kind}`,
      `    - ${shortened(before)}`,
      `    + ${shortened(after)}`,
    ]);
  const places = [
    `${count(summary.places, 'place')} for a bug in the changed lines of ${count(summary.files, 'file')}.`,
    ...(summary.unreadable.length > 0
      ? [`Left out, not read with certainty: ${summary.unreadable.join(', ')}.`]
      : []),
  ];
  if (status === 'DRY_RUN_OK')
    return [
      `ringi sabotage --dry-run: ${count(mutations.length, 'bug')} chosen, nothing planted and no gate run`,
      '',
      ...list(mutations),
      '',
      ...places,
    ].join('\n');
  const survived = mutations.filter(({ result }) => result === 'survived');
  const width = String(summary.planted).length;
  const row = (number, text) => `  ${String(number).padStart(width)} ${text}`;
  return [
    `ringi sabotage: ${count(summary.planted, 'bug')} planted, one at a time, in a copy of the repository`,
    '',
    row(summary.caught, 'caught'),
    ...summary.gates.map(
      ({ name, caught, timeouts }) =>
        `  ${row(caught, ` ${printable(name)}${timeouts > 0 ? ` (${timeouts} by timeout)` : ''}`)}`,
    ),
    row(summary.survived, 'survived every gate'),
    '',
    ...(survived.length > 0
      ? ['Survived:', ...list(survived), '', 'A survivor is a missing test or a change that makes no difference.']
      : ['No planted bug survived. Other bugs are possible.']),
    ...places,
  ].join('\n');
}
