#!/usr/bin/env node
// npm test: runs the test files of scripts/ with node --test, each in its own
// process and several at a time (as many as node --test chooses for the
// machine).
//
//   npm test
//   npm test -- --test-name-pattern="resume"
//
// Arguments go to node --test. One file alone needs no script:
//
//   node --test --test-name-pattern="resume" scripts/agent-review-loop.test.mjs
import { spawn } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Every test file with the number of processes that share its tests. The time
// of npm test is about that of the slowest process; a file of several minutes
// gets more of them.
const TEST_FILES = {
  'agent-review-loop.test.mjs': 6,
  'ringi-ci-review.test.mjs': 1,
  'ringi-ci.test.mjs': 1,
  'ringi-cli.test.mjs': 1,
  'ringi-hook.test.mjs': 1,
  'ringi-npm.test.mjs': 1,
  'ringi-package.test.mjs': 1,
  'ringi-sabotage.test.mjs': 4,
};

const fixtures = dirname(fileURLToPath(import.meta.url));
const scripts = dirname(fixtures);
const setup = join(fixtures, 'test-setup.mjs');

// node --test ignores a file that does not exist when another one does, and
// a file missing from the list would never run. Both stop here.
const listed = Object.keys(TEST_FILES).sort();
const present = (await readdir(scripts)).filter((name) => name.endsWith('.test.mjs')).sort();
const problems = [
  ...listed.filter((name) => !present.includes(name)).map((name) => `${name} does not exist`),
  ...present
    .filter((name) => !listed.includes(name))
    .map((name) => `${name} is not in TEST_FILES of scripts/fixtures/run-tests.mjs`),
];
for (const name of present) {
  const source = await readFile(join(scripts, name), 'utf8');
  if (!source.includes("'./fixtures/test-setup.mjs';"))
    problems.push(`${name} does not import ./fixtures/test-setup.mjs`);
  if (TEST_FILES[name] > 1 && !source.includes('inParts('))
    problems.push(`${name} runs in parts but does not use inParts()`);
}
// node --test reads its arguments as glob patterns. The test files are given
// relative to the repository, the parts with the path of the temporary directory.
if (/[*?[\]{}]|[!+@]\(/.test(tmpdir()))
  problems.push(`the temporary directory has characters of a glob pattern: ${tmpdir()}`);
if (problems.length > 0) {
  process.stderr.write(`npm test: ${problems.join('\nnpm test: ')}\n`);
  process.exit(1);
}

// A part is a small temporary file that selects its tests and imports the
// test file.
const directory = await mkdtemp(join(tmpdir(), 'ringi-test-parts-'));
try {
  const files = [];
  for (const [name, count] of Object.entries(TEST_FILES)) {
    if (count === 1) {
      files.push(`scripts/${name}`);
      continue;
    }
    for (let index = 0; index < count; index += 1) {
      const file = join(
        directory,
        name.replace('.test.mjs', `.part-${index + 1}-of-${count}.test.mjs`),
      );
      await writeFile(
        file,
        [
          `import { selectPart } from ${JSON.stringify(pathToFileURL(setup).href)};`,
          `selectPart(${index}, ${count});`,
          `await import(${JSON.stringify(pathToFileURL(join(scripts, name)).href)});`,
          '',
        ].join('\n'),
      );
      files.push(file);
    }
  }
  const child = spawn(
    process.execPath,
    ['--test', ...process.argv.slice(2), ...files],
    { cwd: dirname(scripts), stdio: 'inherit' },
  );
  // Stopping npm test stops the tests, too; node --test leaves its test
  // processes behind after SIGHUP.
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'])
    process.on(signal, () => child.kill(signal === 'SIGHUP' ? 'SIGTERM' : signal));
  process.exitCode = await new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code) => resolve(code ?? 1));
  });
} finally {
  await rm(directory, { recursive: true, force: true });
}
