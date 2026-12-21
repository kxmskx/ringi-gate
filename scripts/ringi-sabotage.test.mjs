// Tests of ringi sabotage: the scanner and the choice of the planted bugs
// (scripts/ringi-sabotage-mutations.mjs), and the command on a synthetic
// pnpm workspace with the real pnpm, offline from the local Corepack cache.
// Imported by agent-review-loop.test.mjs.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  realpath,
  rm,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { internal } from './agent-review-loop-lib.mjs';
import {
  applyMutation,
  findMutations,
  MUTATION_KINDS,
  selectMutations,
} from './ringi-sabotage-mutations.mjs';

const ringiBin = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'ringi.mjs');
const PNPM_VERSION = '11.20.0';

const planted = (source, path) =>
  findMutations(source, path).map((site) => [site.kind, applyMutation(source, site)]);

test('sabotage bugs: every kind once, nothing in comments, strings, templates, regular expressions, types and JSX, the same choice every time', () => {
  for (const [kind, before, after] of [
    ['boundary', 'x = a < b;', 'x = a <= b;'],
    ['equality', 'x = a === b;', 'x = a !== b;'],
    ['logic', 'x = a && b;', 'x = a || b;'],
    ['boolean', 'x = { on: true };', 'x = { on: false };'],
    ['await', 'x = await load();', 'x = load();'],
    ['guard', 'if (!ready(a)) { return; }', 'if (false) { return; }'],
  ])
    assert.deepEqual(planted(before, 'a.mjs'), [[kind, after]]);

  const text = 'a < b && c === true';
  assert.deepEqual(
    planted(
      [
        `// ${text}`,
        `/* ${text} */`,
        `x = '${text}' + "${text}";`,
        `x = \`${text} \${${text}}\`;`,
        `x = /[/"'] < b && c === true/.test(y) / 2;`,
        'const m: Map<string, true> = new Map<string, true>();',
        'type T<A> = A extends string ? true : { on: true };',
        'interface I { on: true }',
        'x = { f(): true { g(); }, async await(y) {} };',
        'let y: [true, { on: true }] = z as [true];',
        'function f<T = true, U = 1>() { g(new Map<string, true, 1>()); }',
        'let a: Array < string > = z;',
        'class C { await(y) { g(); } }',
      ].join('\n'),
      'a.ts',
    ),
    [],
  );
  assert.deepEqual(
    planted(`x = <A b="${text}" c='${text}'>Don't ${text.replace('<', '')}<B /></A>;`, 'a.tsx'),
    [],
  );
  // A division or a regular expression: the file is not used.
  assert.equal(findMutations('{}\n/a/.test(b && c)', 'a.mjs'), undefined);
  // Only the changed lines.
  assert.deepEqual(
    findMutations('x = a && b;\nx = a && b;\n', 'a.mjs', new Set([2])).map(({ line }) => line),
    [2],
  );

  const source = `${'x = a && b;\n'.repeat(20)}x = a < b;\nx = a === b;\nx = true;\n`;
  const choose = () =>
    selectMutations(
      ['a.mjs', 'b.mjs'].flatMap((path) => findMutations(source, path)),
      8,
    );
  assert.deepEqual(choose(), choose());
  // Two files and four kinds: one of each, not the first eight places.
  assert.equal(new Set(choose().map(({ path, kind }) => `${path} ${kind}`)).size, 8);
  assert.equal(MUTATION_KINDS.length, 6);
});

const json = (value) => `${JSON.stringify(value, null, 2)}\n`;

function run(program, args, cwd, env) {
  const child = spawnSync(program, args, { cwd, env, encoding: 'utf8', shell: false });
  assert.equal(child.status, 0, `${args.join(' ')}\n${child.stdout}\n${child.stderr}`);
}

// A workspace where the test of packages/api covers packages/core, with an
// uncommitted change in packages/core. temporary is the TMPDIR of ringi.
async function createWorkspace() {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'ringi-sabotage-')));
  const project = join(base, 'project');
  const temporary = join(base, 'temporary');
  const home = join(base, 'home');
  const write = async (files) => {
    for (const [path, content] of Object.entries(files)) {
      await mkdir(dirname(join(project, path)), { recursive: true });
      await writeFile(join(project, path), content);
    }
  };
  await mkdir(temporary);
  await mkdir(home);
  await write({
    '.gitignore': 'node_modules/\n',
    'AGENTS.md': '# Agents\n',
    'CLAUDE.md': '# Claude\n',
    'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
    'package.json': json({
      name: 'synthetic-sabotage',
      private: true,
      packageManager: `pnpm@${PNPM_VERSION}`,
      scripts: { test: 'pnpm -r run test' },
    }),
    'packages/core/package.json': json({
      name: '@synthetic/core',
      version: '1.0.0',
      type: 'module',
      exports: './index.mjs',
    }),
    'packages/core/index.mjs': 'export const shipping = () => 10;\n',
    'packages/api/package.json': json({
      name: '@synthetic/api',
      version: '1.0.0',
      type: 'module',
      scripts: { test: 'node check.test.mjs' },
      dependencies: { '@synthetic/core': 'workspace:*' },
    }),
    'packages/api/check.test.mjs': [
      "import assert from 'node:assert/strict';",
      "import { shipping } from '@synthetic/core';",
      'assert.equal(shipping(20), 10);',
      'assert.equal(shipping(150), 0);',
      '',
    ].join('\n'),
  });
  const corepackHome = internal.resolveCorepackHome(process.env);
  run(
    process.execPath,
    [
      join(corepackHome, 'v1', 'pnpm', PNPM_VERSION, 'bin', 'pnpm.mjs'),
      'install', '--offline', '--ignore-scripts',
    ],
    project,
    {
      PATH: process.env.PATH,
      HOME: home,
      XDG_DATA_HOME: join(home, 'data'),
      COREPACK_HOME: corepackHome,
      COREPACK_ENABLE_NETWORK: '0',
      NO_COLOR: '1',
    },
  );
  const env = {
    ...process.env,
    TMPDIR: temporary,
    COREPACK_HOME: corepackHome,
    GIT_CONFIG_GLOBAL: '/dev/null',
    NO_COLOR: '1',
  };
  delete env.FORCE_COLOR;
  const git = (...args) =>
    run(
      'git',
      ['-c', 'user.name=Synthetic', '-c', 'user.email=tester@example.invalid', ...args],
      project,
      env,
    );
  git('init', '--quiet', '--initial-branch', 'main');
  run(process.execPath, [ringiBin, 'init'], project, env);
  const task = await readFile(join(project, 'tasks', 'example-task.md'), 'utf8');
  await write({
    'tasks/example-task.md': task.replace('- `git diff --check`', '- `pnpm run test`'),
  });
  git('add', '-A');
  git('commit', '--quiet', '-m', 'test: baseline');
  git('switch', '--quiet', '-c', 'feat/sabotage');
  await write({
    'packages/core/index.mjs': [
      'export function shipping(total) {',
      '  if (total >= 100) return 0;',
      '  return 10;',
      '}',
      '',
    ].join('\n'),
  });
  // The index is out of date for this file: Git would like to refresh it.
  await utimes(join(project, 'AGENTS.md'), 1, 1);
  const sabotage = () =>
    spawnSync(process.execPath, [ringiBin, 'sabotage', 'tasks/example-task.md', '--json'], {
      cwd: project,
      env,
      encoding: 'utf8',
      shell: false,
    });
  return { base, project, temporary, write, sabotage };
}

// Every entry of a directory, .git and node_modules included, with its
// content, mode and time.
async function contents(directory) {
  const found = {};
  for (const entry of await readdir(directory, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name);
    const { mode, mtimeMs } = await lstat(path);
    found[path] = [
      mode,
      mtimeMs,
      entry.isSymbolicLink()
        ? await readlink(path)
        : entry.isFile()
          ? (await readFile(path)).toString('base64')
          : '',
    ];
  }
  return found;
}

test('ringi sabotage: a bug caught by the test of another package, one that survives; the repository stays the same and the copy is removed', async () => {
  const { base, project, temporary, sabotage } = await createWorkspace();
  try {
    const before = await contents(project);
    const child = sabotage();
    assert.equal(child.status, 0, child.stderr);
    const report = JSON.parse(child.stdout);
    assert.equal(report.status, 'COMPLETED');
    assert.deepEqual(
      report.mutations.map(({ file, line, kind, result, gate }) => [file, line, kind, result, gate]),
      [
        ['packages/core/index.mjs', 2, 'guard', 'caught', 'pnpm run test'],
        ['packages/core/index.mjs', 2, 'boundary', 'survived', undefined],
      ],
    );
    assert.equal(report.mutations[1].after, 'if (total > 100) return 0;');
    assert.deepEqual([report.summary.caught, report.summary.survived], [1, 1]);
    assert.deepEqual(await contents(project), before);
    assert.deepEqual(await readdir(temporary), []);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('ringi sabotage: gates that fail on the clean copy give exit code 1 and no result', async () => {
  const { base, temporary, write, sabotage } = await createWorkspace();
  try {
    await write({ 'packages/api/check.test.mjs': "throw new Error('red without a bug');\n" });
    const child = sabotage();
    assert.equal(child.status, 1, child.stderr);
    const report = JSON.parse(child.stdout);
    assert.deepEqual([report.status, report.code], ['STOPPED', 'CHECK_FAILED']);
    for (const field of ['baseline', 'mutations', 'summary'])
      assert.equal(Object.hasOwn(report, field), false, field);
    assert.deepEqual(await readdir(temporary), []);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
