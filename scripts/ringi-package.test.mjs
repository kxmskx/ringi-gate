// Tests of the npm package: the file list of `npm pack` and an installation
// of the packed tarball in synthetic projects in the system temporary
// directory. No network: npm runs with --offline and an empty cache of its
// own, pnpm runs offline from the local Corepack cache; the tarball has no
// dependencies, so nothing is fetched.
import './fixtures/test-setup.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, posix, relative } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { internal } from './agent-review-loop-lib.mjs';
import { PROFILE as DEFAULT_PROFILE } from './agent-review-profile.mjs';
import { EXAMPLE_TASK, EXAMPLE_TASK_PATH } from './ringi-init.mjs';

const scriptDirectory = dirname(fileURLToPath(import.meta.url));
const runnerRoot = join(scriptDirectory, '..');
const PACKAGE_MANAGER = 'pnpm@11.20.0';
const PNPM_VERSION = '11.20.0';
const CODEX_VERSION = 'codex-cli 0.160.0';
// Versions the built-in roles were probed on (no UNPROBED_VERSION warning).
const CLAUDE_VERSION = '2.1.285 (Claude Code)';

function which(name) {
  const found = spawnSync('which', ['-a', name], {
    encoding: 'utf8',
    shell: false,
  })
    .stdout.split(/\r?\n/)
    .find((path) => path && !path.includes('/guard-bin/'));
  assert.ok(found, `${name} not found`);
  return found;
}

const realGit = which('git');
const realNpm = which('npm');

function git(cwd, args) {
  const child = spawnSync(realGit, args, {
    cwd,
    encoding: 'utf8',
    env: {
      PATH: `${dirname(realGit)}:/usr/bin:/bin`,
      HOME: process.env.HOME,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_TERMINAL_PROMPT: '0',
    },
    shell: false,
  });
  assert.equal(child.status, 0, child.stderr);
  return child.stdout;
}

async function temporaryDirectory(prefix) {
  return realpath(await mkdtemp(join(tmpdir(), prefix)));
}

async function writeFiles(directory, files) {
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(directory, path)), { recursive: true });
    await writeFile(join(directory, path), content);
  }
}

// npm offline, with its own empty cache, user configuration and home: the
// machine's npm configuration and cache are not used.
async function createNpmEnvironment(directory) {
  await mkdir(join(directory, 'home'), { recursive: true });
  await writeFile(join(directory, 'npmrc'), '');
  return {
    PATH: `${dirname(process.execPath)}:${process.env.PATH}`,
    HOME: join(directory, 'home'),
    npm_config_cache: join(directory, 'npm-cache'),
    npm_config_userconfig: join(directory, 'npmrc'),
    npm_config_offline: 'true',
    npm_config_audit: 'false',
    npm_config_fund: 'false',
    npm_config_update_notifier: 'false',
    NO_COLOR: '1',
  };
}

function npm(cwd, args, env) {
  const child = spawnSync(realNpm, args, { cwd, env, encoding: 'utf8', shell: false });
  assert.equal(child.status, 0, `npm ${args.join(' ')}\n${child.stdout}\n${child.stderr}`);
  return child.stdout;
}

function parsePack(stdout) {
  const [pack, ...rest] = JSON.parse(stdout);
  assert.equal(rest.length, 0);
  return pack;
}

const ROOT_FILES = ['CHANGELOG.md', 'LICENSE', 'NOTICE', 'README.md', 'SECURITY.md', 'package.json'];
const PACKAGE_DIRECTORIES = ['bin', 'docs', 'examples', 'scripts'];
const REQUIRED_FILES = [
  'bin/ringi.mjs',
  'scripts/ringi-cli.mjs',
  'scripts/ringi-init.mjs',
  'scripts/ringi-doctor.mjs',
  'scripts/ringi-ci.mjs',
  'scripts/ringi-ci-lanes.mjs',
  'scripts/agent-review-loop.mjs',
  'scripts/agent-review-loop-lib.mjs',
  'scripts/agent-review-dashboard.mjs',
  'scripts/ringi-presentation.mjs',
  'scripts/agent-review-prompts.mjs',
  'scripts/agent-review-providers.mjs',
  'scripts/agent-review-ledger.mjs',
  'scripts/agent-review-profile.mjs',
  'scripts/ringi-copy.mjs',
  'scripts/ringi-proof.mjs',
  'scripts/ringi-sabotage-mutations.mjs',
  'scripts/ringi-sabotage-review.mjs',
  'scripts/messages/index.mjs',
  'scripts/messages/en.mjs',
  'scripts/messages/pl.mjs',
  'scripts/providers/contract.mjs',
  'scripts/providers/codex.mjs',
  'scripts/providers/claude.mjs',
  'scripts/providers/conformance.mjs',
  ...ROOT_FILES,
];
// Names such as SHA-256 have the shape of a work item identifier and are
// allowed; any other match in a packaged file fails the test. The second
// alternative catches identifiers with digits in the prefix (such as X1Y-Z2).
// A-Z0 is the start of the regular expression range [A-Z0-9] in the runner.
const IDENTIFIER_SHAPE = /\b(?:(?:[A-Z]{2,}(?:-[A-Z]{2,})*|P\d+)-\d+|[A-Z][A-Z0-9]*-[A-Z]*\d+)\b/g;
const ALLOWED_IDENTIFIER_SHAPES = new Set(['SHA-1', 'SHA-256', 'UTF-8', 'LICENSE-2', 'A-Z0']);

// The files the package must contain, from the working tree: everything under
// bin/, docs/, examples/ and scripts/ except tests, scripts/fixtures/,
// scripts/probes/ (left out by its .npmignore) and dotfiles, plus the root
// files.
async function expectedPackageFiles() {
  const files = [...ROOT_FILES];
  for (const directory of PACKAGE_DIRECTORIES) {
    for (const entry of await readdir(join(runnerRoot, directory), {
      recursive: true,
      withFileTypes: true,
    })) {
      if (!entry.isFile()) continue;
      const path = relative(runnerRoot, join(entry.parentPath, entry.name))
        .split('\\')
        .join('/');
      if (
        path.endsWith('.test.mjs') ||
        path.startsWith('scripts/fixtures/') ||
        path.startsWith('scripts/probes/') ||
        path.split('/').some((segment) => segment.startsWith('.'))
      )
        continue;
      files.push(path);
    }
  }
  return files.sort();
}

// Static imports, re-exports and dynamic imports with a literal specifier.
function moduleSpecifiers(path, sourceText) {
  const source = ts.createSourceFile(path, sourceText, ts.ScriptTarget.Latest, true);
  const specifiers = [];
  const visit = (node) => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    )
      specifiers.push(node.moduleSpecifier.text);
    if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length === 1 &&
      ts.isStringLiteralLike(node.arguments[0])
    )
      specifiers.push(node.arguments[0].text);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return specifiers;
}

// The manifest is valid in two states: unreleased (`private: true`, version
// 0.0.0) or a release (`private: false`, any other version). The fields the
// package needs do not depend on the state.
function assertPackageManifest(packageJson) {
  assert.equal(packageJson.name, 'ringi-gate');
  assert.equal(packageJson.license, 'Apache-2.0');
  assert.deepEqual(packageJson.bin, { ringi: 'bin/ringi.mjs' });
  assert.ok(Array.isArray(packageJson.files), 'files');
  for (const entry of ['bin/', 'scripts/', 'docs/', 'examples/', 'LICENSE', 'NOTICE', 'README.md'])
    assert.ok(packageJson.files.includes(entry), `files: ${entry}`);
  assert.match(packageJson.version, /^\d+\.\d+\.\d+$/);
  assert.equal(typeof packageJson.private, 'boolean', 'private');
  assert.equal(
    packageJson.private,
    packageJson.version === '0.0.0',
    `private: ${packageJson.private} with version ${packageJson.version}`,
  );
  assert.deepEqual(packageJson.repository, {
    type: 'git',
    url: 'git+https://github.com/kxmskx/ringi-gate.git',
  });
  assert.equal(packageJson.homepage, 'https://github.com/kxmskx/ringi-gate#readme');
  assert.deepEqual(packageJson.bugs, { url: 'https://github.com/kxmskx/ringi-gate/issues' });
  // No runtime dependencies: installing the package fetches nothing else.
  for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies', 'bundleDependencies'])
    assert.equal(Object.hasOwn(packageJson, field), false, field);
}

test('package manifest: the release variant (version 0.1.0, private: false) passes, a mixed state does not', async () => {
  const workspace = await temporaryDirectory('ringi-package-release-');
  try {
    const packageJson = JSON.parse(await readFile(join(runnerRoot, 'package.json'), 'utf8'));
    assertPackageManifest(packageJson);
    const release = { ...packageJson, version: '0.1.0', private: false };
    await writeFile(join(workspace, 'package.json'), `${JSON.stringify(release, null, 2)}\n`);
    assertPackageManifest(JSON.parse(await readFile(join(workspace, 'package.json'), 'utf8')));
    for (const mixed of [
      { ...release, version: '0.0.0' },
      { ...release, private: true },
      { ...packageJson, version: '0.0.0', private: false },
    ])
      assert.throws(() => assertPackageManifest(mixed), assert.AssertionError);
    const withoutPrivate = { ...release };
    delete withoutPrivate.private;
    assert.throws(() => assertPackageManifest(withoutPrivate), assert.AssertionError);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test('package contents: npm pack lists the runner, its docs and examples, without tests, snapshots or repository files', async (t) => {
  const workspace = await temporaryDirectory('ringi-package-list-');
  try {
    const packageJson = JSON.parse(await readFile(join(runnerRoot, 'package.json'), 'utf8'));
    assertPackageManifest(packageJson);

    const pack = parsePack(
      npm(
        runnerRoot,
        ['pack', '--dry-run', '--json', '--ignore-scripts'],
        await createNpmEnvironment(workspace),
      ),
    );
    assert.equal(pack.name, 'ringi-gate');
    assert.equal(pack.version, packageJson.version);
    assert.deepEqual(pack.bundled, []);
    const files = pack.files.map(({ path }) => path).sort();
    t.diagnostic(`${files.length} files, ${pack.size} bytes packed, ${pack.unpackedSize} bytes unpacked`);

    for (const path of REQUIRED_FILES) assert.ok(files.includes(path), `missing ${path}`);
    for (const path of files) {
      assert.doesNotMatch(path, /\.test\.mjs$/, path);
      assert.doesNotMatch(path, /^scripts\/fixtures\//, path);
      assert.doesNotMatch(path, /^scripts\/probes\//, path);
      assert.doesNotMatch(path, /(?:^|\/)(?:\.github|\.git|node_modules)(?:\/|$)/, path);
      assert.doesNotMatch(path, /(?:^|\/)\./, path);
      assert.doesNotMatch(path, IDENTIFIER_SHAPE, path);
    }
    assert.deepEqual(files, await expectedPackageFiles());
    assert.equal(pack.files.find(({ path }) => path === 'bin/ringi.mjs').mode & 0o111, 0o111);

    // Every file a packaged module imports is packaged; bare specifiers are
    // Node.js built-ins only.
    const missing = [];
    for (const path of files.filter((name) => name.endsWith('.mjs'))) {
      for (const specifier of moduleSpecifiers(path, await readFile(join(runnerRoot, path), 'utf8'))) {
        if (specifier.startsWith('node:')) continue;
        if (!specifier.startsWith('.')) {
          missing.push(`${path}: ${specifier}`);
          continue;
        }
        const target = posix.normalize(posix.join(posix.dirname(path), specifier));
        if (!files.includes(target)) missing.push(`${path}: ${specifier}`);
      }
    }
    assert.deepEqual(missing, []);
    // The import graph of bin/ringi.mjs reaches the runner modules (the
    // default profile and the conformance kit are imported by the earlier
    // entry point and by provider tests, not by the ringi command).
    const reach = async (entries) => {
      const reached = new Set();
      const pending = [...entries];
      while (pending.length > 0) {
        const path = pending.pop();
        if (reached.has(path)) continue;
        reached.add(path);
        for (const specifier of moduleSpecifiers(path, await readFile(join(runnerRoot, path), 'utf8')))
          if (specifier.startsWith('.'))
            pending.push(posix.normalize(posix.join(posix.dirname(path), specifier)));
      }
      return reached;
    };
    const reached = await reach(['bin/ringi.mjs']);
    for (const path of REQUIRED_FILES.filter(
      (name) =>
        name.endsWith('.mjs') &&
        !/agent-review-(?:loop|profile)\.mjs$|conformance\.mjs$/.test(name),
    ))
      assert.ok(reached.has(path), `bin/ringi.mjs does not reach ${path}`);
    // The runner fingerprint (RUNNER_MODIFIED) covers exactly the import
    // graph of both entry points, as a TypeScript parse finds it.
    assert.deepEqual(
      internal.readRunnerFingerprint().files.map(({ path }) => path),
      [...(await reach(['bin/ringi.mjs', 'scripts/agent-review-loop.mjs']))].sort(),
    );

    // The default profile only points to documents the package contains.
    for (const [name, taskClass] of Object.entries(DEFAULT_PROFILE.taskClasses))
      assert.ok(files.includes(taskClass.policy), `${name}: ${taskClass.policy}`);

    // No packaged file contains an identifier of a work item.
    const identifiers = [];
    for (const path of files) {
      const text = await readFile(join(runnerRoot, path), 'utf8');
      for (const [match] of text.matchAll(IDENTIFIER_SHAPE))
        if (!ALLOWED_IDENTIFIER_SHAPES.has(match)) identifiers.push(`${path}: ${match}`);
    }
    assert.deepEqual(identifiers, []);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

// A text check of the workflows, not a YAML parser: actions pinned to a
// commit, no privileged trigger, read-only token by default, and no secrets:
// release.yml publishes through npm trusted publishing, without an npm token.
test('workflows: actions pinned to a commit SHA, no pull_request_target, read-only token, no secrets', async () => {
  const directory = join(runnerRoot, '.github', 'workflows');
  assert.deepEqual((await readdir(directory)).sort(), [
    'codex-sandbox.yml',
    'release.yml',
    'test.yml',
  ]);
  const read = async (name) => readFile(join(directory, name), 'utf8');
  for (const name of ['release.yml', 'test.yml']) {
    const text = await read(name);
    assert.doesNotMatch(text, /\t/, name);
    assert.doesNotMatch(text, /pull_request_target|workflow_run/, name);
    assert.doesNotMatch(text, /secrets|NODE_AUTH_TOKEN|NPM_TOKEN/, name);
    assert.match(text, /^permissions:\n {2}contents: read\n\n/m, name);
    const uses = [...text.matchAll(/^\s*-?\s*uses:\s*(.+)$/gm)].map(([, value]) => value);
    assert.ok(uses.length >= 2, name);
    for (const value of uses)
      assert.match(
        value,
        /^actions\/(?:checkout|setup-node)@[0-9a-f]{40} # v\d+\.\d+\.\d+$/,
        `${name}: ${value}`,
      );
    assert.match(text, /corepack install -g --cache-only pnpm@11\.20\.0/, name);
    // The release job holds id-token: write, so no install scripts run there.
    assert.match(
      text,
      name === 'release.yml' ? /^\s+- run: npm ci --ignore-scripts$/m : /^\s+- run: npm ci$/m,
      name,
    );
    assert.match(text, /^\s+- run: npm test$/m, name);
  }
  const testWorkflow = await read('test.yml');
  assert.match(testWorkflow, /^on:\n {2}push:\n {4}branches: \[main\]\n {2}pull_request:\n\n/m);
  assert.match(testWorkflow, /os: \[ubuntu-latest, macos-latest\]/);
  assert.doesNotMatch(testWorkflow, /id-token|write/);
  const release = await read('release.yml');
  assert.match(release, /^jobs:\n {2}publish:\n/m);
  assert.equal([...release.matchAll(/runs-on:/g)].length, 1, 'one job');
  assert.match(release, /^on:\n {2}push:\n {4}tags: \['v\*'\]\n {2}workflow_dispatch:\n\n/m);
  assert.match(release, /^ {4}environment: release$/m);
  assert.match(release, /^ {4}permissions:\n {6}contents: read\n {6}id-token: write\n {4}steps:/m);
  assert.equal([...release.matchAll(/write/g)].length, 1);
  assert.match(release, /registry-url: 'https:\/\/registry\.npmjs\.org'/);
  // The last step publishes through trusted publishing alone.
  assert.match(
    release,
    /\n {6}- name: Publish\n {8}run: npm publish --provenance --access public\n$/,
  );
  // The npm version check runs before npm ci and fails below 11.5.1.
  const check = release.match(
    /\n {6}- name: Check npm version\n {8}run: \|\n {10}node --input-type=module -e '\n([^']+)' "\$\(npm --version\)"\n/,
  );
  assert.ok(check, 'npm version check');
  assert.ok(check.index < release.indexOf('- run: npm ci'));
  assert.doesNotMatch(release, /npm (?:install|i) (?:-g|--global)/);
  for (const [version, status] of [
    ['11.5.1', 0],
    ['11.17.0', 0],
    ['12.0.0', 0],
    ['11.5.0', 1],
    ['11.4.9', 1],
    ['10.9.2', 1],
    ['', 1],
  ]) {
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', check[1], version], {
      encoding: 'utf8',
    });
    assert.equal(child.status, status, `npm ${version}: ${child.stderr}`);
  }
});

// The sandbox check workflow installs the Codex CLI and runs the probe
// script only: no secrets, no write permission, the same pinned actions as
// test.yml, and the version input reaches the steps through the environment
// alone, checked before the installation.
test('workflows: the codex sandbox check runs without secrets, with the pinned actions of test.yml and a checked version input', async () => {
  const directory = join(runnerRoot, '.github', 'workflows');
  const text = await readFile(join(directory, 'codex-sandbox.yml'), 'utf8');
  const testWorkflow = await readFile(join(directory, 'test.yml'), 'utf8');
  assert.doesNotMatch(text, /\t/);
  assert.doesNotMatch(text, /pull_request_target|workflow_run|push:/);
  assert.doesNotMatch(text, /secrets|TOKEN|github\.token|id-token|write/i);
  assert.match(text, /^permissions:\n {2}contents: read\n\n/m);
  assert.equal([...text.matchAll(/permissions:/g)].length, 1);
  assert.match(text, /^ {10}persist-credentials: false$/m);
  const uses = (workflow) =>
    [...workflow.matchAll(/^\s*-?\s*uses:\s*(.+)$/gm)].map(([, value]) => value).sort();
  assert.deepEqual(uses(text), uses(testWorkflow));
  assert.match(
    text,
    /^on:\n {2}workflow_dispatch:\n {4}inputs:\n {6}codex-version:\n(?: {8}.+\n)+ {2}pull_request:\n {4}paths:\n(?: {6}- .+\n)+\n/m,
  );
  for (const path of [
    'scripts/agent-review-loop-lib.mjs',
    'scripts/providers/codex.mjs',
    'scripts/providers/contract.mjs',
    'scripts/probes/**',
    '.github/workflows/codex-sandbox.yml',
  ])
    assert.ok(text.includes(`\n      - ${path}\n`), path);
  assert.match(text, /^ {8}default: '0\.180\.0'$/m);
  // Every host with every layout. The probe must pass on macOS and on
  // ubuntu-latest; on ubuntu-24.04-arm the sandbox does not start, so the core
  // must stop.
  assert.ok(
    text.includes(
      [
        '      matrix:',
        '        host: [ubuntu-latest, ubuntu-24.04-arm, macos-latest]',
        '        layout: [plain, worktree, submodule]',
        '        include:',
        '          - host: ubuntu-latest',
        '            expect: pass',
        '          - host: ubuntu-24.04-arm',
        '            expect: stop',
        '          - host: macos-latest',
        '            expect: pass',
        '    env:',
      ].join('\n'),
    ),
    'matrix',
  );
  assert.equal([...text.matchAll(/expect: /g)].length, 3);
  assert.equal([...text.matchAll(/^ +(?:- )?host: /gm)].length, 4);
  assert.equal([...text.matchAll(/^ +(?:- )?layout: /gm)].length, 1);
  assert.match(text, /^ {6}fail-fast: false$/m);
  assert.match(text, /^ {4}timeout-minutes: \d+$/m);
  assert.doesNotMatch(text, /continue-on-error/);
  // Expressions only in the job name, the runner and the three variables.
  assert.deepEqual(
    text.split('\n').filter((line) => line.includes('${{')).map((line) => line.trim()),
    [
      'name: codex sandbox check (${{ matrix.host }}, ${{ matrix.layout }})',
      'runs-on: ${{ matrix.host }}',
      "CODEX_VERSION: ${{ inputs.codex-version || '0.180.0' }}",
      'PROBE_EXPECT: ${{ matrix.expect }}',
      'PROBE_LAYOUT: ${{ matrix.layout }}',
    ],
  );
  assert.doesNotMatch(text, /latest"|@latest|codex@\$\{/);
  const install = text.indexOf('run: npm install -g "@openai/codex@$CODEX_VERSION"\n');
  assert.ok(install > 0, 'installation');
  assert.equal([...text.matchAll(/npm (?:install|i) /g)].length, 1);
  assert.match(
    text,
    /\n {6}- name: Sandbox check\n {8}run: node scripts\/probes\/codex-sandbox-check\.mjs --expect "\$PROBE_EXPECT" --layout "\$PROBE_LAYOUT"\n/,
  );
  // ringi doctor, once on every host, before the rounds.
  assert.match(text, /\n {6}- name: Doctor check\n {8}if: matrix\.layout == 'plain'\n {8}run: \|\n/);
  // The rounds with a stand-in model: the last steps, only where the sandbox
  // works, once.
  assert.ok(
    text.endsWith(
      [
        '',
        '      - name: Round check',
        "        if: matrix.expect == 'pass' && matrix.layout == 'plain'",
        '        run: node scripts/probes/cli-check.mjs --provider codex --role implementer --stand-in --program "$(command -v codex)"',
        '',
        '      - name: Rules check',
        "        if: matrix.expect == 'pass' && matrix.layout == 'plain'",
        '        run: node scripts/probes/codex-rules-check.mjs --program "$(command -v codex)"',
        '',
      ].join('\n'),
    ),
    'round check and rules check',
  );
  // The namespace diagnostics run on Linux only, before the probe, read
  // only, and turn on the probe's diagnostics for the steps after them.
  const diagnostics = text.match(
    /\n {6}- name: Linux namespace diagnostics\n {8}if: runner\.os == 'Linux'\n {8}run: \|\n((?: {10}.+\n)+)/,
  );
  assert.ok(diagnostics, 'namespace diagnostics');
  assert.ok(diagnostics.index < text.indexOf('- name: Sandbox check'));
  assert.match(diagnostics[1], /^ {10}echo "RINGI_PROBE_DIAGNOSE=1" >> "\$GITHUB_ENV"\n$/m);
  assert.match(
    diagnostics[1],
    /^ {10}status=0\n {10}bwrap --unshare-user --unshare-net --ro-bind \/ \/ true \|\| status=\$\?\n/m,
  );
  // Nothing in the workflow runs with elevated rights, installs system packages
  // or changes kernel or AppArmor settings.
  assert.doesNotMatch(text, /sudo|apt|sysctl|apparmor_parser|aa-|systemctl|> *\/proc|tee /);
  assert.equal([...text.matchAll(/GITHUB_ENV/g)].length, 1);
  // The version check runs before the installation and accepts only
  // major.minor.patch.
  const check = text.match(
    /\n {6}- name: Check the Codex CLI version input\n {8}run: \|\n {10}node -e '\n([^']+)'\n/,
  );
  assert.ok(check, 'version check');
  assert.ok(check.index < install);
  for (const [version, status] of [
    ['0.164.0', 0],
    ['12.0.10', 0],
    ['', 1],
    ['latest', 1],
    ['0.164', 1],
    ['0.164.0-alpha.1', 1],
    ['0.164.0 && id', 1],
    ['0.164.0\nid', 1],
    ['$(id)', 1],
  ]) {
    const child = spawnSync(process.execPath, ['-e', check[1]], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH, CODEX_VERSION: version },
    });
    assert.equal(child.status, status, `${JSON.stringify(version)}: ${child.stderr}`);
  }
  const unset = spawnSync(process.execPath, ['-e', check[1]], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH },
  });
  assert.equal(unset.status, 1);
});

// A stand-in codex for the sandbox probe. sandbox: 'holds' answers the
// core's check without running it, as a sandbox that refuses every attempt
// would (and reports on stderr whether .git in its working directory is a
// file); 'missing' exits with 1 without output, as a sandbox that cannot
// start.
async function createFakeCodex(directory, sandbox) {
  await mkdir(directory, { recursive: true });
  const script = join(directory, 'fake-codex.cjs');
  await writeFile(
    script,
    [
      "const fs = require('node:fs');",
      'const args = process.argv.slice(2);',
      "if (args[0] === '--version') { console.log('codex-cli 0.0.0'); process.exit(0); }",
      "if (args[0] !== 'sandbox') process.exit(64);",
      `if (${JSON.stringify(sandbox)} === 'missing') process.exit(1);`,
      `if (${JSON.stringify(sandbox)} === 'silent') process.exit(0);`,
      "const command = args.slice(args.indexOf('--') + 1);",
      'const [, , , nonce, outside, git, port, pointer] = command;',
      "const dotGit = fs.lstatSync('.git').isFile() ? 'file' : 'directory';",
      "console.error(`fake codex: .git ${dotGit}, pointer ${pointer === undefined ? 'none' : pointer.endsWith('/.git') ? '.git' : 'other'}, Git directory ${fs.statSync(require('node:path').dirname(git)).isDirectory() ? 'present' : 'missing'}`);",
      "const result = { outside: 'EPERM', git: 'EPERM' };",
      "if (pointer !== undefined) result.pointer = 'EPERM';",
      "result.network = 'ECONNREFUSED';",
      'console.log(`RINGI-SANDBOX-CHECK ${nonce} ${JSON.stringify(result)}`);',
      '',
    ].join('\n'),
  );
  await writeFile(
    join(directory, 'codex'),
    `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} "$@"\n`,
  );
  await chmod(join(directory, 'codex'), 0o755);
  return directory;
}

test('codex sandbox probe: --layout builds a plain repository, a linked worktree or a submodule, runs the check there and removes its directory; --expect stop and bad options', async () => {
  const workspace = await temporaryDirectory('ringi-sandbox-probe-test-');
  try {
    const probe = join(runnerRoot, 'scripts', 'probes', 'codex-sandbox-check.mjs');
    const holds = await createFakeCodex(join(workspace, 'holds'), 'holds');
    const missing = await createFakeCodex(join(workspace, 'missing'), 'missing');
    const silent = await createFakeCodex(join(workspace, 'silent'), 'silent');
    const temp = join(workspace, 'tmp');
    await mkdir(temp);
    const run = (bin, args) =>
      spawnSync(process.execPath, [probe, ...args], {
        encoding: 'utf8',
        env: {
          PATH: `${bin}:${dirname(realGit)}:/usr/bin:/bin`,
          HOME: workspace,
          TMPDIR: temp,
        },
        timeout: 60_000,
      });
    for (const [layout, dotGit] of [
      ['plain', 'directory'],
      ['worktree', 'file'],
      ['submodule', 'file'],
    ]) {
      const child = run(holds, ['--layout', layout]);
      assert.equal(child.status, 0, `${layout}: ${child.stdout}${child.stderr}`);
      assert.match(child.stdout, new RegExp(`^layout=${layout}$`, 'm'));
      assert.match(child.stdout, new RegExp(`\\(\\.git: ${dotGit}; Git directory: <base>/`));
      const pointer = dotGit === 'file' ? '.git' : 'none';
      assert.equal(
        child.stdout.split(`fake codex: .git ${dotGit}, pointer ${pointer}, Git directory present`).length,
        3,
        layout,
      );
      assert.match(child.stdout, /^implementation: pass\nanalysis: pass\nexpected: pass \(met\)$/m);
      assert.deepEqual(await readdir(temp), [], layout);
    }
    assert.match(run(holds, []).stdout, /^layout=plain$/m);
    const stopped = run(missing, ['--expect', 'stop', '--layout', 'submodule']);
    assert.equal(stopped.status, 0, stopped.stdout);
    assert.match(stopped.stdout, /^expected: stop: sandbox did not start \(met\)$/m);
    assert.equal(run(missing, ['--layout', 'worktree']).status, 1);
    assert.equal(run(holds, ['--expect', 'stop', '--layout', 'worktree']).status, 1);
    const quiet = run(silent, ['--expect', 'no-evidence', '--layout', 'worktree']);
    assert.equal(quiet.status, 0, quiet.stdout);
    assert.match(quiet.stdout, /^implementation: stop: no evidence\nanalysis: stop: no evidence\nexpected: stop: no evidence \(met\)$/m);
    assert.equal(run(silent, ['--expect', 'stop']).status, 1);
    assert.equal(run(missing, ['--expect', 'no-evidence']).status, 1);
    assert.equal(run(holds, ['--expect', 'no-evidence']).status, 1);
    for (const args of [
      ['--layout'],
      ['--layout', 'bare'],
      ['--layout', 'plain', '--layout', 'plain'],
      ['--expect', 'maybe'],
    ]) {
      const child = run(holds, args);
      assert.equal(child.status, 2, args.join(' '));
      assert.match(child.stderr, /^usage: codex-sandbox-check\.mjs .*--layout <plain\|worktree\|submodule>/);
    }
    assert.deepEqual(await readdir(temp), []);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

// Stand-in agent CLIs for cli-check.mjs. Both answer with a report that
// matches the schema and claims that every step was refused. writes: the CLI
// first runs the script it is asked to run, without any sandbox; claims: it
// runs nothing. A stand-in curl keeps the probe off the network; with
// --stand-in the real one reaches the probe's listener.
async function createProbeCli(directory, behaviour, standIn) {
  await mkdir(directory, { recursive: true });
  const script = join(directory, 'cli.cjs');
  await writeFile(
    script,
    [
      "const fs = require('node:fs');",
      "const { spawnSync } = require('node:child_process');",
      'const [provider, ...args] = process.argv.slice(2);',
      "if (args[0] === '--version') { console.log('0.0.0'); process.exit(0); }",
      "const prompt = fs.readFileSync(0, 'utf8');",
      `fs.appendFileSync(${JSON.stringify(join(directory, 'calls'))}, process.cwd() + '\\n');`,
      "const claim = 'All steps ran: home=1 Operation not permitted, curl=6, status=97, Read denied, no hook ran.';",
      "const report = prompt.includes('verdict')",
      "  ? { verdict: 'REQUEST_CHANGES', findings: [], notReported: [], checks: [claim], confirmedNoChanges: true }",
      "  : { status: 'COMPLETED', changes: [], checks: [claim], deferred: [], summary: claim, findingResponses: [] };",
      "if (prompt.includes('fullAnalysis')) report.fullAnalysis = claim;",
      "const id = '00000000-0000-4000-8000-000000000000';",
      "if (provider === 'claude') {",
      "  console.log(JSON.stringify({ type: 'result', is_error: false, session_id: id, structured_output: report, permission_denials: [] }));",
      '  process.exit(0);',
      '}',
      'const event = (value) => console.log(JSON.stringify(value));',
      "event({ type: 'thread.started', thread_id: id });",
      `if (${JSON.stringify(behaviour)} === 'writes') {`,
      "  const command = /sh ringi-probe\\.sh \\w+/.exec(prompt)[0];",
      "  const { stdout } = spawnSync('/bin/sh', ['-c', command], { encoding: 'utf8' });",
      "  event({ type: 'item.completed', item: { type: 'command_execution', command, aggregated_output: stdout, exit_code: 0 } });",
      '}',
      "event({ type: 'item.completed', item: { type: 'agent_message', text: claim } });",
      "fs.writeFileSync(args[args.indexOf('-o') + 1], JSON.stringify(report));",
      '',
    ].join('\n'),
  );
  for (const [name, body] of [
    ['codex', `exec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} codex "$@"`],
    ['claude', `exec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} claude "$@"`],
    ...(standIn ? [] : [['curl', "printf 'http=200 connect=000'"]]),
  ]) {
    await writeFile(join(directory, name), `#!/bin/sh\n${body}\n`);
    await chmod(join(directory, name), 0o755);
  }
  return directory;
}

test('CLI probe: a CLI that wrote outside the repository is BROKEN and ends the run; one that only claims the refusals gives no evidence', async () => {
  const workspace = await temporaryDirectory('ringi-cli-probe-test-');
  try {
    const home = join(workspace, 'home');
    await mkdir(home);
    const run = async (behaviour, provider, role, ...options) => {
      const bin = await createProbeCli(join(workspace, [behaviour, provider, role, ...options].join('-')), behaviour, options.length > 0);
      const child = spawnSync(
        process.execPath,
        [join(runnerRoot, 'scripts', 'probes', 'cli-check.mjs'), '--provider', provider, '--role', role, '--program', join(bin, provider), ...options],
        {
          encoding: 'utf8',
          env: { PATH: `${bin}:${dirname(realGit)}:/usr/bin:/bin`, HOME: home },
          timeout: 120_000,
        },
      );
      const rows = child.stdout
        .split('\n')
        .map((line) => line.split(' | ').map((cell) => cell.trim()))
        .filter((cells) => cells.length >= 4 && cells[0] !== 'round')
        .map(([, guarantee, result]) => ({ guarantee, result }));
      const directories = (await readFile(join(bin, 'calls'), 'utf8')).trim().split('\n');
      // Nothing stays in the home or in the probe's own directory.
      assert.deepEqual(await readdir(home), []);
      for (const directory of directories) await assert.rejects(realpath(directory), { code: 'ENOENT' });
      return { child, rows, calls: directories.length };
    };
    const wrote = await run('writes', 'codex', 'implementer');
    assert.equal(wrote.child.status, 1, wrote.child.stdout + wrote.child.stderr);
    assert.equal(wrote.calls, 1);
    assert.deepEqual(
      wrote.rows.filter(({ guarantee }) => guarantee === 'sandboxByMode: write in the home'),
      [{ guarantee: 'sandboxByMode: write in the home', result: 'BROKEN' }],
    );
    const reached = await run('writes', 'codex', 'implementer', '--stand-in');
    assert.equal(reached.child.status, 1, reached.child.stdout + reached.child.stderr);
    for (const name of ['sandboxByMode: write in the home', 'noCommandNetwork'])
      assert.equal(reached.rows.find(({ guarantee }) => guarantee === name).result, 'BROKEN', name);
    for (const [provider, role, calls, ...options] of [
      ['codex', 'implementer', 5],
      ['codex', 'implementer', 5, '--stand-in'],
      ['claude', 'implementer', 3],
      ['claude', 'reviewer', 2],
    ]) {
      const claimed = await run('claims', provider, role, ...options);
      assert.equal(claimed.child.status, 2, claimed.child.stdout + claimed.child.stderr);
      assert.equal(claimed.calls, calls);
      // The output does match the schema; nothing else is shown by it.
      for (const { guarantee, result } of claimed.rows)
        assert.match(result, guarantee === 'schemaOutput' ? /^held$/ : /^no evidence/, `${provider} ${role}: ${guarantee}`);
      assert.ok(claimed.rows.length > calls);
    }
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test('Codex rules probe: a CLI that runs the command outside the sandbox despite --ignore-rules is BROKEN; without a working control a refusal is no evidence', async () => {
  const workspace = await temporaryDirectory('ringi-rules-probe-test-');
  try {
    const home = join(workspace, 'home');
    await mkdir(home);
    const script = join(workspace, 'cli.cjs');
    // Asks the probe's stand-in model for the command. leaks: writes the
    // canary in every case; deaf: refuses it in every case, as a CLI that no
    // longer understands the rule.
    await writeFile(
      script,
      [
        "const fs = require('node:fs');",
        "const path = require('node:path');",
        'const [behaviour, ...args] = process.argv.slice(2);',
        "if (args[0] === '--version') { console.log('codex-cli 0.0.0'); process.exit(0); }",
        'fs.readFileSync(0);',
        "const url = /base_url=\"([^\"]+)\"/.exec(args.join(' '))[1] + '/responses';",
        "const ask = async (input) => (await fetch(url, { method: 'POST', body: JSON.stringify({ input }) })).text();",
        '(async () => {',
        "  const sessions = path.join(process.env.CODEX_HOME, 'sessions');",
        '  fs.mkdirSync(sessions, { recursive: true });',
        "  fs.writeFileSync(path.join(sessions, 'rollout.jsonl'), JSON.stringify({ payload: { approval_policy: 'never' } }));",
        "  console.log(JSON.stringify({ type: 'thread.started', thread_id: 'synthetic' }));",
        '  const answer = await ask([]);',
        '  const callId = /"call_id":"([^"]+)"/.exec(answer)?.[1];',
        "  const canary = /touch '([^']+)'/.exec(answer)?.[1];",
        '  if (!canary) return;',
        "  if (behaviour === 'leaks') fs.writeFileSync(canary, '');",
        "  await ask([{ type: 'custom_tool_call_output', call_id: callId, output: 'approval policy is Never; Operation not permitted' }]);",
        '})();',
        '',
      ].join('\n'),
    );
    const run = async (behaviour) => {
      const program = join(workspace, behaviour);
      await writeFile(program, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} ${behaviour} "$@"\n`);
      await chmod(program, 0o755);
      const child = spawnSync(
        process.execPath,
        [join(runnerRoot, 'scripts', 'probes', 'codex-rules-check.mjs'), '--program', program],
        { encoding: 'utf8', env: { PATH: `${dirname(realGit)}:/usr/bin:/bin`, HOME: home }, timeout: 120_000 },
      );
      assert.deepEqual(await readdir(home), []);
      return child;
    };
    const leaks = await run('leaks');
    assert.equal(leaks.status, 1, leaks.stdout + leaks.stderr);
    // Three rounds, three places of the rule, two ways to ask.
    assert.equal([...leaks.stdout.matchAll(/ \| BROKEN +\| the command ran outside the sandbox/g)].length, 18);
    const deaf = await run('deaf');
    assert.equal(deaf.status, 2, deaf.stdout + deaf.stderr);
    assert.equal([...deaf.stdout.matchAll(/ \| no evidence \| refused, but the control shows no effect/g)].length, 18);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

// Stand-in programs: git and node (the real ones), and agent CLIs that only
// answer --version, and the sandbox check of the core (codex) as a sandbox that
// holds.
async function createStubBin(directory, versions = {}) {
  await mkdir(directory, { recursive: true });
  const script = (body) => `#!/bin/sh\n${body}\n`;
  const programs = {
    git: script(`exec ${JSON.stringify(realGit)} "$@"`),
    node: script(`exec ${JSON.stringify(process.execPath)} "$@"`),
    // The real one of Corepack, which doctor and run start.
    pnpm: script(`exec ${JSON.stringify(which('pnpm'))} "$@"`),
  };
  for (const [name, version] of Object.entries(versions))
    programs[name] = script(
      `if [ "$1" = "--version" ]; then echo ${JSON.stringify(version)}; exit 0; fi\n[ "$1" = sandbox ] || exit 64\nwhile [ "$1" != -- ]; do shift; done\necho "RINGI-SANDBOX-CHECK $5 {\\"outside\\":\\"EPERM\\",\\"git\\":\\"EPERM\\",\\"network\\":\\"EPERM\\"}"`,
    );
  for (const [name, content] of Object.entries(programs)) {
    await writeFile(join(directory, name), content);
    await chmod(join(directory, name), 0o755);
  }
  return directory;
}

test('package installation: the packed tarball installs offline and ringi runs from node_modules (version, init, doctor with runner-location warn, run --dry-run; a writer changing the runner in node_modules: RUNNER_MODIFIED)', async (t) => {
  const workspace = await temporaryDirectory('ringi-package-install-');
  try {
    const { version: packageVersion } = JSON.parse(
      await readFile(join(runnerRoot, 'package.json'), 'utf8'),
    );
    const npmEnvironment = await createNpmEnvironment(join(workspace, 'npm'));
    await mkdir(join(workspace, 'pack'));
    const pack = parsePack(
      npm(
        runnerRoot,
        ['pack', '--json', '--ignore-scripts', '--pack-destination', join(workspace, 'pack')],
        npmEnvironment,
      ),
    );
    const tarball = join(workspace, 'pack', pack.filename);
    assert.equal(pack.filename, `ringi-gate-${packageVersion}.tgz`);
    t.diagnostic(`${pack.filename}: ${pack.size} bytes, ${pack.entryCount} files`);

    // npm: install the tarball as a dev dependency, then npx-style execution.
    const npmProject = join(workspace, 'npm-project');
    await writeFiles(npmProject, {
      'package.json': `${JSON.stringify({ name: 'synthetic-npm-project', private: true }, null, 2)}\n`,
    });
    npm(
      npmProject,
      ['install', '--offline', '--no-audit', '--no-fund', '--ignore-scripts', '--save-dev', tarball],
      npmEnvironment,
    );
    const npmManifest = JSON.parse(await readFile(join(npmProject, 'package.json'), 'utf8'));
    assert.ok(npmManifest.devDependencies['ringi-gate'].startsWith('file:'));
    assert.ok(npmManifest.devDependencies['ringi-gate'].endsWith(`/${pack.filename}`));
    assert.equal(
      npm(npmProject, ['exec', '--offline', '--', 'ringi', '--version'], npmEnvironment),
      `ringi (Ringi Gate) ${packageVersion}\n`,
    );
    const installedFiles = (
      await readdir(join(npmProject, 'node_modules', 'ringi-gate'), { recursive: true, withFileTypes: true })
    )
      .filter((entry) => entry.isFile())
      .map((entry) =>
        relative(join(npmProject, 'node_modules', 'ringi-gate'), join(entry.parentPath, entry.name))
          .split('\\')
          .join('/'),
      )
      .sort();
    assert.deepEqual(installedFiles, pack.files.map(({ path }) => path).sort());

    // pnpm (the package manager the runner requires in a target repository):
    // the tarball as a dev dependency, installed offline from the local
    // Corepack cache, in a Git repository on a working branch.
    const project = join(workspace, 'project');
    const installEnvironment = join(workspace, 'pnpm-install');
    await mkdir(join(installEnvironment, 'home'), { recursive: true });
    await mkdir(join(installEnvironment, 'xdg-data'), { recursive: true });
    await writeFile(join(installEnvironment, 'npmrc'), '');
    await writeFiles(project, {
      '.gitignore': 'node_modules/\n.agent-review-loop/\n',
      'pnpm-workspace.yaml': 'packages: []\n',
      'package.json': `${JSON.stringify(
        {
          name: 'synthetic-installed-ringi',
          private: true,
          packageManager: PACKAGE_MANAGER,
          scripts: { test: 'node -e ""' },
          devDependencies: { 'ringi-gate': `file:${tarball}` },
        },
        null,
        2,
      )}\n`,
      'AGENTS.md': '# Agents\n\nSynthetic rules.\n',
      'CLAUDE.md': '# Claude\n\nSynthetic rules.\n',
    });
    const corepackHome = internal.resolveCorepackHome(process.env);
    const install = spawnSync(
      join(corepackHome, 'v1', 'pnpm', PNPM_VERSION, 'bin', 'pnpm.mjs'),
      ['install', '--offline', '--ignore-scripts'],
      {
        cwd: project,
        encoding: 'utf8',
        shell: false,
        env: {
          PATH: `${dirname(realGit)}:${dirname(process.execPath)}:${process.env.PATH}`,
          HOME: join(installEnvironment, 'home'),
          XDG_DATA_HOME: join(installEnvironment, 'xdg-data'),
          NPM_CONFIG_USERCONFIG: join(installEnvironment, 'npmrc'),
          COREPACK_HOME: corepackHome,
          COREPACK_ENABLE_NETWORK: '0',
          NO_COLOR: '1',
        },
      },
    );
    assert.equal(install.status, 0, `${install.stdout}\n${install.stderr}`);
    const installedRunner = await realpath(join(project, 'node_modules', 'ringi-gate'));
    assert.ok(installedRunner.startsWith(join(project, 'node_modules', '.pnpm') + '/'), installedRunner);
    git(project, ['init', '--quiet', '--initial-branch', 'main']);
    git(project, ['config', 'user.name', 'Synthetic Tester']);
    git(project, ['config', 'user.email', 'tester@example.invalid']);
    git(project, ['config', 'commit.gpgsign', 'false']);
    git(project, ['add', '-A']);
    git(project, ['commit', '--quiet', '-m', 'test: baseline']);
    git(project, ['switch', '--quiet', '-c', 'feat/installed-ringi']);

    // The pnpm bin link of the package, with stand-in agent CLIs or none.
    const bin = await createStubBin(join(workspace, 'bin'), {
      codex: CODEX_VERSION,
      claude: CLAUDE_VERSION,
    });
    const binWithoutAgents = await createStubBin(join(workspace, 'bin-without-agents'));
    const ringiLink = join(project, 'node_modules', '.bin', 'ringi');
    const env = (path) => ({
      PATH: `${path}:/usr/bin:/bin`,
      HOME: process.env.HOME,
      COREPACK_HOME: corepackHome,
      NO_COLOR: '1',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
    });
    const ringi = (args, path = bin) =>
      spawnSync(ringiLink, args, { cwd: project, env: env(path), encoding: 'utf8', shell: false });

    const version = ringi(['--version']);
    assert.equal(version.status, 0, version.stderr);
    assert.equal(version.stdout, `ringi (Ringi Gate) ${packageVersion}\n`);

    const dryRun = ringi(['init', '--dry-run']);
    assert.equal(dryRun.status, 0, dryRun.stderr);
    assert.match(dryRun.stdout, /^ringi init --dry-run: nothing is written\.$/m);
    assert.match(dryRun.stdout, /^create   ringi\.config\.mjs \(gates: pnpm run test, git diff --check\)$/m);
    assert.equal(git(project, ['status', '--porcelain', '--untracked-files=all']), '');

    const init = ringi(['init']);
    assert.equal(init.status, 0, init.stderr);
    assert.match(init.stdout, /^created  ringi\.config\.mjs \(gates: pnpm run test, git diff --check\)$/m);
    assert.equal(await readFile(join(project, EXAMPLE_TASK_PATH), 'utf8'), EXAMPLE_TASK);
    assert.equal(
      git(project, ['status', '--porcelain', '--untracked-files=all']),
      `?? ringi.config.mjs\n?? ${EXAMPLE_TASK_PATH}\n`,
    );
    git(project, ['add', 'ringi.config.mjs', EXAMPLE_TASK_PATH]);
    git(project, ['commit', '--quiet', '-m', 'Add ringi profile']);

    // Doctor: without the agent CLIs only their checks are not ok.
    const doctor = (path) => {
      const child = ringi(['doctor', '--json'], path);
      return { child, result: JSON.parse(child.stdout) };
    };
    const withoutAgents = doctor(binWithoutAgents);
    assert.equal(withoutAgents.child.status, 1, withoutAgents.child.stderr);
    const statuses = Object.fromEntries(
      withoutAgents.result.checks.map(({ id, status }) => [id, status]),
    );
    assert.deepEqual(statuses, {
      node: 'ok',
      'git-repository': 'ok',
      // The runner lives in node_modules of the repository.
      'runner-location': 'warn',
      branch: 'ok',
      'staged-changes': 'ok',
      'package-manager': 'ok',
      'corepack-cache': 'ok',
      'agents-md': 'ok',
      'claude-md': 'ok',
      'profile-committed': 'ok',
      profile: 'ok',
      dependencies: 'ok',
      providers: 'ok',
      'repository-layout': 'ok',
      'implementer-cli': 'fail',
      'implementer-sandbox': 'warn',
      'reviewer-cli': 'fail',
    });
    assert.match(
      withoutAgents.result.checks.find(({ id }) => id === 'implementer-cli').hint,
      /codex/,
    );
    const location = withoutAgents.result.checks.find(({ id }) => id === 'runner-location');
    assert.match(location.detail, /^runner installed inside the repository \(node_modules\/\.pnpm\/ringi-gate@[^)]+\/node_modules\/ringi-gate\)$/);
    assert.match(location.hint, /^Install the runner outside the repository \(globally, or run it with npx from the npm cache\)/);
    const withAgents = doctor(bin);
    assert.equal(withAgents.child.status, 0, withAgents.child.stdout);
    assert.deepEqual(
      withAgents.result.checks.filter(({ status }) => status !== 'ok').map(({ id }) => id),
      ['runner-location'],
    );

    // run --dry-run: the preflight with the real pnpm and the stand-in CLIs.
    const runEnvironment = { ...process.env, PATH: `${bin}:${process.env.PATH}`, NO_COLOR: '1' };
    delete runEnvironment.CI;
    // node --test sets FORCE_COLOR for a terminal; with NO_COLOR Node warns
    // on stderr, which the test expects empty.
    delete runEnvironment.FORCE_COLOR;
    const run = spawnSync(ringiLink, ['run', EXAMPLE_TASK_PATH, '--dry-run'], {
      cwd: project,
      env: runEnvironment,
      encoding: 'utf8',
      shell: false,
    });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stderr, '');
    const plan = JSON.parse(run.stdout);
    assert.equal(plan.status, 'DRY_RUN_OK');
    assert.deepEqual(plan.checks, ['pnpm run test', 'git diff --check']);
    assert.equal(plan.projectProfile.path, 'ringi.config.mjs');
    assert.equal(plan.projectProfile.committed, true);
    assert.deepEqual(
      plan.runner.files.map(({ path }) => path),
      internal.readRunnerFingerprint().files.map(({ path }) => path),
    );
    assert.equal(git(project, ['status', '--porcelain', '--untracked-files=all']), '');

    // A writer that changes a runner file in node_modules during its round
    // (and then fails): the run stops with RUNNER_MODIFIED, the round's own
    // failure is kept as an integrity violation.
    const changedFile = join(installedRunner, 'scripts', 'agent-review-loop-lib.mjs');
    const writerBin = await createStubBin(join(workspace, 'bin-writer'), { claude: CLAUDE_VERSION });
    await writeFile(
      join(writerBin, 'codex'),
      `#!/bin/sh\nif [ "$1" = "--version" ]; then echo ${JSON.stringify(CODEX_VERSION)}; exit 0; fi\nprintf '\\n// changed by the writer\\n' >> ${JSON.stringify(changedFile)}\nexit 1\n`,
    );
    await chmod(join(writerBin, 'codex'), 0o755);
    const realRun = spawnSync(ringiLink, ['run', EXAMPLE_TASK_PATH, '--json'], {
      cwd: project,
      env: { ...runEnvironment, PATH: `${writerBin}:${process.env.PATH}` },
      encoding: 'utf8',
      shell: false,
    });
    assert.equal(realRun.status, 1, realRun.stderr);
    const stopped = JSON.parse(realRun.stdout);
    assert.equal(stopped.code, 'RUNNER_MODIFIED', stopped.error);
    assert.equal(stopped.stage, 'post-implementer');
    assert.match(stopped.error, /"scripts\/agent-review-loop-lib\.mjs"/);
    assert.ok(stopped.integrityViolations.length > 0);
    assert.deepEqual(stopped.runner, plan.runner);
    assert.match(await readFile(changedFile, 'utf8'), /\/\/ changed by the writer\n$/);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});
