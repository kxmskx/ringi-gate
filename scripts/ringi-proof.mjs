// The regression proof of ringi run (profile key regressionProof): do the
// tests of a correction fail on the code as it was reviewed? The gates run in
// a temporary copy of the repository (scripts/ringi-copy.mjs) with the
// reviewed code and the corrected tests. The repository is only read.
//
// The core imports this file and this file imports the core. That works only
// as long as nothing here uses an import of the core at the top level.
import { lstat, mkdir, realpath, rm, rmdir, symlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { AgentWorkflowError, internal } from './agent-review-loop-lib.mjs';
import { msg } from './messages/index.mjs';
import {
  copyPath,
  copyRepository,
  createCopyRunner,
  createGate,
  guardCopy,
  isInside,
  repositoryDirectories,
} from './ringi-copy.mjs';
import { isTestFile } from './ringi-sabotage-mutations.mjs';

const REASONS = {
  'no-test-change': 'proof.noTestChange',
  green: 'proof.green',
  timeout: 'proof.timeout',
  unstable: 'proof.unstable',
};
export const proofReason = (reason) => msg(REASONS[reason]);

// A finding on a test or on a text file has no code to prove.
export const needsProof = (path) => !isTestFile(path) && !/\.mdx?$/i.test(path);

const present = (entry) => entry !== undefined && entry.type !== 'missing';
const same = (one, other) =>
  present(one) || present(other)
    ? one?.type === other?.type &&
      one.hash === other.hash &&
      Boolean(one.executable) === Boolean(other.executable)
    : true;

// The paths that Git ignores in a working tree; a path need not exist.
async function ignoredPaths(runner, cwd, paths) {
  if (paths.length === 0) return new Set();
  const { code, stdout } = await runner.run('git', ['check-ignore', '-z', '--stdin'], {
    cwd,
    stage: 'post-implementer',
    input: paths.map((path) => `${path}\0`).join(''),
    exactStdoutLimitBytes: internal.MAX_DIFF_BYTES,
  });
  // 1: none of them.
  if (![0, 1].includes(code))
    throw new AgentWorkflowError(msg('repo.filesUnreadable'), {
      code: runner.isCancelled?.() ? 'INTERRUPTED' : 'PROCESS_FAILED',
      stage: 'post-implementer',
    });
  return new Set(stdout.split('\0').filter(Boolean));
}

const isFileOrLink = (metadata) => metadata?.isFile() || metadata?.isSymbolicLink();
const metadataOf = (cwd, path) => lstat(join(cwd, path)).catch(() => undefined);

// The entries of those paths that are there but that Git ignores.
async function ignoredEntries(runner, cwd, paths) {
  const entries = new Map();
  for (const path of await ignoredPaths(runner, cwd, paths))
    if (isFileOrLink(await metadataOf(cwd, path)))
      entries.set(path, await internal.inspectRepositoryPath(cwd, path));
  return entries;
}

// How much older than the start of the writer a file must be to count as
// untouched: the clock of a file system can lag behind.
const CLOCK_MARGIN_MS = 1_000;

// What a correction changed, from two manifests (readRepositoryManifest).
// reviewed: the entry before the correction of every changed file that is no
// test, of type 'missing' for one that the manifest did not have; tests: the
// paths of the tests added or changed. startedAt: before the writer started.
//
// A manifest has no ignored files, so a changed .gitignore alone adds and
// removes paths. A file that is ignored now but has the same content did not
// change. One that was not in the manifest before and is older than the writer
// (untouched) can have been ignored; the copy tells (proveRegression).
export async function correctionDelta({ runner, cwd, before, after, startedAt }) {
  const old = new Map(before.entries.map((entry) => [entry.path, entry]));
  const current = new Map(after.entries.map((entry) => [entry.path, entry]));
  const gone = [...old.keys()].filter(
    (path) => present(old.get(path)) && !present(current.get(path)),
  );
  const ignored = await ignoredEntries(runner, cwd, gone);
  const reviewed = [];
  const tests = [];
  for (const path of [...new Set([...old.keys(), ...current.keys()])].sort()) {
    if (same(old.get(path), current.get(path) ?? ignored.get(path))) continue;
    const untouched =
      !old.has(path) &&
      (await metadataOf(cwd, path))?.ctimeMs < startedAt - CLOCK_MARGIN_MS;
    if (!isTestFile(path))
      reviewed.push(
        old.get(path) ?? { path, type: 'missing', ...(untouched ? { untouched } : {}) },
      );
    else if (present(current.get(path)) && !untouched) tests.push(path);
  }
  return { reviewed, tests };
}

const undecided = (path) =>
  new AgentWorkflowError(msg('proof.ignored', { path: JSON.stringify(path) }), {
    code: 'REGRESSION_NOT_PROVEN',
    stage: 'post-checks',
  });

async function replaceFiles(copy, before, after) {
  for (const { path } of before.filter(present).reverse()) {
    await rm(join(copy, path)).catch((error) => {
      throw error?.code === 'ENOENT' ? undecided(path) : error;
    });
    // A directory of one version can be a file of the other.
    for (let directory = dirname(path); directory !== '.'; directory = dirname(directory))
      if (!(await rmdir(join(copy, directory)).then(() => true, () => false))) break;
  }
  for (const entry of after.filter(present)) {
    const target = join(copy, entry.path);
    await mkdir(dirname(target), { recursive: true });
    // Only a file that Git ignores in the other version can be in the way.
    await (entry.type === 'symlink'
      ? symlink(entry.target, target)
      : writeFile(target, entry.content, {
          flag: 'wx',
          mode: entry.executable ? 0o755 : 0o644,
        })
    ).catch((error) => {
      throw error?.code === 'EEXIST' ? undecided(entry.path) : error;
    });
  }
}

// The reviewed and the corrected version of the changed files in the copy,
// which holds the corrected one. Files that only Git's ignore rules hide in
// the reviewed version are in neither: they stay as they are.
async function changedVersions({ git, copy, copied, reviewed }) {
  const there = await ignoredEntries(
    git,
    copy,
    reviewed.map(({ path }) => path).filter((path) => !present(copied.get(path))),
  );
  const versionsOf = (entries) => ({
    reviewed: entries,
    corrected: entries.map(
      ({ path }) => copied.get(path) ?? there.get(path) ?? { path, type: 'missing' },
    ),
  });
  const rules = versionsOf(reviewed.filter(({ path }) => basename(path) === '.gitignore'));
  if (rules.reviewed.length === 0) return versionsOf(reviewed);
  // Would the reviewed version ignore the files that it does not have?
  await replaceFiles(copy, rules.corrected, rules.reviewed);
  const hidden = await ignoredPaths(
    git,
    copy,
    reviewed.filter((entry) => !present(entry)).map(({ path }) => path),
  );
  await replaceFiles(copy, rules.reviewed, rules.corrected);
  // Written by the correction: was there another version before?
  const unknown = reviewed.find(({ path, untouched }) => hidden.has(path) && !untouched);
  if (unknown) throw undecided(unknown.path);
  return versionsOf(reviewed.filter(({ path }) => !hidden.has(path)));
}

// { result: 'proven', gate, detail }, { result: 'not-proven', reason } or
// { result: 'no-code-change' }. corrected: the manifest of the repository.
// directory: created here and removed at the end. Everything that is no
// verdict of a gate throws.
export async function proveRegression({
  parent,
  root,
  directory,
  checks,
  profile,
  environment,
  dockerHost,
  corrected,
  delta,
}) {
  if (delta.reviewed.length === 0) return { result: 'no-code-change' };
  if (delta.tests.length === 0) return { result: 'not-proven', reason: 'no-test-change' };
  const stop = (key, code) =>
    new AgentWorkflowError(msg(key), { code, stage: 'post-checks' });
  const { runner, git, last } = createCopyRunner();
  // An interrupt of the run ends the gate in the copy too, and a signal here
  // the run.
  const guard = guardCopy({
    runner,
    last,
    directory: () => directory,
    onInterrupt: () => parent.cancel?.(),
  });
  parent.signal?.addEventListener('abort', guard.stop, { once: true });
  if (parent.isCancelled?.()) guard.stop();
  try {
    const target = join(await realpath(dirname(directory)), basename(directory));
    const directories = await repositoryDirectories(git, root);
    if (directories.some((path) => isInside(path, target)))
      throw stop('proof.temporaryDirectory', 'INVALID_CONFIGURATION');
    const copy = join(target, basename(root));
    await copyRepository({ runner, git, root, copy, directories });
    const manifest = () =>
      internal.readRepositoryManifest({ runner: git, cwd: copy, stage: 'post-checks' });
    // The copy may show more files as not ignored, never fewer or others.
    const copied = new Map((await manifest()).entries.map((entry) => [entry.path, entry]));
    if (corrected.entries.some((entry) => !same(entry, copied.get(entry.path))))
      throw stop('proof.copyDiffers', 'WORKING_TREE_CHANGED');
    const gate = createGate({
      runner,
      git,
      last,
      copy,
      profile,
      environment: { ...environment, PATH: copyPath(environment.PATH, root, copy) },
      dockerHost,
      compare: async (expected) =>
        (await manifest()).hash === expected ? undefined : 'the working tree',
    });
    const versions = await changedVersions({ git, copy, copied, reviewed: delta.reviewed });
    let written = 'corrected';
    // Every gate up to the first that does not pass, or up to the one named
    // last: a gate can use what an earlier one built.
    const names = checks.filter((name) => profile.checks[name].program !== 'git');
    const run = async (version, until = names.at(-1)) => {
      if (version !== written)
        await replaceFiles(copy, versions[written], versions[version]);
      written = version;
      const expected = (await manifest()).hash;
      for (const name of names.slice(0, names.indexOf(until) + 1)) {
        const outcome = await gate(name, profile.checks[name].timeoutMs, expected);
        if (outcome.result !== 'passed') return { name, ...outcome };
      }
      return { result: 'passed' };
    };
    const red = await run('reviewed');
    if (red.result !== 'failed')
      return { result: 'not-proven', reason: red.result === 'timeout' ? 'timeout' : 'green' };
    // A gate can also be red because of the copy or by chance: it must be
    // green with the corrected code and red again without it.
    const green = await run('corrected', red.name);
    const again = green.result === 'passed' ? await run('reviewed', red.name) : undefined;
    return again?.result === 'failed' && again.name === red.name
      ? { result: 'proven', gate: red.name, detail: red.message }
      : { result: 'not-proven', reason: 'unstable' };
  } finally {
    parent.signal?.removeEventListener('abort', guard.stop);
    // The run removes its whole temporary directory at the end as well.
    await rm(directory, { recursive: true, force: true }).catch(() => {});
    guard.release();
  }
}
