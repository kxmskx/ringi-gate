// The regression proof of ringi run (profile key regressionProof): do the
// tests of a correction fail on the code as it was reviewed? The gates run in
// a temporary copy of the repository (scripts/ringi-copy.mjs) with the
// reviewed code and the corrected tests. The repository is only read.
//
// The core imports this file and this file imports the core. That works only
// as long as nothing here uses an import of the core at the top level.
import { mkdir, realpath, rm, rmdir, symlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { AgentWorkflowError, internal } from './agent-review-loop-lib.mjs';
import { msg } from './messages/index.mjs';
import {
  copyPath,
  copyRepository,
  createCopyRunner,
  createGate,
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

// What a correction changed, from two manifests (readRepositoryManifest).
// reviewed: the entry before the correction of every changed file that is no
// test, of type 'missing' for a new file; tests: the paths of the tests added
// or changed.
export function correctionDelta(before, after) {
  const old = new Map(before.entries.map((entry) => [entry.path, entry]));
  const current = new Map(after.entries.map((entry) => [entry.path, entry]));
  const reviewed = [];
  const tests = [];
  for (const path of [...new Set([...old.keys(), ...current.keys()])].sort()) {
    if (same(old.get(path), current.get(path))) continue;
    if (!isTestFile(path)) reviewed.push(old.get(path) ?? { path, type: 'missing' });
    else if (present(current.get(path))) tests.push(path);
  }
  return { reviewed, tests };
}

async function replaceFiles(copy, before, after) {
  for (const { path } of before.filter(present).reverse()) {
    await rm(join(copy, path));
    // A directory of one version can be a file of the other.
    for (let directory = dirname(path); directory !== '.'; directory = dirname(directory))
      if (!(await rmdir(join(copy, directory)).then(() => true, () => false))) break;
  }
  for (const entry of after.filter(present)) {
    const target = join(copy, entry.path);
    await mkdir(dirname(target), { recursive: true });
    if (entry.type === 'symlink') await symlink(entry.target, target);
    else
      await writeFile(target, entry.content, {
        flag: 'wx',
        mode: entry.executable ? 0o755 : 0o644,
      });
  }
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
  // An interrupt of the run ends the gate in the copy too.
  const cancel = () => runner.cancel();
  parent.signal?.addEventListener('abort', cancel, { once: true });
  if (parent.isCancelled?.()) cancel();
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
    const versions = {
      reviewed: delta.reviewed,
      corrected: delta.reviewed.map(({ path }) => copied.get(path) ?? { path, type: 'missing' }),
    };
    let written = 'corrected';
    const run = async (version, name) => {
      if (version !== written)
        await replaceFiles(copy, versions[written], versions[version]);
      written = version;
      return gate(name, profile.checks[name].timeoutMs, (await manifest()).hash);
    };
    let reason = 'green';
    for (const name of checks) {
      if (profile.checks[name].program === 'git') continue;
      const old = await run('reviewed', name);
      if (old.result === 'timeout') reason = 'timeout';
      if (old.result !== 'failed') continue;
      // A gate can also be red because of the copy: with the corrected code
      // it must be green there.
      if ((await run('corrected', name)).result === 'passed')
        return { result: 'proven', gate: name, detail: old.message };
      reason = 'unstable';
    }
    return { result: 'not-proven', reason };
  } finally {
    parent.signal?.removeEventListener('abort', cancel);
    // The run removes its whole temporary directory at the end as well.
    await rm(directory, { recursive: true, force: true }).catch(() => {});
  }
}
