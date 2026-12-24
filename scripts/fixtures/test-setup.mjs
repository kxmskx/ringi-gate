// Setup of every test file in scripts/, imported before anything else.
//
// npm test runs the test files in separate processes, and a test file can
// also be run alone. No test writes in the user's state directory: this
// module gives the process an empty temporary HOME and XDG_STATE_HOME before
// any test starts. After the last one, a state directory in that HOME, or a
// change in the user's own directories, fails the file.
import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { after } from 'node:test';
import { internal, resolveCheckpointStateDirectory } from '../agent-review-loop-lib.mjs';

const USER_STATE_DIRECTORIES = [
  resolveCheckpointStateDirectory(process.env),
  ...(process.env.HOME
    ? [join(process.env.HOME, '.local', 'state', 'ringi')]
    : []),
].filter((path) => path !== undefined);
// Each entry under a directory with its kind, size and mtime; null when the
// directory does not exist.
export function stateDirectoryListing(path) {
  if (!existsSync(path)) return null;
  return readdirSync(path, { recursive: true })
    .map(String)
    .sort()
    .map((entry) => {
      const metadata = lstatSync(join(path, entry));
      return [entry, metadata.mode, metadata.size, metadata.mtimeMs];
    });
}
// Without hosts/: the hooks of the user's own sessions write there at any
// time, also while they run these tests. A test that writes there is caught
// in TEST_HOME.
const userStateListing = (path) =>
  (stateDirectoryListing(path) ?? []).filter(([entry]) => !/^hosts(\/|$)/.test(entry));
const USER_STATE_DIRECTORIES_LISTING = USER_STATE_DIRECTORIES.map(userStateListing);

// Some tests run the pnpm of the local Corepack cache, which they only read.
// A gate of Ringi has an empty HOME and cache directory; the cache is then the
// one in the home directory of the account.
const hasPnpm = (path) => existsSync(join(path, 'v1', 'pnpm'));
let corepackHome = internal.resolveCorepackHome(process.env);
if (!hasPnpm(corepackHome)) {
  try {
    const path = internal.resolveCorepackHome({ HOME: userInfo().homedir });
    if (hasPnpm(path)) corepackHome = path;
  } catch {
    // An account without an entry in the user database has no second place.
  }
}
// Without pnpm in it the tests that need it fail and name this directory.
process.env.COREPACK_HOME = corepackHome;

export const TEST_STATE_HOME = mkdtempSync(join(tmpdir(), 'ringi-test-state-'));
const TEST_HOME = mkdtempSync(join(tmpdir(), 'ringi-test-home-'));
process.env.XDG_STATE_HOME = TEST_STATE_HOME;
process.env.HOME = TEST_HOME;

export function assertUserStateUnchanged() {
  assert.equal(process.env.XDG_STATE_HOME, TEST_STATE_HOME);
  assert.equal(process.env.HOME, TEST_HOME);
  assert.equal(
    stateDirectoryListing(join(TEST_HOME, '.local', 'state', 'ringi')),
    null,
    'a test wrote in ~/.local/state/ringi',
  );
  assert.deepEqual(
    USER_STATE_DIRECTORIES.map(userStateListing),
    USER_STATE_DIRECTORIES_LISTING,
  );
}

after(() => {
  try {
    assertUserStateUnchanged();
  } finally {
    // The temporary directories are never a user directory.
    for (const path of [TEST_STATE_HOME, TEST_HOME])
      rmSync(path, { recursive: true, force: true });
  }
});

// A slow test file runs as several processes, each with a part of its tests
// (scripts/fixtures/run-tests.mjs). Without selectPart the file runs whole.
let part = { index: 0, count: 1 };

export function selectPart(index, count) {
  assert.ok(Number.isInteger(index) && index >= 0 && index < count);
  // With --test-isolation=none all parts share one process, and the test file
  // would be loaded for the first one only.
  assert.equal(part.count, 1, 'each part of a test file needs its own process');
  part = { index, count };
}

// Wraps test() of node:test: the tests of a file are dealt to its parts in
// turn, so each one runs in exactly one part.
export function inParts(test) {
  let position = 0;
  return (...args) => {
    const selected = position % part.count === part.index;
    position += 1;
    return selected ? test(...args) : undefined;
  };
}
