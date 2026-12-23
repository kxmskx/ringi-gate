// The temporary copy of a repository and the gate runs in it. Used by
// ringi sabotage (scripts/ringi-sabotage.mjs) and the regression proof
// (scripts/ringi-proof.mjs). Two rules of the first apply here too: the
// repository is only read, and nothing but a verdict of a gate counts.
//
// The core imports this file and this file imports the core. That works only
// as long as nothing here uses an import of the core at the top level.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants as fsConstants, rmSync } from 'node:fs';
import {
  chmod,
  copyFile,
  cp,
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  realpath,
  writeFile,
} from 'node:fs/promises';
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
import {
  AgentWorkflowError,
  createProcessRunner,
  internal,
} from './agent-review-loop-lib.mjs';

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
export const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGQUIT'];
// A gate that ended this way was stopped from outside or did not start (126
// and 127 of a shell, 128 plus the signal): no verdict.
const OUTSIDE_SIGNALS = new Set([...SIGNALS, 'SIGKILL']);
const NO_VERDICT_CODES = new Set([126, 127, 129, 130, 131, 137, 143]);
// pnpm turns the exit code 127 of a script (program not found) into 1; only
// these lines of pnpm and of the shell tell it from a failure. npm keeps it.
const NOT_FOUND =
  /^(?:\s*\[?ELIFECYCLE\]?\s+Command failed\.|spawn ENOENT|(?:.*\s)?sh: (?:(?:line )?\d+: )?.*: (?:command )?not found)\s*$/m;
export const stopped = (message, code, stage, resume) =>
  new AgentWorkflowError(message, { code, stage, resume });

// The runner of a copy, its Git and the process started last (last.child).
// When that process exits, the rest of its group is killed.
export function createCopyRunner() {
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
  return { runner, git: repositoryRunner(runner), last };
}

// Kills the process group of a process started here (the runner gives each
// one a group of its own) and tells whether something of it was still there.
// The system does not give the number of a group to a new process while the
// group exists. So the number is ours as long as the process has not been
// reaped, and after that unless a process with that number exists again.
export function killGroup(child) {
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

// Until the returned function is called, a signal ends the work in the copy
// but not this process: the first one calls onInterrupt and cancels the
// running process, further ones change nothing, because the removal of the
// copy is already due. directory(): what to remove when the process ends all
// the same. stop: the same as a signal, for an interrupt from elsewhere.
export function guardCopy({ runner, last, directory, onInterrupt }) {
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    onInterrupt();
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
    const path = directory();
    if (path) rmSync(path, { recursive: true, force: true });
  };
  const ignore = () => {};
  const outputs = [process.stdout, process.stderr];
  for (const signal of SIGNALS) process.on(signal, stop);
  process.on('exit', onExit);
  // A closed terminal or pipe must not end the process before the removal.
  for (const stream of outputs) stream.on('error', ignore);
  return {
    stop,
    release() {
      for (const signal of SIGNALS) process.off(signal, stop);
      process.off('exit', onExit);
      // After an interrupt the output may be closed for good.
      if (!stopping) for (const stream of outputs) stream.off('error', ignore);
    },
  };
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

export async function gitOutput(git, cwd, args, stage) {
  const result = await internal.requiredRun(
    git,
    'git',
    args,
    { cwd, stage, exactStdoutLimitBytes: internal.MAX_DIFF_BYTES },
    `git ${args.find((argument) => !argument.startsWith('-'))}`,
  );
  return result.stdout;
}

export const nullSeparated = (text) => text.split('\0').filter(Boolean);
export const isInside = (directory, path) => {
  const rest = relative(directory, path);
  return rest !== '..' && !rest.startsWith(`..${sep}`) && !isAbsolute(rest);
};
export const fileState = (content, executable) =>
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
export function stateDifference(expected, actual) {
  if (expected.head !== actual.head) return 'HEAD';
  if (expected.branch !== actual.branch) return 'the branch';
  if (expected.staged !== actual.staged) return 'the Git index';
  for (const path of new Set([...expected.files.keys(), ...actual.files.keys()]))
    if (expected.files.get(path) !== actual.files.get(path)) return JSON.stringify(path);
  return undefined;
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
export async function repositoryDirectories(git, root) {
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
export async function copyRepository({
  runner,
  git,
  root,
  copy,
  directories,
  note = () => {},
}) {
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
      'Every file of the repository must be readable, also the ignored ones. Change the permissions or move the file out of the repository, then start again.',
    );
  });
  await run(copy, 'reset', '--quiet');
  const outside = new Set();
  await detachCopy({ runner, root, copy, directories, outside, directory: copy });
  await assertOutsideDetached({ runner, directories, outside, note });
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
          'Replace the link by a relative link inside the repository, then start again.',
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
async function assertOutsideDetached({ runner, directories, outside, note }) {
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
            'Remove one of the two links, then start again.',
          );
        outside.add(target);
      }
    } while (directory !== parent);
  }
}

export const interrupted = (stage = 'checks') =>
  stopped(
    'Interrupted. There is no result.',
    'INTERRUPTED',
    stage,
    'Start again.',
  );

function assertRunning(runner) {
  if (runner.isCancelled()) throw interrupted('snapshot');
}

// PATH for the gates in the copy: programs from the original's
// node_modules/.bin come from the copy.
export const copyPath = (path, root, copy) =>
  (path ?? '')
    .split(delimiter)
    .map((directory) =>
      isAbsolute(directory) && isInside(root, directory)
        ? join(copy, relative(root, directory))
        : directory,
    )
    .join(delimiter);

// Runs one gate in the copy: { result: 'passed' | 'failed' | 'timeout',
// durationMs, message }. Anything that is not a verdict of the gate throws.
// compare(expected) tells what the gate changed in the copy, or undefined.
export function createGate({
  runner,
  git,
  last,
  copy,
  profile,
  environment,
  dockerHost,
  note = () => {},
  compare = async (expected) =>
    stateDifference(expected, await readState(git, copy, 'checks')),
}) {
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
          `Processes of ${program} ${args.join(' ')} could not be stopped, so they could falsify the next run of a gate.`,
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
          const difference = await compare(expected);
          if (difference !== undefined)
            throw stopped(
              `Gate ${name} changed tracked or not ignored files (${difference}), so the next run of a gate would not test the same files.`,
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
      note(`${name} ${outcome.unclear}; running it again`);
    }
  };
}
