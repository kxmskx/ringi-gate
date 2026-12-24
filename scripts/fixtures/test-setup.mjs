// Setup of every test file in scripts/, imported before anything else.
//
// npm test runs the test files in separate processes, and a test file can
// also be run alone. No test writes in the user's state directory: this
// module points XDG_STATE_HOME of the process to a temporary directory before
// any test starts, and compares the user's directories after the last one. A
// difference fails the file.
import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after } from 'node:test';
import { resolveCheckpointStateDirectory } from '../agent-review-loop-lib.mjs';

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
const USER_STATE_DIRECTORIES_LISTING = USER_STATE_DIRECTORIES.map(
  stateDirectoryListing,
);

export const TEST_STATE_HOME = mkdtempSync(join(tmpdir(), 'ringi-test-state-'));
process.env.XDG_STATE_HOME = TEST_STATE_HOME;

export function assertUserStateUnchanged() {
  assert.equal(process.env.XDG_STATE_HOME, TEST_STATE_HOME);
  assert.deepEqual(
    USER_STATE_DIRECTORIES.map(stateDirectoryListing),
    USER_STATE_DIRECTORIES_LISTING,
  );
}

after(() => {
  // The temporary directory is never a user directory.
  rmSync(TEST_STATE_HOME, { recursive: true, force: true });
  assertUserStateUnchanged();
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
