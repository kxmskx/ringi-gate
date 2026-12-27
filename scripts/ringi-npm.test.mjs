// Tests of npm projects: the ringi command with the real npm in synthetic
// repositories with hand-written lockfiles, and a stand-in claude CLI as the
// writer and the reviewer. No pnpm and no Corepack on PATH, no agent CLI, no
// model, no network.
import './fixtures/test-setup.mjs';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { internal, loadProjectProfile } from './agent-review-loop-lib.mjs';

const ringiBin = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'ringi.mjs');
const NPM_VERSION = spawnSync('npm', ['--version'], { encoding: 'utf8' }).stdout.trim();
const TASK = 'tasks/change.md';
const json = (value) => `${JSON.stringify(value, null, 2)}\n`;
const check = (...args) => ({ program: 'npm', args, timeoutMs: 60_000 });
const profileOf = (checks = { 'npm test': { ...check('test'), nestedInvocations: [['run', 'unit']] } }, extra = {}) => {
  const all = { ...checks, 'git diff --check': { program: 'git', args: ['diff', '--check'], timeoutMs: 60_000 } };
  return {
    title: 'NPM TEST',
    tempPrefix: 'ringi-npm-run-',
    checks: all,
    checkSets: { base: Object.keys(all), docs: ['git diff --check'] },
    requiredGateRules: [],
    implementer: { provider: 'claude', model: 'claude-opus-5', effort: 'high', allowedEfforts: ['high'] },
    ...extra,
  };
};
const profileFile = (profile) => `export const PROFILE = ${JSON.stringify(profile, null, 2)};\n`;

// The files of a project with one dependency and one optional dependency
// that does not fit this platform, as npm ci leaves it.
function projectFiles() {
  const manifest = {
    name: 'synthetic-npm',
    version: '1.0.0',
    private: true,
    packageManager: `npm@${NPM_VERSION}`,
    scripts: {
      pretest: 'node -e ""',
      test: 'npm run unit',
      unit: `node -e "process.exit(require('fs').readFileSync('value.txt','utf8').includes('BUG') ? 1 : 0)"`,
    },
    dependencies: { dep: '^1.0.0' },
    optionalDependencies: { opt: '^1.0.0' },
  };
  const packages = {
    'node_modules/dep': { version: '1.0.0', resolved: 'https://registry.invalid/dep-1.0.0.tgz', license: 'MIT' },
  };
  const { name, version, dependencies, optionalDependencies } = manifest;
  return {
    manifest,
    lock: {
      name,
      version,
      lockfileVersion: 3,
      requires: true,
      packages: {
        '': { name, version, dependencies, optionalDependencies },
        ...packages,
        'node_modules/opt': { version: '1.0.0', resolved: 'https://registry.invalid/opt-1.0.0.tgz', optional: true, os: ['nowhere'] },
      },
    },
    installed: { name, version, lockfileVersion: 3, requires: true, packages },
    files: {
      '.gitignore': 'node_modules/\n.agent-review-loop/\n',
      'AGENTS.md': '# Agents\n',
      'CLAUDE.md': '# Claude\n',
      'value.txt': 'one\n',
      'ringi.config.mjs': profileFile(profileOf()),
      'node_modules/dep/package.json': json({ name: 'dep', version: '1.0.0', license: 'MIT' }),
      [TASK]:
        '# Change the value\n\n## Goal\n\nChange value.txt.\n\n## Scope\n\n- value.txt\n\n## Acceptance criteria\n\n- value.txt is changed.\n\n## Required checks\n\n- `git diff --check`\n\n## Constraints\n\n- None.\n\n## Deferred items\n\n- None.\n',
    },
  };
}

// change({ manifest, lock, installed, files }) edits the project before it is
// written and committed on a working branch. otherNpm: the writer replaces npm
// on PATH by one with another version. correction: the reviewer reports one
// HIGH finding on value.txt in the first round, and the writer then confirms
// it and writes these files.
async function createProject(t, change = () => {}, { writes = 'two', attempts = [], otherNpm = false, correction } = {}) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'ringi-npm-test-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const project = join(base, 'project');
  const bin = join(base, 'bin');
  for (const directory of [project, bin, join(base, 'home')]) await mkdir(directory);
  const parts = projectFiles();
  change(parts);
  const files = {
    ...parts.files,
    'package.json': json(parts.manifest),
    ...(parts.lock ? { 'package-lock.json': json(parts.lock) } : {}),
    ...(parts.installed ? { 'node_modules/.package-lock.json': json(parts.installed) } : {}),
  };
  for (const [path, content] of Object.entries(files)) {
    if (content === null) continue;
    await mkdir(dirname(join(project, path)), { recursive: true });
    await writeFile(join(project, path), content);
  }
  const find = (name) =>
    process.env.PATH.split(delimiter)
      .map((directory) => join(directory, name))
      .find((path) => spawnSync(path, ['--version']).status === 0);
  await symlink(process.execPath, join(bin, 'node'));
  await symlink(await realpath(find('npm')), join(bin, 'npm'));
  // The writer changes value.txt, then tries each call; its log is the exit
  // code of each. The reviewer approves.
  const log = join(base, 'writer.json');
  await writeFile(
    join(bin, 'claude'),
    `#!${process.execPath}
const { spawnSync } = require('node:child_process');
const { readFileSync, unlinkSync, writeFileSync } = require('node:fs');
if (process.argv[2] === '--version') { console.log('2.1.348 (Claude Code)'); process.exit(0); }
const prompt = readFileSync(0, 'utf8');
const correction = ${JSON.stringify(correction ?? null)};
let output = { verdict: 'APPROVE', findings: [], notReported: [], checks: ['read the diff'], confirmedNoChanges: true };
if (process.argv.includes('Read,Glob,Grep,Edit,Write,Bash')) {
  writeFileSync('value.txt', ${JSON.stringify(`${writes}\n`)});
  const codes = ${JSON.stringify(attempts)}.map(([program, ...args]) => {
    const child = spawnSync(program, args, { encoding: 'utf8', env: { ...process.env, NPM_CONFIG_IF_PRESENT: 'true', 'npm_config_usage': 'true' } });
    return [[program, ...args].join(' '), child.status];
  });
  writeFileSync(${JSON.stringify(log)}, JSON.stringify({ prompt, codes }));
  if (${otherNpm}) {
    unlinkSync(${JSON.stringify(join(bin, 'npm'))});
    writeFileSync(${JSON.stringify(join(bin, 'npm'))}, '#!/bin/sh\\necho 1.2.3\\n', { mode: 0o755 });
  }
  output = { status: 'COMPLETED', changes: ['value.txt'], checks: [], deferred: [], summary: 'Changed the value.', findingResponses: [] };
  const [findingId] = /finding-[0-9a-f]{24}/.exec(prompt) ?? [];
  if (findingId) {
    for (const [path, content] of Object.entries(correction)) writeFileSync(path, content);
    output.findingResponses = [{ findingId, status: 'CONFIRMED', analysis: 'Wrong value.', evidence: 'Read the file.', fix: 'Changed it.', regressionTest: 'See the test.', checks: ['read the file'], question: '' }];
  }
} else if (correction && !prompt.includes('follow-up review')) {
  output.verdict = 'REQUEST_CHANGES';
  output.findings = [{ severity: 'HIGH', file: 'value.txt', anchor: 'value', category: 'correctness', location: 'line 1', impact: 'The value is wrong.', recommendation: 'Write three.' }];
}
console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: '', session_id: '1e99e819-3806-43e7-9309-14f57d3e0d05', structured_output: output }));
`,
  );
  await chmod(join(bin, 'claude'), 0o755);
  const env = {
    PATH: `${bin}:/usr/bin:/bin`,
    HOME: join(base, 'home'),
    TMPDIR: process.env.TMPDIR ?? tmpdir(),
    GIT_CONFIG_GLOBAL: '/dev/null',
    NO_COLOR: '1',
  };
  const git = (...args) => {
    const child = spawnSync(
      'git',
      ['-c', 'user.name=Synthetic', '-c', 'user.email=tester@example.invalid', ...args],
      { cwd: project, env, encoding: 'utf8' },
    );
    assert.equal(child.status, 0, child.stderr);
  };
  const commit = () => {
    git('add', '-A');
    git('commit', '--quiet', '-m', 'test: project');
  };
  git('init', '--quiet', '--initial-branch', 'main');
  git('switch', '--quiet', '-c', 'feat/npm');
  commit();
  const ringi = (...args) =>
    new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [ringiBin, ...args], { cwd: project, env });
      // For a gate that interrupts its run.
      writeFileSync(join(base, 'ringi.pid'), String(child.pid));
      const output = { stdout: '', stderr: '' };
      for (const name of ['stdout', 'stderr'])
        child[name].setEncoding('utf8').on('data', (text) => (output[name] += text));
      child.on('error', reject);
      child.on('close', (status) => resolve({ status, ...output }));
    });
  return {
    project,
    git,
    commit,
    ringi,
    writerLog: async () => JSON.parse(await readFile(log, 'utf8')),
    // The report of a run, or the plan of a dry run.
    async report(...options) {
      const { status, stdout, stderr } = await ringi('run', TASK, '--json', ...options);
      assert.ok(stdout.startsWith('{'), `${status}\n${stdout}\n${stderr}`);
      return JSON.parse(stdout);
    },
  };
}

// The code of the preflight stop, or DRY_RUN_OK.
async function preflight(t, change) {
  const { report } = await createProject(t, change);
  const { code, status, error } = await report('--dry-run');
  return { code: code ?? status, error };
}

async function table(t, rows) {
  await Promise.all(
    rows.map(async ([name, expected, change, message]) => {
      const { code, error } = await preflight(t, change);
      assert.equal(code, expected, `${name}: ${error}`);
      if (message) assert.match(error, message, name);
    }),
  );
}

test('npm: ringi run passes a good change and stops on a red gate and on another npm version, without pnpm and Corepack; the guard of the writer allows only the gates', async (t) => {
  const allowed = [['npm', 'test'], ['npm', 'run', 'test'], ['npm', '--version']];
  const refused = [
    ['npm', 'install'],
    ['npm', 'i'],
    ['npm', 'ci'],
    ['npm', 't'],
    ['npm', 'exec', 'dep'],
    ['npm', 'run', 'pretest'],
    ['npm', 'run', 'test', '--', '--flag'],
    ['npm', 'run', 'test', '--if-present'],
    ['npm', '--prefix', '..', 'run', 'test'],
    ['npx', 'dep'],
    ['pnpm', 'run', 'test'],
    ['corepack', 'npm', 'install'],
  ];
  // The guard allows the checks that the task names.
  const named = (parts) => {
    parts.files[TASK] = parts.files[TASK].replace('- `git', '- `npm test`\n- `git');
  };
  const [good, bad, changed] = await Promise.all([
    createProject(t, named, { attempts: [...allowed, ...refused] }),
    createProject(t, named, { writes: 'BUG', attempts: [['npm', 'test']] }),
    createProject(t, named, { otherNpm: true }),
  ]);
  const [approved, red, other] = await Promise.all([good, bad, changed].map((project) => project.report()));
  assert.equal(approved.status, 'APPROVE', approved.error);
  assert.deepEqual(approved.npm, { required: `npm@${NPM_VERSION}`, version: NPM_VERSION });
  assert.deepEqual(approved.quality.effectiveGates, ['npm test', 'git diff --check']);
  const { prompt, codes } = await good.writerLog();
  assert.deepEqual(codes, [
    ...allowed.map((argv) => [argv.join(' '), 0]),
    ...refused.map((argv) => [argv.join(' '), 126]),
  ]);
  assert.match(prompt, /npm install, npm ci/);
  assert.doesNotMatch(prompt, /pinned pnpm/);
  assert.equal(red.code, 'CHECK_FAILED', red.error);
  assert.deepEqual((await bad.writerLog()).codes, [['npm test', 1]]);
  assert.equal(other.code, 'NPM_VERSION_MISMATCH', other.error);
});

test('regressionProof: a correction passes only with a test that is red on the reviewed code, also behind a build gate, and not with a flaky gate; the report names it', async (t) => {
  const key = { regressionProof: { severities: ['BLOCKER', 'HIGH'] } };
  const run = async (correction, { extra = key, checks, files = {} } = {}) => {
    const project = await createProject(
      t,
      (parts) => {
        Object.assign(parts.manifest.scripts, { unit: 'node test/value.cjs', build: 'node build.cjs' });
        parts.files['test/value.cjs'] = '';
        parts.files['.gitignore'] += 'dist/\n.state\n';
        parts.files['ringi.config.mjs'] = profileFile(profileOf(checks, extra));
        Object.assign(parts.files, files);
      },
      { correction: { 'value.txt': 'three\n', ...correction } },
    );
    return { report: await project.report(), prompt: (await project.writerLog()).prompt };
  };
  const reads = (condition) =>
    `const value = require('fs').readFileSync('value.txt', 'utf8');\nif (!(${condition})) throw new Error('wrong value ' + value);\n`;
  const [proven, missing, weak, without, built, flaky] = await Promise.all([
    run({ 'test/value.cjs': reads("value === 'three\\n'") }),
    run({}),
    run({ 'test/value.cjs': reads('value.length > 0') }),
    run({}, { extra: {} }),
    // The test reads what the gate before it built from the changed file.
    run(
      { 'test/value.cjs': "if (require('fs').readFileSync('dist/value.txt', 'utf8') !== 'three\\n') throw new Error('old build');\n" },
      {
        checks: { 'npm run build': check('run', 'build'), 'npm test': { ...check('test'), nestedInvocations: [['run', 'unit']] } },
        files: { 'build.cjs': "require('fs').mkdirSync('dist', { recursive: true });\nrequire('fs').copyFileSync('value.txt', 'dist/value.txt');\n" },
      },
    ),
    // Red only in its first run in another directory, whatever the code.
    run(
      { 'test/note.test.cjs': '// covered\n' },
      { files: { 'test/value.cjs': "const fs = require('fs');\nconst before = fs.existsSync('.state') ? fs.readFileSync('.state', 'utf8') : process.cwd();\nfs.writeFileSync('.state', process.cwd());\nif (before !== process.cwd()) throw new Error('stale');\n" } },
    ),
  ]);
  assert.equal(built.report.status, 'APPROVE', built.report.error);
  assert.deepEqual([built.report.regressionProof[0].result, built.report.regressionProof[0].gate], ['proven', 'npm test']);
  assert.equal(proven.report.status, 'APPROVE', proven.report.error);
  const [{ detail, findings, ...proof }] = proven.report.regressionProof;
  assert.deepEqual(proof, { round: 2, tests: ['test/value.cjs'], result: 'proven', gate: 'npm test' });
  assert.match(detail, /wrong value two/);
  assert.match(findings.join(), /^finding-[0-9a-f]{24}$/);
  assert.ok(proven.prompt.includes(`REGRESSION PROOF: for the findings ${findings[0]},`));
  for (const [{ report }, reason] of [[missing, 'no-test-change'], [weak, 'green'], [flaky, 'unstable']]) {
    assert.equal(report.code, 'REGRESSION_NOT_PROVEN', report.error);
    assert.equal(report.regressionProof[0].reason, reason);
    assert.ok(report.error.includes(report.regressionProof[0].findings[0]));
  }
  assert.equal(without.report.status, 'APPROVE', without.report.error);
  assert.equal(Object.hasOwn(without.report, 'regressionProof'), false);
  assert.doesNotMatch(without.prompt, /REGRESSION PROOF/);
});

for (const [name, signal] of [['interrupted', 'SIGINT'], ['killed', 'SIGKILL']])
  test(`npm: a run ${name} in a gate is resumed, but not with an ignored .npmrc that the gate wrote`, async (t) => {
    const { project, report, ringi } = await createProject(t, (parts) => {
      parts.files['.gitignore'] += '.npmrc\n';
      parts.manifest.scripts.unit = 'node gate.cjs';
      // Only its first run writes the file and sends the signal.
      parts.files['gate.cjs'] = `const fs = require('node:fs');
if (!fs.existsSync('../signalled')) {
  fs.writeFileSync('../signalled', '');
  fs.writeFileSync('.npmrc', 'fund=false\\n');
  process.kill(Number(fs.readFileSync('../ringi.pid', 'utf8')), '${signal}');
  if ('${signal}' === 'SIGINT') setTimeout(() => {}, 30_000);
}
`;
      parts.files[TASK] = parts.files[TASK].replace('- `git', '- `npm test`\n- `git');
    });
    let runId;
    if (signal === 'SIGINT') {
      const stopped = await report('--checkpoint');
      assert.equal(stopped.code, 'INTERRUPTED', stopped.error);
      assert.equal(stopped.integrityViolations, undefined);
      assert.equal(stopped.checkpoint.resumable, true);
      runId = stopped.runId;
    } else {
      // No report, and a checkpoint without a recorded stop.
      const { status, stdout } = await ringi('run', TASK, '--json', '--checkpoint');
      assert.deepEqual([status, stdout], [null, '']);
      const runs = join(project, '.agent-review-loop', 'runs');
      [runId] = await readdir(runs);
      const checkpoint = JSON.parse(await readFile(join(runs, runId, 'checkpoint.json'), 'utf8'));
      assert.equal(JSON.parse(checkpoint.payload).stop, null);
    }
    const refused = await report('--resume', runId);
    assert.equal(refused.code, 'HUMAN_DECISION_REQUIRED', refused.error);
    assert.match(refused.error, /dependency files/);
    await rm(join(project, '.npmrc'));
    const resumed = await report('--resume', runId);
    assert.equal(resumed.status, 'APPROVE', resumed.error);
  });

test('npm: an .npmrc that the writer adds and that Git ignores stops the run and is named', async (t) => {
  const { report } = await createProject(t, undefined, {
    attempts: [['sh', '-c', 'echo .npmrc >> .gitignore; echo script-shell=/usr/bin/true > .npmrc']],
  });
  const { code, error } = await report();
  assert.equal(code, 'DEPENDENCY_INPUT_CHANGED', error);
  assert.match(error, /"\.npmrc".*npm ci/);
});

test('npm: settings in .npmrc and empty scripts never make a gate green that checked nothing', async (t) => {
  const npmrc = 'if-present=true\nworkspaces=true\nusage=true\n';
  const workspace = (parts) => {
    parts.files['.npmrc'] = npmrc;
    parts.manifest.workspaces = ['packages/*'];
    parts.files['packages/a/package.json'] = json({ name: 'a', version: '1.0.0', scripts: { unit: 'node -e "process.exit(1)"' } });
    Object.assign(parts.lock.packages, {
      'node_modules/a': { resolved: 'packages/a', link: true },
      'packages/a': { version: '1.0.0' },
    });
    parts.lock.packages[''].workspaces = ['packages/*'];
    Object.assign(parts.installed.packages, {
      'node_modules/a': { resolved: 'packages/a', link: true },
      'packages/a': { version: '1.0.0' },
    });
  };
  const gate = (args) => (parts) =>
    (parts.files['ringi.config.mjs'] = profileFile(profileOf({ [`npm ${args.join(' ')}`]: check(...args) })));
  const runs = [
    ['missing script', 'CHECK_FAILED', (parts) => delete parts.manifest.scripts.test],
    ['failing pretest', 'CHECK_FAILED', (parts) => (parts.manifest.scripts.pretest = 'node -e "process.exit(1)"')],
    ['script of the workspace', 'CHECK_FAILED', gate(['run', 'unit', '--workspace', 'a'])],
    ['script of the root', undefined, gate(['run', 'unit'])],
  ];
  await Promise.all([
    ...runs.map(async ([name, code, change]) => {
      const { project, report } = await createProject(t, (parts) => {
        workspace(parts);
        change(parts);
      });
      await symlink('../packages/a', join(project, 'node_modules/a'));
      await writeFile(join(project, 'value.txt'), 'two\n');
      const result = await report('--review-only');
      assert.equal(result.code, code, `${name}: ${result.error}`);
    }),
    table(t, [
      ['workspace in .npmrc', 'INVALID_CONFIGURATION', (parts) => (parts.files['.npmrc'] = 'workspace=a\n'), /workspace/],
      ['globalconfig in .npmrc', 'INVALID_CONFIGURATION', (parts) => (parts.files['.npmrc'] = 'globalconfig=./npmrc\n'), /globalconfig/],
      ['pre script and ignore-scripts', 'INVALID_CONFIGURATION', (parts) => (parts.files['.npmrc'] = 'ignore-scripts=true\n'), /script pretest/],
      [
        'ignore-scripts without a pre script',
        'DRY_RUN_OK',
        (parts) => {
          parts.files['.npmrc'] = 'ignore-scripts=true\n';
          delete parts.manifest.scripts.pretest;
        },
      ],
      ['empty script', 'INVALID_CONFIGURATION', (parts) => (parts.manifest.scripts.test = ' '), /is empty/],
      [
        'gate of another package manager',
        'INVALID_CONFIGURATION',
        (parts) => (parts.files['ringi.config.mjs'] = profileFile(profileOf({ 'pnpm run test': { program: 'pnpm', args: ['run', 'test'], timeoutMs: 60_000 } }))),
        /pnpm run test/,
      ],
    ]),
  ]);
});

test('npm: the installed dependencies, the lockfile and the manifests must agree; only an optional package may be missing', (t) =>
  table(t, [
    ['installed, optional package missing', 'DRY_RUN_OK'],
    ['nothing installed', 'DEPENDENCIES_NOT_INSTALLED', (parts) => (parts.installed = null), /npm ci/],
    ['package not recorded', 'DEPENDENCY_STATE_STALE', (parts) => (parts.installed.packages = {})],
    ['package deleted', 'DEPENDENCY_STATE_STALE', (parts) => (parts.files['node_modules/dep/package.json'] = null)],
    [
      'other version installed',
      'DEPENDENCY_STATE_STALE',
      (parts) => {
        parts.installed.packages = { 'node_modules/dep': { ...parts.installed.packages['node_modules/dep'], version: '1.0.1' } };
        parts.files['node_modules/dep/package.json'] = json({ name: 'dep', version: '1.0.1', license: 'MIT' });
      },
    ],
    ['other version only on disk', 'DEPENDENCY_STATE_STALE', (parts) => (parts.files['node_modules/dep/package.json'] = json({ name: 'dep', version: '1.0.1', license: 'MIT' })), /node_modules\/dep/],
    [
      'other version everywhere but on disk (npm install --package-lock-only)',
      'DEPENDENCY_STATE_STALE',
      (parts) => {
        const dep = { ...parts.installed.packages['node_modules/dep'], version: '1.1.0' };
        parts.lock.packages['node_modules/dep'] = dep;
        parts.installed.packages = { 'node_modules/dep': dep };
      },
      /node_modules\/dep/,
    ],
    [
      'only optional packages, none installed',
      'DRY_RUN_OK',
      (parts) => {
        delete parts.manifest.dependencies;
        delete parts.lock.packages[''].dependencies;
        delete parts.lock.packages['node_modules/dep'];
        parts.files['node_modules/dep/package.json'] = null;
        parts.installed = null;
      },
    ],
    ['dependency added without the lockfile', 'DEPENDENCY_MANIFEST_MISMATCH', (parts) => (parts.manifest.dependencies = { dep: '^1.0.0', other: '1.0.0' })],
    ['dependency removed without the lockfile', 'DEPENDENCY_MANIFEST_MISMATCH', (parts) => (parts.manifest.dependencies = {})],
    [
      'entry that npm 10 keeps for a removed workspace, and a byte order mark',
      'DRY_RUN_OK',
      (parts) => {
        parts.lock.packages['packages/gone'] = { version: '1.0.0', extraneous: true };
        parts.files['node_modules/dep/package.json'] = `\uFEFF${parts.files['node_modules/dep/package.json']}`;
      },
    ],
    [
      'the same entry with a link to it',
      'DEPENDENCY_STATE_STALE',
      (parts) => {
        parts.lock.packages['packages/gone'] = { version: '1.0.0', extraneous: true };
        parts.lock.packages['node_modules/gone'] = { resolved: 'packages/gone', link: true };
      },
    ],
    ['no lockfile', 'DEPENDENCY_STATE_STALE', (parts) => (parts.lock = null), /lock\.json is missing\. .*: npm install --package-lock\./],
    [
      'no lockfile, nothing installed',
      'DEPENDENCIES_NOT_INSTALLED',
      (parts) => (parts.lock = parts.installed = null),
      /lock\.json is missing\. .*: npm install --package-lock\./,
    ],
    [
      'project without dependencies',
      'DRY_RUN_OK',
      (parts) => {
        for (const field of ['dependencies', 'optionalDependencies']) {
          delete parts.manifest[field];
          delete parts.lock.packages[''][field];
        }
        parts.lock.packages = { '': parts.lock.packages[''] };
        parts.installed = null;
      },
    ],
  ]));

test('npm: doctor and run name a package-lock.json that Git ignores, and what they advise is enough', async (t) => {
  const { git, ringi, report } = await createProject(t, (parts) => {
    parts.files['.gitignore'] += 'package-lock.json\n';
  });
  const doctor = async () =>
    JSON.parse((await ringi('doctor', '--json')).stdout).checks.find(({ id }) => id === 'dependencies');
  const entry = await doctor();
  assert.equal(entry.status, 'fail');
  assert.equal(entry.code, 'DEPENDENCY_STATE_STALE');
  assert.match(entry.message, /Git ignores it.* git add -f :\/package-lock\.json and commit/);
  const refused = await report('--dry-run');
  assert.equal(refused.code, entry.code);
  assert.equal(refused.error, entry.message);
  // From a directory below the root too.
  git('-C', 'tasks', 'add', '-f', ':/package-lock.json');
  git('commit', '--quiet', '-m', 'test: lockfile');
  assert.equal((await doctor()).status, 'ok');
  assert.equal((await report('--dry-run')).status, 'DRY_RUN_OK');
});

test('npm: packageManager decides the package manager, then a lone package-lock.json; anything unclear stops', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'ringi-npm-manager-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let index = 0;
  for (const [packageManager, lockfiles, expected] of [
    ['npm@11.17.0', [], 'npm 11.17.0'],
    ['npm@11.17.0', ['pnpm-lock.yaml'], 'npm 11.17.0'],
    ['pnpm@11.20.0', ['package-lock.json'], 'pnpm 11.20.0'],
    [undefined, ['package-lock.json'], 'npm null'],
    [undefined, ['package-lock.json', 'pnpm-lock.yaml'], 'INVALID_PACKAGE_MANAGER'],
    [undefined, ['package-lock.json', 'yarn.lock'], 'INVALID_PACKAGE_MANAGER'],
    [undefined, [], 'INVALID_PACKAGE_MANAGER'],
    ['npm@11', ['package-lock.json'], 'INVALID_PACKAGE_MANAGER'],
    ['npm@^11.17.0', [], 'INVALID_PACKAGE_MANAGER'],
    [`npm@11.17.0+sha512.${'a'.repeat(128)}`, [], 'INVALID_PACKAGE_MANAGER'],
    ['yarn@4.0.0', ['package-lock.json'], 'INVALID_PACKAGE_MANAGER'],
    ['npm@11.17.0', ['npm-shrinkwrap.json'], 'INVALID_PACKAGE_MANAGER'],
  ]) {
    const root = join(directory, String(index++));
    await mkdir(root);
    await writeFile(join(root, 'package.json'), json({ packageManager }));
    for (const name of lockfiles) await writeFile(join(root, name), '');
    const actual = await internal.readPackageManager(root).then(
      ({ manager, version }) => `${manager} ${version}`,
      ({ code }) => code,
    );
    assert.equal(actual, expected, `${packageManager} ${lockfiles}`);
  }
  await table(t, [
    ['no packageManager field', 'DRY_RUN_OK', (parts) => delete parts.manifest.packageManager],
    ['other npm version', 'NPM_VERSION_MISMATCH', (parts) => (parts.manifest.packageManager = 'npm@1.2.3')],
  ]);
});

test('npm: without packageManager, lockfile and pnpm-workspace.yaml init, doctor and run do not guess and say what to do', async (t) => {
  const bare = (change = () => {}) =>
    createProject(t, (parts) => {
      delete parts.manifest.packageManager;
      parts.lock = parts.installed = null;
      change(parts);
    });
  const advice = /npm install --package-lock in the root of the repository\..* 11\.3\.0 or newer, in packageManager\./;
  const { ringi, report } = await bare();
  const entry = JSON.parse((await ringi('doctor', '--json')).stdout).checks.find(
    ({ id }) => id === 'package-manager',
  );
  assert.equal(entry.code, 'INVALID_PACKAGE_MANAGER');
  assert.match(entry.message, advice);
  assert.doesNotMatch(entry.hint, /pnpm/);
  const refused = await report('--dry-run');
  assert.equal(refused.code, entry.code);
  assert.equal(refused.error, entry.message);

  const fresh = await bare((parts) => (parts.files['ringi.config.mjs'] = null));
  const init = await fresh.ringi('init');
  assert.equal(init.status, 1);
  assert.match(init.stderr, advice);
  await assert.rejects(readFile(join(fresh.project, 'ringi.config.mjs')), { code: 'ENOENT' });

  // A trace of pnpm or of another package manager: as before.
  for (const name of ['pnpm-lock.yaml', 'pnpm-workspace.yaml', 'npm-shrinkwrap.json', 'yarn.lock']) {
    await writeFile(join(fresh.project, name), '');
    assert.equal(await internal.readNpmProject(fresh.project), undefined, name);
    await rm(join(fresh.project, name));
  }
});

test('npm: the profile takes only npm test and npm run <script> [--workspace <package>]', async (t) => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'ringi-npm-profile-')));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let index = 0;
  const load = async (args) => {
    const root = join(directory, String(index++));
    await mkdir(root);
    await writeFile(join(root, 'ringi.config.mjs'), profileFile(profileOf({ [`npm ${args.join(' ')}`]: check(...args) })));
    return loadProjectProfile({ repositoryRoot: root }).then(
      () => 'accepted',
      ({ code }) => code,
    );
  };
  for (const args of [['test'], ['run', 'test:unit'], ['run', 'test', '--workspace', '@scope/a']])
    assert.equal(await load(args), 'accepted', args.join(' '));
  for (const args of [
    ['install'],
    ['exec', 'x'],
    ['t'],
    ['run-script', 'x'],
    ['run', 'env'],
    ['run', 'x', '--', '--flag'],
    ['run', 'x', '--prefix', '..'],
    ['run', 'x', '--workspace=a'],
    ['run', 'x', '--workspace', '../a'],
    ['run', 'x', '-w', 'a'],
    ['run', 'x', '--if-present'],
    ['--workspace', 'a', 'run', 'x'],
  ])
    assert.equal(await load(args), 'INVALID_CONFIGURATION', args.join(' '));
});

test('npm: ringi init writes a profile with npm gates that doctor and run accept', async (t) => {
  const { project, ringi, commit, report } = await createProject(t, (parts) => {
    parts.files['ringi.config.mjs'] = null;
    parts.manifest.scripts.lint = '';
  });
  const init = await ringi('init');
  assert.equal(init.status, 0, init.stderr);
  assert.match(init.stdout, /gates: npm run test, git diff --check\)/);
  assert.doesNotMatch(await readFile(join(project, 'ringi.config.mjs'), 'utf8'), /pnpm/);
  commit();
  const doctor = JSON.parse((await ringi('doctor', '--json')).stdout);
  const entries = Object.fromEntries(doctor.checks.map((entry) => [entry.id, entry]));
  assert.equal(entries['package-manager'].status, 'ok', entries['package-manager'].detail);
  assert.equal(entries.profile.status, 'ok', entries.profile.detail);
  assert.equal(Object.hasOwn(entries, 'corepack-cache'), false);
  // The writer of a new profile is codex, which is not on this PATH.
  assert.deepEqual(
    doctor.checks.filter(({ status }) => status === 'fail').map(({ id }) => id),
    ['implementer-cli'],
  );
  await writeFile(join(project, 'value.txt'), 'two\n');
  const reviewed = await report('--review-only');
  assert.equal(reviewed.status, 'APPROVE', reviewed.error);

  // An error is one line. A stray package-lock.json next to pnpm-lock.yaml
  // does not make a project an npm project.
  const bare = (change) =>
    createProject(t, (parts) => {
      parts.files['ringi.config.mjs'] = null;
      change(parts);
    });
  const range = await bare((parts) => (parts.manifest.packageManager = 'npm@11'));
  const refused = await range.ringi('init');
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /^ringi init: [^\n]*npm@<exact-version>[^\n]*\n$/);
  const pnpm = await bare((parts) => {
    delete parts.manifest.packageManager;
    parts.files['pnpm-lock.yaml'] = '';
  });
  const created = await pnpm.ringi('init');
  assert.equal(created.status, 0, created.stderr);
  assert.match(created.stdout, /gates: pnpm run test, git diff --check\)/);
});
