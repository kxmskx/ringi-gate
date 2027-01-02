import { execFile, spawn } from 'node:child_process';
import {
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
} from 'node:fs';
import * as nodeModule from 'node:module';
import { createServer } from 'node:net';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  chmod,
  copyFile,
  lstat,
  link,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  readlink,
  realpath,
  rename,
  rm,
  rmdir,
  stat,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { StringDecoder } from 'node:string_decoder';
import { isDeepStrictEqual, types } from 'node:util';
import { inflateSync } from 'node:zlib';
import {
  basename,
  delimiter,
  dirname,
  isAbsolute,
  join,
  normalize,
  posix,
  relative,
  resolve,
  sep,
} from 'node:path';
import {
  SOL_PHASE_OWNERSHIP_CONTRACT,
  buildClaudePrompt,
  buildCodexPrompt,
  fileNameLine,
} from './agent-review-prompts.mjs';
import {
  LEDGER_MAC,
  RUN_ID_PATTERN,
  createLedgerWriter,
  ledgerPath,
  readLedgerText,
  verifyResumableLedger,
  verifyRunLedgerFiles,
} from './agent-review-ledger.mjs';
import {
  DEFAULT_IMPLEMENTER,
  DEFAULT_REVIEW_PROFILE,
  DEFAULT_REVIEWER,
  REVIEW_PROFILES,
} from './agent-review-providers.mjs';
import claudeProvider from './providers/claude.mjs';
import codexProvider from './providers/codex.mjs';
import {
  ProviderContractError,
  copyProviderArgs,
  forbiddenArgument,
  isProbedVersion,
  isValidModelId,
  isValidSessionId,
  isValidatedProviderModule,
  roleRuleViolations,
  validateProviderModule,
} from './providers/contract.mjs';
import {
  DEFAULT_LOCALE,
  currentLocale,
  isLocale,
  msg,
  t,
  withLocale,
} from './messages/index.mjs';
import {
  correctionDelta,
  needsProof,
  proofReason,
  proveRegression,
} from './ringi-proof.mjs';

// Moved to the providers module; re-exported for compatibility.
export { DEFAULT_REVIEW_PROFILE, REVIEW_PROFILES };

// Presentation projections are deliberately smaller than validated agent reports.
// No free-form report text, tool arguments, output or reasoning crosses this API.
export const MAX_ACTIVITY_ITEMS = 6;
export const MAX_ACTIVITY_BYTES = 1536;
export const MAX_CODEX_ACTIVITY_LINE_BYTES = 64 * 1024;
const ACTIVITY_STATUSES = ['ACTIVE', 'PASS', 'FAIL'];
const ACTIVITY_TYPES = [
  'WORK',
  'COMMAND',
  'TEST',
  'FILE',
  'SEARCH',
  'TOOL',
  'SNAPSHOT',
  'REVIEW',
  'SUMMARY',
];
const AGENT_COMPLETIONS = [
  'COMPLETED',
  'NEEDS_HUMAN_DECISION',
  'NEEDS_PERMISSION',
  'BLOCKED',
];

export function normalizeActivityPath(value) {
  if (
    typeof value !== 'string' ||
    Buffer.byteLength(value) > 180 ||
    /[\x00-\x20\x7f-\x9f]/.test(value) ||
    !/^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/.test(value) ||
    value
      .split('/')
      .some(
        (part) =>
          part === '.' ||
          part === '..' ||
          part.length > 80 ||
          ['.git', '.agent-review-loop', 'node_modules'].includes(part) ||
          isSuspiciousSecretPath(part),
      ) ||
    !/\.(?:[cm]?[jt]sx?|md|json|ya?ml|css|scss|html|sql|prisma|txt|svg|toml)$/.test(
      value,
    ) ||
    redactSensitive(value) !== value
  )
    return null;
  return value;
}

export function normalizeActivityEntry(value, role) {
  if (!value || !['implementer', 'reviewer'].includes(role)) return null;
  const allowed =
    role === 'implementer'
      ? ['WORK', 'COMMAND', 'TEST', 'FILE', 'SEARCH', 'TOOL', 'SUMMARY']
      : ['SNAPSHOT', 'REVIEW', 'SUMMARY'];
  if (!ACTIVITY_TYPES.includes(value.type) || !allowed.includes(value.type))
    return null;
  if (value.type === 'SUMMARY') {
    if (role === 'implementer') {
      if (
        !AGENT_COMPLETIONS.includes(value.status) ||
        !Number.isSafeInteger(value.changes) ||
        value.changes < 0 ||
        value.changes > 100000
      )
        return null;
      return { type: 'SUMMARY', status: value.status, changes: value.changes };
    }
    if (
      !['APPROVE', 'REQUEST_CHANGES'].includes(value.status) ||
      !Number.isSafeInteger(value.checks) ||
      value.checks < 0 ||
      value.checks > 100000 ||
      !Array.isArray(value.findings) ||
      value.findings.length !== 4 ||
      !value.findings.every(
        (n) => Number.isSafeInteger(n) && n >= 0 && n <= 100000,
      )
    )
      return null;
    return {
      type: 'SUMMARY',
      status: value.status,
      checks: value.checks,
      findings: [...value.findings],
    };
  }
  if (!ACTIVITY_STATUSES.includes(value.status)) return null;
  if (value.type === 'FILE') {
    const path = normalizeActivityPath(value.path);
    if (!path || !['add', 'update', 'delete'].includes(value.operation))
      return null;
    return {
      type: 'FILE',
      status: value.status,
      operation: value.operation,
      path,
    };
  }
  return { type: value.type, status: value.status };
}

export function normalizeActivityFeed(value, role) {
  if (!Array.isArray(value)) return [];
  const entries = value
    .slice(-MAX_ACTIVITY_ITEMS)
    .map((entry) => normalizeActivityEntry(entry, role))
    .filter(Boolean);
  while (Buffer.byteLength(JSON.stringify(entries)) > MAX_ACTIVITY_BYTES)
    entries.shift();
  return entries;
}

// Incremental JSONL framing keeps at most one bounded line, drops oversized lines
// through LF, and never forwards raw chunks. A broken observer is presentation only.
export function createCodexActivityParser(onActivity = () => {}) {
  const storage = Buffer.alloc(MAX_CODEX_ACTIVITY_LINE_BYTES);
  let bytes = 0;
  let dropping = false;
  let ended = false;
  const emit = (entry) => {
    try {
      const safe = normalizeActivityEntry(entry, 'implementer');
      if (safe) onActivity(safe);
    } catch {
      /* Presentation cannot fail the process. */
    }
  };
  function line(buffer) {
    try {
      const event = JSON.parse(
        new TextDecoder('utf-8', { fatal: true }).decode(buffer),
      );
      if (!event || typeof event !== 'object') return;
      if (event.type === 'turn.started')
        emit({ type: 'WORK', status: 'ACTIVE' });
      else if (event.type === 'turn.completed')
        emit({ type: 'WORK', status: 'PASS' });
      else if (event.type === 'turn.failed')
        emit({ type: 'WORK', status: 'FAIL' });
      else if (['item.started', 'item.completed'].includes(event.type)) {
        const item = event.item;
        if (!item || typeof item !== 'object') return;
        const status =
          event.type === 'item.started'
            ? item.status === 'in_progress'
              ? 'ACTIVE'
              : null
            : item.status === 'completed'
              ? 'PASS'
              : item.status === 'failed'
                ? 'FAIL'
                : null;
        if (!status) return;
        if (item.type === 'command_execution') {
          // Exact allowlist only; never parse or display arbitrary shell text.
          const isTest = [
            'pnpm test',
            'pnpm test:integration',
            'npm test',
            'npm run test',
          ].includes(item.command);
          if (
            status === 'PASS' &&
            (!Number.isSafeInteger(item.exit_code) ||
              item.exit_code < 0 ||
              item.exit_code > 255)
          )
            return;
          const commandStatus =
            status === 'PASS' && item.exit_code !== 0 ? 'FAIL' : status;
          emit({ type: isTest ? 'TEST' : 'COMMAND', status: commandStatus });
        } else if (item.type === 'file_change' && Array.isArray(item.changes)) {
          for (const change of item.changes.slice(0, MAX_ACTIVITY_ITEMS))
            if (change)
              emit({
                type: 'FILE',
                status,
                operation: change.kind,
                path: change.path,
              });
        } else if (item.type === 'web_search') emit({ type: 'SEARCH', status });
        else if (item.type === 'mcp_tool_call') emit({ type: 'TOOL', status });
      }
    } catch {
      /* Malformed, unknown and unsafe events carry no observable fact. */
    }
  }
  return {
    push(chunk) {
      if (ended) return;
      try {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        let offset = 0;
        while (offset < buffer.length) {
          const newline = buffer.indexOf(10, offset);
          const end = newline === -1 ? buffer.length : newline;
          const size = end - offset;
          if (!dropping && bytes + size <= MAX_CODEX_ACTIVITY_LINE_BYTES) {
            if (size) buffer.copy(storage, bytes, offset, end);
            bytes += size;
          } else {
            dropping = true;
            bytes = 0;
          }
          if (newline === -1) break;
          if (!dropping) line(storage.subarray(0, bytes));
          bytes = 0;
          dropping = false;
          offset = newline + 1;
        }
      } catch {
        bytes = 0;
        dropping = true;
      }
    },
    end() {
      // An unterminated final line is not a complete event.
      ended = true;
      storage.fill(0);
      bytes = 0;
    },
  };
}

const MAX_TASK_BYTES = 256 * 1024;
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_SNAPSHOT_BYTES = 64 * 1024 * 1024;
const MAX_DIFF_BYTES = 16 * 1024 * 1024;
const MAX_GIT_PATH_LIST_BYTES = 4 * 1024 * 1024;
const MAX_GIT_SCALAR_BYTES = 64 * 1024;
const MAX_AGENT_STRUCTURED_BYTES = 4 * 1024 * 1024;
const MAX_ANALYSIS_ARTIFACT_BYTES = 512 * 1024;
const MAX_ANALYSIS_REVIEW_FILES = 32;
const MAX_ANALYSIS_REVIEW_FILES_BYTES = 32 * 1024 * 1024;
const MAX_COREPACK_CACHE_BYTES = 128 * 1024 * 1024;
const MAX_COREPACK_CACHE_ENTRIES = 5_000;
const MAX_DEPENDENCY_METADATA_FILE_BYTES = 4 * 1024 * 1024;
const MAX_DEPENDENCY_METADATA_TOTAL_BYTES = 8 * 1024 * 1024;
const MAX_DEPENDENCY_INPUT_TOTAL_BYTES = 16 * 1024 * 1024;
const MAX_PROCESS_LOG_BYTES = 128 * 1024;
const MAX_SAVED_LOG_BYTES = 16 * 1024;
const MAX_GATE_SUMMARY_BYTES = 2 * 1024;
// The output of a failed gate in the error of the run. The agent that corrects
// the change gets it from there: a failure of node --test with its stack is
// 1 to 2 KB, so several fit in the three quarters that the end gets.
const MAX_GATE_FAILURE_BYTES = 6_000;
const MAX_ERROR_BYTES = 7 * 1024;
const MAX_ROUNDS = 3;
const MAX_FINDING_RESPONSE_CHECK_CHARACTERS = 500;
const ANALYSIS_COMPLETENESS_SENTINEL = '<!-- SOL_FULL_ANALYSIS_COMPLETE -->';
const ANALYSIS_FINDING_FILE = 'analysis-artifact.md';
const ANALYSIS_TRUNCATION_PATTERNS = [
  /…\[(?:log|podsumowanie|wynik|analiza)[^\]]*obcięt[^\]]*\]…/iu,
  /…\[log pominięt[^\]]*\]…/iu,
  // The same runner markers in the 'en' locale.
  /…\[(?:log|summary)[^\]]*(?:truncated|omitted)[^\]]*\]…/iu,
  /…\[(?:truncated|output truncated)[^\]]*\]…/iu,
  /…\s*\d+\s+tokens?\s+truncated\s*…/iu,
  /\[(?:truncated|output truncated)\]/iu,
  /\bwarning:\s*truncated output\b/iu,
  /\btruncated output\s*\(original token count\b/iu,
  /\b(?:content|output|response)\s+(?:was\s+)?truncated\b/iu,
];
const FINDING_ID_PREFIX = 'finding-';
const FINDING_RESPONSE_FIELDS = [
  'findingId',
  'status',
  'analysis',
  'evidence',
  'fix',
  'regressionTest',
  'checks',
  'question',
];
const FINDING_RESPONSE_RESERVED_RESULT_FIELDS = [
  'status',
  'changes',
  'checks',
  'deferred',
  'summary',
  'findingResponses',
  'fullAnalysis',
  ...FINDING_RESPONSE_FIELDS,
];
const FINDING_RESPONSE_CHECK_FORBIDDEN_MARKERS = [
  'SOL_FULL_ANALYSIS_COMPLETE',
  'truncated',
  'obcięt',
  'ucięt',
  'log pominięt',
  'log omitted',
];
const FINDING_RESPONSE_CHECK_SCHEMA_PATTERN =
  '^[^\\s\\u0000-\\u001F\\u007F-\\u009F\\u2028\\u2029]([^\\u0000-\\u001F\\u007F-\\u009F\\u2028\\u2029]*[^\\s\\u0000-\\u001F\\u007F-\\u009F\\u2028\\u2029])?$';
const FINDING_RESPONSE_CHECK_SCHEMA_REGEX = new RegExp(
  FINDING_RESPONSE_CHECK_SCHEMA_PATTERN,
  'u',
);
const FINDING_RESPONSE_RESERVED_RESULT_FIELD_SET = new Set(
  FINDING_RESPONSE_RESERVED_RESULT_FIELDS.map((field) => field.toLowerCase()),
);
const MIN_ANALYSIS_ARTIFACT_FRAGMENT_CHARACTERS = 80;
const FINDING_SEVERITIES = ['BLOCKER', 'HIGH', 'MEDIUM', 'LOW'];
const UNRESOLVED_FINDING_SEVERITIES = new Set(FINDING_SEVERITIES);
const COREPACK_INTEGRITY_HEX_LENGTHS = new Map([
  ['sha1', 40],
  ['sha224', 56],
  ['sha256', 64],
  ['sha384', 96],
  ['sha512', 128],
]);
const SEMVER_NUMBER = '(?:0|[1-9]\\d*)';
const SEMVER_PRERELEASE_IDENTIFIER =
  '(?:0|[1-9]\\d*|\\d*[A-Za-z-][0-9A-Za-z-]*)';
const EXACT_SEMVER_PATTERN = new RegExp(
  `^${SEMVER_NUMBER}\\.${SEMVER_NUMBER}\\.${SEMVER_NUMBER}(?:-${SEMVER_PRERELEASE_IDENTIFIER}(?:\\.${SEMVER_PRERELEASE_IDENTIFIER})*)?$`,
);
const STATE_DIRECTORY = '.agent-review-loop';
const REQUIRED_DEPENDENCY_METADATA_PATHS = [
  'node_modules/.modules.yaml',
  'node_modules/.pnpm/lock.yaml',
];
const OPTIONAL_DEPENDENCY_METADATA_PATHS = [
  'node_modules/.pnpm-workspace-state-v1.json',
];
// npm projects: the state npm records of what it installed.
const NPM_INSTALLED_LOCK_PATH = 'node_modules/.package-lock.json';
const BLOCKED_PACKAGE_MANAGERS = [
  'npm',
  'npx',
  'yarn',
  'yarnpkg',
  'bun',
  'bunx',
];
// In an npm project the guard answers only the version of these.
const NPM_BLOCKED_PACKAGE_MANAGERS = [
  'corepack',
  'pnpm',
  'pnpx',
  ...BLOCKED_PACKAGE_MANAGERS.filter((name) => name !== 'npm'),
];
// Lockfiles of other package managers: with one of them and no packageManager
// field, package-lock.json alone does not make a project an npm project. One
// with pnpm-lock.yaml takes the pnpm path (readNpmProject).
const OTHER_LOCKFILES = ['yarn.lock', 'bun.lock', 'bun.lockb'];
// npm settings Ringi sets for every npm it starts. The environment wins over
// the .npmrc of the project, where each of these can make npm exit 0 without
// running the script or run another one: if-present (missing script), usage
// (prints the help), workspaces and global. 'null' is npm's own default of
// workspaces; 'false' would refuse --workspace. Lower case, as npm passes its
// settings to nested calls, so that there is only one spelling. Not here:
// workspace, which cannot be set back to its default (assertNpmSettings
// refuses it), and ignore-scripts, which may protect the project from install
// scripts and stays as the project sets it (assertNpmScripts).
const NPM_ENVIRONMENT = Object.freeze({
  npm_config_if_present: 'false',
  npm_config_usage: 'false',
  npm_config_workspaces: 'null',
  npm_config_global: 'false',
  npm_config_location: 'user',
  npm_config_update_notifier: 'false',
});
// The same for pnpm, where the environment wins over pnpm-workspace.yaml:
// verifyDepsBeforeRun (would install), filter (narrows a nested pnpm -r run),
// filterProd and workspaceRoot (add packages to --filter, so that a gate
// passes with the script of another one). Not here: enablePrePostScripts, so
// that Ringi runs no script that the project turned off, and failIfNoMatch,
// which would also stop a nested --filter that rightly matches nothing
// (assertPnpmGates looks for the package instead).
const PNPM_ENVIRONMENT = Object.freeze({
  PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN: 'false',
  PNPM_CONFIG_FILTER: '[]',
  PNPM_CONFIG_FILTER_PROD: '[]',
  PNPM_CONFIG_WORKSPACE_ROOT: 'false',
});
// Settings of pnpm-workspace.yaml that pnpm reads from no environment variable
// (dir: only as one path for every nested call too). ifPresent passes without
// the script, dir runs the one of another package, resumeFrom leaves out
// packages, recursive can run nothing for a gate without --filter.
const PNPM_REFUSED_SETTINGS = ['ifPresent', 'dir', 'resumeFrom', 'recursive'];
// The oldest pnpm that Ringi starts gates with. pnpm 10 also takes these
// settings from every .npmrc, also below the root, reads none of the variables
// above and lets pnpm-workspace.yaml win over the ones it reads. 11.3.0 is the
// first version with --trust-lockfile (verifyInstalledDependencyState).
const MINIMUM_PNPM_VERSION = '11.3.0';
const NPM_LS_ARGS = Object.freeze([
  'ls',
  '--all',
  '--offline',
  '--depth=Infinity',
  '--include=dev',
  '--include=optional',
  '--include=peer',
  '--link=false',
  '--package-lock-only=false',
  '--install-strategy=hoisted',
  '--long=false',
]);
const NPM_CI_ARGS = Object.freeze([
  'ci',
  '--dry-run',
  '--offline',
  '--ignore-scripts',
]);
// The dependency fields of a manifest that package-lock.json repeats for the
// root and for every workspace.
const NPM_DEPENDENCY_FIELDS = [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
  'peerDependenciesMeta',
];
const PNPM_INSTALL_COMMAND = 'pnpm install --frozen-lockfile';
const NPM_INSTALL_COMMAND = 'npm ci';
// What writes a missing lockfile, also when the project's settings turn it off.
const PNPM_LOCK_COMMAND = 'pnpm install --lockfile';
const NPM_LOCK_COMMAND = 'npm install --package-lock';
const MANIFEST_NAMES = ['package.json', 'package.yaml', 'package.json5'];
const DEPENDENCY_INPUT_NAMES = new Set([
  ...MANIFEST_NAMES,
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  '.npmrc',
  '.pnpmfile.cjs',
  '.pnpmfile.mjs',
  'package-lock.json',
  'npm-shrinkwrap.json',
  'yarn.lock',
  '.yarnrc',
  '.yarnrc.yml',
  '.pnp.cjs',
  '.pnp.loader.mjs',
  'bun.lock',
  'bun.lockb',
  'bunfig.toml',
]);
// How many changed dependency inputs the message of the stop names.
const MAX_LISTED_INPUTS = 3;
const ISOLATED_NPMRC = '';
const WORKING_BRANCHES_BLOCKED = new Set(['main', 'master']);
const SNAPSHOT_EXCLUDED_SEGMENTS = new Set([
  STATE_DIRECTORY,
  'node_modules',
  '.pnpm-store',
  '.next',
  'dist',
  'coverage',
  '.turbo',
  '.cache',
  'tmp',
  'playwright-report',
  'test-results',
]);
// The core's own context directory in a review snapshot. It is reserved: a
// working-tree path with this segment stops the run before any snapshot.
const REVIEW_CONTEXT_DIRECTORY = '.review-context';
// Task sections come from the profile's taskSchema. The core reads three of
// them (task class, required checks, review files); a schema declares each
// under its Polish or English canonical name. When a schema declares both,
// the Polish one is the section the core reads, as before the English names.
const TASK_SCHEMA_ROLES = Object.freeze({
  taskClass: Object.freeze(['klasa zadania', 'task class']),
  requiredChecks: Object.freeze(['wymagane kontrole', 'required checks']),
  reviewFiles: Object.freeze(['pliki review', 'review files']),
});

// The names of the sections the core reads, in the given schema; undefined
// for a role the schema does not declare (an invalid schema).
function taskSchemaRoles({ requiredSections, optionalSections }) {
  const declared = new Set([...requiredSections, ...optionalSections]);
  return Object.fromEntries(
    Object.entries(TASK_SCHEMA_ROLES).map(([role, names]) => [
      role,
      names.find((name) => declared.has(name)),
    ]),
  );
}

// Default schemas, one per locale: the same sections with the canonical names
// in the language of the profile and the names of the other language (and
// "deferred") as aliases, so a task file in either language parses with both.
// Names are kept in normalized heading form (see normalizeHeading).
// Resolved forms of the default en schema. Its names were aliases before
// they became canonical, so a repeated heading stays an error there.
const STRICT_DUPLICATE_TASK_SCHEMAS = new WeakSet();

const DEFAULT_TASK_SCHEMAS = Object.freeze({
  en: Object.freeze({
    version: 1,
    requiredSections: Object.freeze([
      'goal',
      'scope',
      'acceptance criteria',
      'required checks',
      'constraints',
      'deferred items',
    ]),
    optionalSections: Object.freeze([
      'task class',
      'starting files',
      'allowed change area',
      'review files',
    ]),
    aliases: Object.freeze({
      cel: 'goal',
      zakres: 'scope',
      'kryteria akceptacji': 'acceptance criteria',
      'wymagane kontrole': 'required checks',
      ograniczenia: 'constraints',
      deferred: 'deferred items',
      'elementy odłożone': 'deferred items',
      'klasa zadania': 'task class',
      'pliki startowe': 'starting files',
      'dozwolony obszar zmian': 'allowed change area',
      'pliki review': 'review files',
    }),
  }),
  pl: Object.freeze({
    version: 1,
    requiredSections: Object.freeze([
      'cel',
      'zakres',
      'kryteria akceptacji',
      'wymagane kontrole',
      'ograniczenia',
      'elementy odłożone',
    ]),
    optionalSections: Object.freeze([
      'klasa zadania',
      'pliki startowe',
      'dozwolony obszar zmian',
      'pliki review',
    ]),
    aliases: Object.freeze({
      goal: 'cel',
      scope: 'zakres',
      'acceptance criteria': 'kryteria akceptacji',
      'required checks': 'wymagane kontrole',
      constraints: 'ograniczenia',
      deferred: 'elementy odłożone',
      'deferred items': 'elementy odłożone',
      'task class': 'klasa zadania',
      'starting files': 'pliki startowe',
      'allowed change area': 'dozwolony obszar zmian',
      'review files': 'pliki review',
    }),
  }),
});
const TASK_SCHEMA_KEYS = new Set([
  'version',
  'requiredSections',
  'optionalSections',
  'aliases',
]);
const MAX_TASK_SCHEMA_VERSION = 1_000_000;
const MAX_TASK_SECTION_NAME_LENGTH = 100;
const MAX_TASK_SCHEMA_ALIASES = 256;
const READ_ONLY_GIT_SUBCOMMANDS = new Set([
  'blame',
  'cat-file',
  'check-attr',
  'check-ignore',
  'describe',
  'diff',
  'for-each-ref',
  'grep',
  'log',
  'ls-files',
  'ls-tree',
  'merge-base',
  'name-rev',
  'rev-list',
  'rev-parse',
  'show',
  'show-ref',
  'status',
]);

// The gate registry (checks, default sets, nested invocations, path rules)
// comes from the runner profile. The core accepts only programs it can guard.
const CHECK_PROGRAMS = new Set(['pnpm', 'npm', 'git']);
// The only non-script pnpm or npm argv the guard passes through unchanged.
const PNPM_VERSION_ARGV = new Set(['--version', '-v']);
// pnpm argv in checks and nestedInvocations has one of the shapes [script],
// ['run', script], ['--filter', package, script] or
// ['--filter', package, 'run', script]. No other options are accepted.
// Whatever shape the profile uses, runChecks and the pnpm guard execute the
// explicit form [--filter package] run script (pnpmRunArgv): `pnpm run` only
// runs a package script and never falls back to a built-in command or to
// `exec` of a binary with the same name.
// A script name is a letter or digit followed by letters, digits, ':', '.',
// '_' or '-'. As an extra profile check, the name must not be a pnpm
// built-in command (or alias, or a command pnpm forwards to npm); the list
// depends on the pnpm version, so the run form above is what is relied on.
// 'test' stays allowed: pnpm runs it as the package script.
// npm argv has one of the shapes ['test'], ['run', script] or
// ['run', script, '--workspace', package], with the same names, and always
// runs in the 'run' form (npmRunArgv). The built-in names matter here too:
// npm run env, start and restart do something without such a script.
const PNPM_SCRIPT_NAME = /^[A-Za-z0-9][A-Za-z0-9:._-]*$/;
// npm package name, optionally scoped, lowercase. No '/' outside the scope
// and no '..', so paths and pnpm selectors (globs, '...', '^', '{dir}',
// '[ref]', '!') never match.
const PNPM_PACKAGE_NAME =
  /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const PNPM_BUILTIN_COMMANDS = new Set([
  'access',
  'add',
  'adduser',
  'approve-builds',
  'audit',
  'bin',
  'bugs',
  'c',
  'cache',
  'cat-file',
  'cat-index',
  'catalog',
  'ci',
  'clean',
  'completion',
  'config',
  'create',
  'dedupe',
  'deploy',
  'deprecate',
  'dislink',
  'dist-tag',
  'dlx',
  'docs',
  'doctor',
  'edit',
  'env',
  'exec',
  'fetch',
  'find-hash',
  'get',
  'help',
  'i',
  'ignored-builds',
  'import',
  'info',
  'init',
  'install',
  'install-completion',
  'install-test',
  'it',
  'la',
  'licenses',
  'link',
  'list',
  'll',
  'ln',
  'login',
  'logout',
  'ls',
  'm',
  'multi',
  'outdated',
  'owner',
  'pack',
  'patch',
  'patch-commit',
  'patch-remove',
  'ping',
  'pkg',
  'prefix',
  'profile',
  'prune',
  'publish',
  'rb',
  'rebuild',
  'recursive',
  'remove',
  'repo',
  'restart',
  'rm',
  'root',
  'run',
  'run-script',
  'runtime',
  's',
  'sbom',
  'se',
  'search',
  'self-update',
  'server',
  'set',
  'set-script',
  'setup',
  'show',
  'star',
  'stars',
  'start',
  'store',
  't',
  'team',
  'token',
  'tst',
  'un',
  'uni',
  'uninstall',
  'unlink',
  'unpublish',
  'unstar',
  'up',
  'update',
  'upgrade',
  'v',
  'version',
  'view',
  'whoami',
  'why',
  'with',
  'x',
  'xmas',
]);
// git checks are read-only gates: only `git diff --check`, optionally on the
// index (--cached or its alias --staged) and with external diff drivers and
// textconv filters explicitly disabled. Every other option, global option
// (-c, --git-dir, --work-tree, --exec-path) or positional argument is
// rejected, including writers and program launchers such as --output,
// -O/--open-files-in-pager, --ext-diff and --textconv.
const GIT_CHECK_SUBCOMMAND = 'diff';
const GIT_CHECK_REQUIRED_OPTION = '--check';
const GIT_CHECK_OPTIONS = new Set([
  '--check',
  '--cached',
  '--staged',
  '--no-ext-diff',
  '--no-textconv',
]);
// Required gate rule codes live in their own namespace: no core stop code
// ends with _GATE, so a profile cannot reuse a core code.
const REQUIRED_GATE_RULE_CODE = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*_GATE$/;
const CHECK_DEFINITION_KEYS = new Set([
  'program',
  'args',
  'timeoutMs',
  'nestedInvocations',
  'passDockerHost',
  'unsetCiOnDarwin',
]);
const REQUIRED_GATE_RULE_KEYS = new Set([
  'check',
  'prefixes',
  'paths',
  'code',
  'message',
]);
const MAX_PROFILE_CHECKS = 64;
const MAX_PROFILE_LIST_ITEMS = 64;
const MIN_CHECK_TIMEOUT_MS = 1_000;
const MAX_CHECK_TIMEOUT_MS = 4 * 60 * 60_000;
// Task classes come from the profile's taskClasses. The core keeps the
// invariants: a task without a class section uses DEFAULT_TASK_CLASS, which
// every profile must declare as the full track (review, base checks, no docs
// rule); analysis mode accepts no other class; a class may skip independent
// review only with docsOnly, i.e. when the docs candidate rule applies.
const DEFAULT_TASK_CLASS = 'implementation';
const TASK_CLASS_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_TASK_CLASS_NAME_LENGTH = 64;
const MAX_TASK_CLASS_TEXT_LENGTH = 500;
const TASK_CLASS_KEYS = new Set([
  'independentReviewRequired',
  'checkSet',
  'docsOnly',
  'reason',
  'remainingAssurance',
  'policy',
]);
// Built-in default: the classes used so far, with their texts in the locale
// of the profile. It names no policy document; a profile points to its own
// (see scripts/agent-review-profile.mjs).
function defaultTaskClasses(locale) {
  const docsTaskClass = (independentReviewRequired) =>
    Object.freeze({
      independentReviewRequired,
      checkSet: 'docs',
      docsOnly: true,
      reason: t(
        locale,
        independentReviewRequired
          ? 'taskClass.reviewRequiredReason'
          : 'taskClass.docsReason',
      ),
      remainingAssurance: t(
        locale,
        independentReviewRequired
          ? 'taskClass.reviewRequiredAssurance'
          : 'taskClass.docsAssurance',
      ),
    });
  const fullTaskClass = Object.freeze({
    independentReviewRequired: true,
    checkSet: 'base',
    docsOnly: false,
    reason: t(locale, 'taskClass.reviewRequiredReason'),
    remainingAssurance: t(locale, 'taskClass.reviewRequiredAssurance'),
  });
  return Object.freeze({
    'docs-minor': docsTaskClass(false),
    'docs-descriptive': docsTaskClass(false),
    'docs-contract': docsTaskClass(true),
    [DEFAULT_TASK_CLASS]: fullTaskClass,
    critical: fullTaskClass,
  });
}
const DEFAULT_TASK_CLASSES = defaultTaskClasses(DEFAULT_LOCALE);
// Names of the built-in default classes; a profile may declare others.
export const TASK_CLASSES = Object.freeze(Object.keys(DEFAULT_TASK_CLASSES));

// Docs candidate rule. Exclusions match whole path segments: names compare
// ASCII letters case-insensitively, segments compare in lower case; excluded
// prefixes compare ASCII letters case-insensitively from the path start.
// The base exclusions below apply to every profile; a profile may add more.
const BASE_DOCS_EXCLUDED_NAMES = Object.freeze(['AGENTS.md', 'CLAUDE.md']);
const BASE_DOCS_EXCLUDED_SEGMENTS = Object.freeze([
  '.git',
  '.agents',
  '.claude',
  '.codex',
  'skills',
]);
// Extensions a docs candidate may have, whatever the profile allows. No
// .txt: build and dependency inputs (requirements.txt, CMakeLists.txt) use
// it, so a profile listing it is rejected.
const DOCS_CANDIDATE_EXTENSIONS = new Set([
  '.md',
  '.markdown',
  '.rst',
  '.adoc',
]);
const DOCS_CANDIDATE_POLICY_KEYS = new Set([
  'allowedPaths',
  'allowedPrefixes',
  'allowedExtensions',
  'excludedNames',
  'excludedSegments',
  'excludedPrefixes',
]);
const DEFAULT_DOCS_CANDIDATE_POLICY = Object.freeze({
  allowedPaths: Object.freeze(['README.md']),
  allowedPrefixes: Object.freeze(['docs/']),
  allowedExtensions: Object.freeze(['.md']),
  excludedNames: Object.freeze([
    ...BASE_DOCS_EXCLUDED_NAMES,
    'SECURITY.md',
    'SKILL.md',
  ]),
  excludedSegments: BASE_DOCS_EXCLUDED_SEGMENTS,
  excludedPrefixes: Object.freeze([
    'docs/development/agent-',
    'docs/development/frontend-agent-skills.md',
  ]),
});

// Lower-cases A-Z only, like a case-insensitive non-Unicode RegExp.
function asciiLowerCase(value) {
  return value.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
}

// True if a non-ASCII character maps to an ASCII letter under Unicode case
// mapping (U+017F long s, U+212A Kelvin sign, U+0130, U+0131, ligatures
// such as U+FB01). Exclusions fold
// ASCII letters only, while case-insensitive file systems may fold these to
// an excluded ASCII name, so a docs candidate never contains them.
function hasAsciiFoldingCharacter(value) {
  for (const character of value) {
    if (character.charCodeAt(0) < 0x80) continue;
    // Two steps as well: U+1E9E lowercases to U+00DF, which uppercases to SS.
    const upper = character.toUpperCase();
    const lower = character.toLowerCase();
    if (/[A-Za-z]/.test(upper + lower + lower.toUpperCase() + upper.toLowerCase()))
      return true;
  }
  return false;
}

function taskQualityPolicy(profile, taskClass, taskMode) {
  const definition = profile.taskClasses[taskClass];
  const docs = taskMode === 'implementation' && definition.docsOnly === true;
  // Without the docs rule independent review is always required.
  const required = !docs || definition.independentReviewRequired !== false;
  return {
    taskClass,
    docs,
    independentReviewRequired: required,
    reason: definition.reason,
    policy: definition.policy ?? null,
    remainingAssurance: definition.remainingAssurance,
  };
}

function skippedReviewAudit(quality) {
  return {
    status: 'NOT_REQUIRED',
    reason: quality.reason,
    policy: quality.policy,
    attemptCount: 0,
    runs: [],
    remainingAssurance: quality.remainingAssurance,
  };
}

export const TASK_MODES = Object.freeze(['implementation', 'analysis']);
export const DEFAULT_TASK_MODE = 'implementation';
// Profile sections implementer and reviewer (see agent-review-providers.mjs).
const IMPLEMENTER_KEYS = new Set([
  'provider',
  'model',
  'effort',
  'allowedEfforts',
]);
const REVIEWER_KEYS = new Set([
  'provider',
  'profiles',
  'defaultProfile',
  'fallbackProfile',
]);
const REVIEW_ATTEMPT_KEYS = new Set(['model', 'effort']);
const REVIEW_PROFILE_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
// Reported as the review profile of a run with an unknown profile name.
const INVALID_REVIEW_PROFILE_NAME = 'invalid';
const MAX_REVIEW_PROFILE_NAME_LENGTH = 64;
// The fallback profile has the planned attempt and one fallback attempt;
// every other profile has a single attempt.
const FALLBACK_PROFILE_ATTEMPTS = 2;
// Review lanes (reviewLanes): 1 to 4 lanes, each a reviewer of its own on
// the same snapshot. The focus is a short phrase appended to the fixed
// reviewer prompt: one line of Latin letters A-Z, digits, spaces and plain
// punctuation, no markup, quotes or brackets other than parentheses, and
// no stem of a word of the result contract or of format instructions
// anywhere in a word. This guards against mistakes in a trusted profile;
// it is not a barrier against prompt injection.
const REVIEW_LANE_KEYS = new Set(['id', 'focus', 'profile', 'paths']);
const MAX_REVIEW_LANES = 4;
const REVIEW_LANE_ID = /^[a-z][a-z0-9-]{0,31}$/;
const MAX_REVIEW_LANE_FOCUS_LENGTH = 200;
const REVIEW_LANE_FOCUS = /^[A-Za-z0-9](?:[A-Za-z0-9 ,.;:()/-]*[A-Za-z0-9.)])?$/;
const REVIEW_LANE_FOCUS_RESERVED =
  /json|schema|verdict|approv|severit|finding|check|confirmednochanges|format|prompt|instruct|ignor|overrid/i;

function isReviewLaneFocus(value) {
  return (
    typeof value === 'string' &&
    value.length <= MAX_REVIEW_LANE_FOCUS_LENGTH &&
    value === value.normalize('NFC') &&
    REVIEW_LANE_FOCUS.test(value) &&
    !value.includes('  ') &&
    !REVIEW_LANE_FOCUS_RESERVED.test(value)
  );
}

// Project guidance (prompts): optional text of the profile per role,
// prompts.implementer.guidance and prompts.reviewer.guidance. Any other key,
// of prompts or of a role, is reserved for later options. The text is a
// string of the profile only, never a path, a variable or anything of the
// working tree: 1 to 4000 characters (JavaScript length), well-formed
// Unicode, not only white space, and no control character (C0, DEL or C1,
// U+0085 among them) but a line feed, no U+2028 or U+2029. The prompt gets it
// in a section of its own (agent-review-prompts.mjs); the report and the
// ledger only its SHA-256 (promptGuidance). Trusted configuration, not a
// barrier against prompt injection.
const PROMPTS_KEYS = new Set(['implementer', 'reviewer']);
const PROMPT_ROLE_KEYS = new Set(['guidance']);
const MAX_PROMPT_GUIDANCE_LENGTH = 4_000;
// \p{Zl} is U+2028 and \p{Zp} U+2029.
const PROMPT_GUIDANCE_REFUSED = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\p{Zl}\p{Zp}]/u;

function isPromptGuidance(value) {
  return (
    typeof value === 'string' &&
    value.length <= MAX_PROMPT_GUIDANCE_LENGTH &&
    value.trim().length > 0 &&
    value.isWellFormed() &&
    !PROMPT_GUIDANCE_REFUSED.test(value)
  );
}

// The paths of a review lane (its context package): 1 to 32 relative POSIX
// paths, each a directory prefix (ending with /) or an exact file path,
// compared by normalized segments and case-sensitively. There is no glob
// dialect: * ? [ { are refused, as are an absolute path, a '..' segment, a
// backslash, a control character (C0, DEL or C1), an entry that is empty
// after normalization and a duplicate. Returns the normalized frozen list, or
// undefined for an invalid value.
const MAX_REVIEW_LANE_PATHS = 32;
const MAX_REVIEW_LANE_PATH_LENGTH = 4_096;
// At most this many uncovered files are named in the stop message.
const MAX_UNCOVERED_FILES_LISTED = 20;
const REVIEW_LANE_PATH_REFUSED = /[*?[{\\\u0000-\u001f\u007f-\u009f]/;

// Routing (routing.rules): optional rules, each named after a task class
// (the class's rule) or an escalation rule (only a target). A rule only picks
// what the profile already allows (an implementer effort of allowedEfforts,
// a review profile, review lanes of the profile, checks added to the class's
// set) and has a reason. Its escalate entries name another rule that applies
// to the gates and the review when the candidate touches one of their paths
// (the paths of review lanes, same validator); the strictest matching
// target applies and the routing only moves up, the target's own escalate
// is never followed, and every target may only tighten.
const ROUTING_RULE_KEYS = new Set([
  'implementerEffort',
  'reviewProfile',
  'reviewLanes',
  'addChecks',
  'reason',
  'escalate',
]);
const ROUTING_ESCALATION_KEYS = new Set(['paths', 'to']);
// routing.rules is the only key; others are reserved for later options.
const ROUTING_KEYS = new Set(['rules']);
const MAX_ROUTING_ESCALATIONS = 16;
const MAX_ROUTING_REASON_LENGTH = 500;
const ROUTING_ALL_LANES = 'all';

// CI (ci, read by ringi ci): docsPaths, lanes and the optional review are
// its only keys; others are reserved for later options. lanes and
// review.profiles have exactly the docs and the full lane. review has no
// cost limit: the cost is only shown (usage), and the key stays reserved.
const CI_KEYS = new Set(['docsPaths', 'lanes', 'review']);
const CI_LANE_KEYS = new Set(['docs', 'full']);
const CI_REVIEW_KEYS = new Set([
  'profiles',
  'maxAttempts',
  'timeoutMinutes',
  'credentials',
]);
const MAX_CI_REVIEW_ATTEMPTS = 10;
const MAX_CI_REVIEW_TIMEOUT_MINUTES = 360;
const MAX_CI_REVIEW_CREDENTIALS = 4;
// The names of the environment variables that carry the reviewer CLI's
// credentials in CI: an API key or a token, never a variable that changes
// how a program runs (PATH, NODE_OPTIONS, LD_PRELOAD, GIT_*) and never a
// variable of the CI runner, Git, Node.js or a package manager.
const CI_REVIEW_CREDENTIAL_NAME =
  /^(?!(?:GITHUB|ACTIONS|RUNNER|GIT|NODE|NPM|PNPM|COREPACK)_)[A-Z][A-Z0-9_]{0,62}_(?:KEY|TOKEN)$/;

// Agent hosts (hosts, read by ringi hook): the added gates of a subagent's
// change are its only key; others are reserved for later options.
const HOSTS_KEYS = new Set(['checks']);

// True when routing rule `to` is at least as strict as rule `from`: its
// review effort is not lower, its lanes and added checks are supersets.
// Review profiles (defaultProfile without reviewProfile) compare only with
// the same models in the same attempts, by the order of the reviewer
// provider's efforts (lowest first); any other pair is not comparable.
// scale: { profiles, defaultProfile, efforts, laneIds }.
function routingNotLooser(scale, from, to) {
  const rank = (effort) => scale.efforts.indexOf(effort);
  const fromProfile = from.reviewProfile ?? scale.defaultProfile;
  const toProfile = to.reviewProfile ?? scale.defaultProfile;
  const before = scale.profiles[fromProfile];
  const after = scale.profiles[toProfile];
  const lanesOf = (rule) =>
    rule.reviewLanes === undefined || rule.reviewLanes === ROUTING_ALL_LANES
      ? (scale.laneIds ?? [])
      : rule.reviewLanes;
  return (
    (fromProfile === toProfile ||
      (before.length === after.length &&
        before.every(
          (attempt, index) =>
            attempt.model === after[index].model &&
            rank(after[index].effort) >= rank(attempt.effort),
        ))) &&
    lanesOf(from).every((id) => lanesOf(to).includes(id)) &&
    (from.addChecks ?? []).every((check) => (to.addChecks ?? []).includes(check))
  );
}

// The file of a lane's part of the full diff, next to the full diff in the
// snapshot (the lane id is a safe file name).
function reviewLaneDiffPath(id) {
  return `.review-context/lane-${id}.diff`;
}

function normalizeReviewLanePaths(value) {
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.length > MAX_REVIEW_LANE_PATHS
  )
    return undefined;
  const normalized = [];
  for (const entry of value) {
    if (
      typeof entry !== 'string' ||
      entry.length > MAX_REVIEW_LANE_PATH_LENGTH ||
      entry.startsWith('/') ||
      REVIEW_LANE_PATH_REFUSED.test(entry)
    )
      return undefined;
    const segments = entry.split('/');
    if (segments.includes('..')) return undefined;
    const kept = segments.filter((segment) => segment !== '' && segment !== '.');
    if (kept.length === 0) return undefined;
    const path = `${kept.join('/')}${entry.endsWith('/') ? '/' : ''}`;
    if (normalized.includes(path)) return undefined;
    normalized.push(path);
  }
  return Object.freeze(normalized);
}

// A changed file belongs to a lane when one of its paths is the file itself
// or a directory prefix of it.
function reviewLanePathsMatch(paths, file) {
  return paths.some((path) =>
    path.endsWith('/') ? file.startsWith(path) : file === path,
  );
}

// A path of a diff header or of a rename/copy line: as is, or C-quoted by
// git (escapes and octal bytes of UTF-8). undefined when the quoting is not
// valid.
const GIT_PATH_ESCAPES = Object.freeze({
  a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, '\\': 92,
});

function readGitPathToken(text) {
  if (!text.startsWith('"')) return { path: text, rest: '' };
  const bytes = [];
  for (let index = 1; index < text.length; index += 1) {
    const character = String.fromCodePoint(text.codePointAt(index));
    if (character === '"') {
      return {
        path: new TextDecoder('utf-8', { fatal: true }).decode(
          Uint8Array.from(bytes),
        ),
        rest: text.slice(index + 1),
      };
    }
    if (character !== '\\') {
      bytes.push(...Buffer.from(character));
      index += character.length - 1;
      continue;
    }
    const next = text[index + 1];
    if (/^[0-3][0-7]{2}$/.test(text.slice(index + 1, index + 4))) {
      bytes.push(Number.parseInt(text.slice(index + 1, index + 4), 8));
      index += 3;
    } else if (Object.hasOwn(GIT_PATH_ESCAPES, next)) {
      bytes.push(GIT_PATH_ESCAPES[next]);
      index += 1;
    } else {
      return undefined;
    }
  }
  return undefined;
}

function gitPathOf(text) {
  try {
    const token = readGitPathToken(text);
    return token && token.rest === '' && token.path !== '' ? token.path : undefined;
  } catch {
    return undefined;
  }
}

// The changed paths of one file section of the diff: both sides of a rename,
// the target of a copy, otherwise the one path of the header "diff --git
// <old> <new>", whose two sides then name the same file with prefixes of one
// length (a/ b/, any one-letter prefixes, or none). undefined when they
// cannot be read for certain.
function diffSectionPaths(lines) {
  const extended = [];
  for (const line of lines.slice(1)) {
    if (line.startsWith('@@') || line.startsWith('--- ') || line === 'GIT binary patch') break;
    extended.push(line);
  }
  const named = (prefix) =>
    extended.filter((line) => line.startsWith(prefix)).map((line) => gitPathOf(line.slice(prefix.length)));
  const renamed = [...named('rename from '), ...named('rename to ')];
  const copied = named('copy to ');
  if (renamed.length > 0 || copied.length > 0) {
    const paths = [...renamed, ...copied];
    return paths.every((path) => path !== undefined) ? [...new Set(paths)] : undefined;
  }
  const header = lines[0].slice('diff --git '.length);
  let sides;
  if (header.startsWith('"')) {
    const first = (() => {
      try {
        return readGitPathToken(header);
      } catch {
        return undefined;
      }
    })();
    if (!first?.rest.startsWith(' ')) return undefined;
    const second = gitPathOf(first.rest.slice(1));
    sides = second === undefined ? undefined : [first.path, second];
  } else {
    const middle = (header.length - 1) / 2;
    sides =
      Number.isInteger(middle) && header[middle] === ' '
        ? [header.slice(0, middle), header.slice(middle + 1)]
        : undefined;
  }
  if (!sides) return undefined;
  const [before, after] = sides;
  if (before === after) return [before];
  if (
    before.length === after.length &&
    before.length > 2 &&
    before[1] === '/' &&
    after[1] === '/' &&
    before.slice(2) === after.slice(2)
  )
    return [before.slice(2)];
  return undefined;
}

// The full diff of the snapshot as file sections ({ text, paths }), in diff
// order. A section whose paths cannot be read (paths undefined), and any
// text before the first header, belongs to every lane's package.
function diffFileSections(diff) {
  const sections = [];
  let current;
  for (const line of diff.split(/(?<=\n)/)) {
    if (line === '') continue;
    if (line.startsWith('diff --git ')) {
      current = { lines: [] };
      sections.push(current);
    } else if (!current) {
      current = { lines: [], preamble: true };
      sections.push(current);
    }
    current.lines.push(line);
  }
  return sections.map(({ lines, preamble }) => ({
    text: lines.join(''),
    paths: preamble
      ? undefined
      : diffSectionPaths(lines.map((line) => line.replace(/\r?\n$/, ''))),
  }));
}

// The context packages of review lanes with paths, from the snapshot's full
// diff: every changed file of the change (names, sorted), each lane's part
// of the diff (its text, the file it is written to in the snapshot and its
// SHA-256) and its files, and the changed files that no lane covers (a lane
// without paths covers all of them).
function reviewLanePackages(lanes, diff) {
  const sections = diffFileSections(diff);
  const files = [
    ...new Set(sections.flatMap(({ paths }) => paths ?? [])),
  ].sort();
  const packages = new Map();
  for (const lane of lanes) {
    if (lane.paths === undefined) continue;
    const included = sections.filter(
      ({ paths }) =>
        paths === undefined ||
        paths.some((file) => reviewLanePathsMatch(lane.paths, file)),
    );
    const laneDiff = included.map(({ text }) => text).join('');
    packages.set(lane.id, {
      paths: [...lane.paths],
      files,
      laneFiles: [
        ...new Set(included.flatMap(({ paths }) => paths ?? [])),
      ].sort(),
      diff: laneDiff,
      diffPath: reviewLaneDiffPath(lane.id),
      diffHash: createHash('sha256').update(laneDiff).digest('hex'),
    });
  }
  const uncovered = lanes.some((lane) => lane.paths === undefined)
    ? []
    : files.filter(
        (file) =>
          !lanes.some((lane) => reviewLanePathsMatch(lane.paths, file)),
      );
  return { files, packages, uncovered };
}

// Provider modules (scripts/providers/contract.mjs). The built-in modules
// are always known; a profile adds others with providerModules. Each
// resolved role section is mapped to the module that serves it.
const BUILTIN_PROVIDERS = Object.freeze(
  Object.assign(Object.create(null), {
    codex: codexProvider,
    claude: claudeProvider,
  }),
);
const ROLE_PROVIDERS = new WeakMap();
const MAX_PROVIDER_ARGS = 256;
const REVIEW_FALLBACK_REASONS = Object.freeze([
  'MODEL_UNAVAILABLE',
  'CAPACITY_UNAVAILABLE',
  'USAGE_LIMIT_EXHAUSTED',
]);

function isBuiltinProvider(module) {
  return Object.values(BUILTIN_PROVIDERS).includes(module);
}

// A module from the profile: the contract and the role rules are checked
// again here, whatever produced the object. A shape error is
// INVALID_CONFIGURATION; a role the declaration does not allow is
// PROVIDER_ROLE_NOT_ALLOWED. Both stop the run before any process.
function loadProviderModule(value) {
  try {
    const module = validateProviderModule(value);
    const violations = roleRuleViolations(module);
    if (violations.length > 0)
      throw new ProviderContractError(violations.join('; '), 'role');
    return module;
  } catch (error) {
    const role =
      error instanceof ProviderContractError && error.kind === 'role';
    throw new AgentWorkflowError(
      msg(role ? 'provider.roleRules' : 'provider.invalidModule', {
        detail: redactSensitive(String(error?.message ?? error)).slice(0, 500),
      }),
      {
        code: role ? 'PROVIDER_ROLE_NOT_ALLOWED' : 'INVALID_CONFIGURATION',
        stage: 'preflight',
      },
    );
  }
}

// The module serving a role section: the one recorded when the profile was
// resolved, otherwise a built-in provider by name.
function roleProvider(section, role) {
  const module =
    ROLE_PROVIDERS.get(section) ??
    (typeof section?.provider === 'string' &&
    Object.hasOwn(BUILTIN_PROVIDERS, section.provider)
      ? BUILTIN_PROVIDERS[section.provider]
      : undefined);
  if (!module?.roles.includes(role)) {
    throw new AgentWorkflowError(msg('profile.invalid'), {
      code: 'INVALID_CONFIGURATION',
      stage: 'preflight',
    });
  }
  return module;
}

// State checked around the rounds of an implementer. Only the built-in
// codex module runs without the Git directory checks (as before the
// provider interface); for any module from a profile the core applies them
// whatever the module declares.
function implementerStateChecks(module) {
  const { gitDirectoryWritable = false, scratchDirectories = [] } =
    module.implementer;
  return {
    gitDirectoryWritable: gitDirectoryWritable || !isBuiltinProvider(module),
    scratchDirectories,
  };
}

function providerContractViolation(module, role, stage, reason) {
  return new AgentWorkflowError(
    msg('provider.contractViolation', { id: module.id, role, reason }),
    { code: 'PROVIDER_CONTRACT_VIOLATION', stage },
  );
}

// The model a role runs: the core's identifier rule and the module's own.
function isProviderModel(module, value) {
  try {
    return isValidModelId(value) && module.isValidModel(value) === true;
  } catch {
    return false;
  }
}

// The task modes a role serves; any other mode stops the run.
function assertProviderTaskMode(module, role, taskMode) {
  if (!module[role].modes.includes(taskMode)) {
    throw new AgentWorkflowError(
      msg('provider.taskMode', { id: module.id, taskMode, role }),
      { code: 'INVALID_TASK_MODE', stage: 'preflight' },
    );
  }
}

// The argv a module builds: a plain array of strings, copied once through
// data descriptors (copyProviderArgs), and no argument the forbidden-argument
// list matches (scripts/providers/contract.mjs); the values the core passed
// in (exempt) are not inspected. The checks and the process both use the
// frozen copy, never the module's array.
function providerArgs(module, role, input, exempt, stage) {
  const args = copyProviderArgs(
    module[role].processArgs(input),
    MAX_PROVIDER_ARGS,
  );
  if (!args)
    throw providerContractViolation(
      module,
      role,
      stage,
      msg('provider.argvNotStrings'),
    );
  const forbidden = forbiddenArgument(module.program, args, { exempt, role });
  if (forbidden)
    throw providerContractViolation(
      module,
      role,
      stage,
      msg('provider.forbiddenArgument', { index: forbidden.index }),
    );
  return args;
}

// The environment a module returns must be exactly the core's: the given
// environment, for the implementer with the guard directory first on PATH.
// A module cannot add, drop or change a variable.
function providerEnvironment(module, role, environment, guardBin, stage) {
  const expected =
    role === 'implementer'
      ? { ...environment, PATH: `${guardBin}:${environment.PATH}` }
      : { ...environment };
  const env = module[role].processEnvironment(
    role === 'implementer'
      ? { environment: Object.freeze({ ...environment }), guardBin }
      : { environment: Object.freeze({ ...environment }) },
  );
  const keys =
    env && typeof env === 'object' && !Array.isArray(env)
      ? Reflect.ownKeys(env)
      : undefined;
  if (
    !keys ||
    keys.length !== Object.keys(expected).length ||
    !keys.every((key) => {
      const descriptor =
        typeof key === 'string' && Object.getOwnPropertyDescriptor(env, key);
      return (
        descriptor &&
        Object.hasOwn(descriptor, 'value') &&
        Object.hasOwn(expected, key) &&
        descriptor.value === expected[key]
      );
    })
  )
    throw providerContractViolation(
      module,
      role,
      stage,
      msg('provider.environmentChanged'),
    );
  return expected;
}

export class AgentWorkflowError extends Error {
  constructor(message, options = {}) {
    super(message);
    this.name = 'AgentWorkflowError';
    this.code = options.code ?? 'WORKFLOW_ERROR';
    this.stage = options.stage;
    this.resume = options.resume;
    this.report = options.report;
    this.diagnostic = options.diagnostic;
  }
}

// Colour codes and the other sequences that programs use to draw a line go
// first: they can stand inside a name or a value. The C1 characters go too: a
// terminal, and stripAnsi, take some of them for the start of a sequence.
// U+0085 is a line break, so what stands behind it stays a word of its own.
function cleanControlCharacters(value) {
  return String(value)
    .replace(
      /(?:\u001b\[|\u009b)(?:[0-9;:]*[mK]|[0-9;]+[A-HJSTf]|\?[0-9;]+[hl])|\u001b\([0B]/g,
      '',
    )
    .replaceAll('\u0085', '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, '');
}

// A private key in PEM form, over several lines or in one string. Its body is
// what follows BEGIN or stands before END in long base64 runs, with at most
// KEY_GAP characters between two of them (line breaks, headers, the prefix of
// a log line). So a key without its first or last line is found too, and a text
// that only names such a line stays. A run ends its line or string, or another
// one follows it (a key whose line breaks became spaces); a path or a hash in
// the middle of a line, and a hash alone (hex digits only), is no run.
const KEY_MARKER =
  /-----(BEGIN|END) (?:[A-Z0-9]+ ){0,4}PRIVATE KEY(?: BLOCK)?-----/g;
const KEY_RUN =
  /(?<![A-Za-z0-9+/])(?![0-9a-f]+(?![A-Za-z0-9+/=]))[A-Za-z0-9+/]{32,}={0,2}(?=[ \t]*(?:[\r\n,;<|│]|$)|[\\"'`]|[ \t]*-----|[ \t]+(?:[A-Za-z0-9+/]{32}|[A-Za-z0-9+/]{1,31}={0,2}[ \t]*(?:-----|[\r\n]|$)))/g;
const KEY_LAST_LINE =
  /(?:\s|\\+[nr])+[A-Za-z0-9+/]{1,31}={0,2}(?=\\|["']|[ \t]*(?:[\r\n]|$))/y;
const KEY_GAP = 200;
// More base64 than this without a BEGIN before it is no key: one of 16,384 bits
// has 13 KB.
const MAX_KEY_LENGTH = 16 * 1024;

// Where the last run of a key that starts text ends; 0 without one. Runs of more
// than maxLength characters together are no key any more, and it stops there.
function keyRunsEnd(text, maxLength = Infinity) {
  let end = 0;
  let length = 0;
  for (const { 0: run, index } of text.matchAll(KEY_RUN)) {
    if (index - end > KEY_GAP || length > maxLength) break;
    end = index + run.length;
    length += run.length;
  }
  return end;
}

// Where the body of a key that starts text ends; 0 without a body.
function keyBodyEnd(text) {
  const end = keyRunsEnd(text);
  if (end === 0) return 0;
  KEY_LAST_LINE.lastIndex = end;
  return end + (KEY_LAST_LINE.exec(text)?.[0].length ?? 0);
}

// Where the body of a key that ends text starts; its length without a body.
function keyBodyStart(text) {
  let start = text.length;
  for (const { 0: run, index } of [...text.matchAll(KEY_RUN)].reverse()) {
    if (start - index - run.length > KEY_GAP) break;
    start = index;
  }
  return start;
}

function redactPrivateKeys(text) {
  const markers = [...text.matchAll(KEY_MARKER)];
  let result = '';
  let done = 0;
  // Behind the last marker or key: no body goes over a marker.
  let start = 0;
  const redact = (from, to) => {
    result += `${text.slice(done, from)}***`;
    done = to;
    start = to;
  };
  for (let index = 0; index < markers.length; index += 1) {
    const { 0: marker, 1: kind, index: at } = markers[index];
    const from = at + marker.length;
    if (kind === 'END') {
      const body = start + keyBodyStart(text.slice(start, at));
      if (body < at) redact(body, from);
      start = from;
      continue;
    }
    start = from;
    const next = markers[index + 1];
    const until = next?.index ?? text.length;
    const body = keyBodyEnd(text.slice(from, until));
    if (body === 0) continue;
    if (next?.[1] === 'END' && until - from - body <= KEY_GAP) {
      redact(at, until + next[0].length);
      index += 1;
    } else redact(at, from + body);
  }
  return result + text.slice(done);
}

// name: "value", also with the name in quotes, as in JSON, and with both in a
// string of another JSON text, where the quotes have backslashes before them.
const QUOTED_VALUE =
  /(?:(?<!\\)(\\{0,15})(["'`])([\w.-]{1,128})\1\2|(?<![\w.-])(?:(?<=\\)[nrt])?([\w.-]{1,128}))\s*(?:=>|[:=])\s*[bru]?(\\{0,15})["'`]/g;
const SECRET_NAME =
  /(?:(?:^|[_.-])(?:access|auth|refresh)?token|password|passwd|credentials|secret|(?:api|private|secret)[_-]?key|secret_access_key|authorization)\d*$/;
const SECRET_VARIABLE =
  /^(?=[A-Z0-9_]*?(?:TOKEN(?!S)|PASSWORD|PASSWD|SECRET|API_KEY|PRIVATE_KEY|CREDENTIALS))[A-Z0-9_]+$/;

// The name must end like that of a secret (accessToken, not tokenType or
// max_tokens), or be a variable in capitals.
const isSecretName = (name) =>
  SECRET_NAME.test(
    name
      .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
      .replace(/([A-Z])([A-Z][a-z])/g, '$1_$2')
      .toLowerCase(),
  ) || SECRET_VARIABLE.test(name.slice(name.lastIndexOf('.') + 1));

// The end of a quoted value: the next quote of its kind with as many
// backslashes, where more of them belong to a quote or a backslash in the
// value. undefined when the line ends first.
function quotedValueEnd(text, from, lineEnd, quote, escapes) {
  let backslashes = 0;
  for (let index = from; index < lineEnd; index += 1) {
    if (text[index] === '\\') backslashes += 1;
    else {
      if (text[index] === quote && backslashes % (2 * escapes + 2) === escapes)
        return index - escapes;
      backslashes = 0;
    }
  }
  return undefined;
}

// Only the text between the quotes changes, so JSON stays valid. A value whose
// closing quote is missing goes to the end of its line.
function redactQuotedValues(text) {
  let result = '';
  let done = 0;
  let lineEnd = -1;
  const pattern = new RegExp(QUOTED_VALUE);
  for (let match; (match = pattern.exec(text)); ) {
    const [, , , quotedName, name, { length: escapes }] = match;
    const from = pattern.lastIndex;
    if (!isSecretName(quotedName ?? name)) {
      // What looked like a value can be the next name.
      pattern.lastIndex = from - escapes - 1;
      continue;
    }
    if (lineEnd < from) {
      const rest = /[\r\n]/g;
      rest.lastIndex = from;
      lineEnd = rest.exec(text)?.index ?? text.length;
    }
    let end = quotedValueEnd(text, from, lineEnd, text[from - 1], escapes);
    if (end === undefined) {
      // A single quote in prose, such as: Unexpected token: "
      if (quotedName === undefined && lineEnd < text.length) continue;
      end = lineEnd;
    } else pattern.lastIndex = end + escapes + 1;
    if (end === from) continue;
    result += `${text.slice(done, from)}***`;
    done = end;
    pattern.lastIndex = Math.max(pattern.lastIndex, end);
  }
  return result + text.slice(done);
}

// By patterns: it finds common shapes of secrets, not every secret. Each
// pattern takes linear time, also on a text made to slow it down. A new one
// whose value can stand more than three words after its first word, or can go
// on in the next line, needs a change in createEndsBuffer; one that goes over a
// line break in any place needs one in createOpenCheck.
export function redactSensitive(value) {
  return redactQuotedValues(redactPrivateKeys(cleanControlCharacters(value)))
    .replace(
      /(?<![a-z0-9+.-])(?=[a-z0-9+.-]*?\b[a-z])([a-z0-9+.-]+:\/\/)[^\s/@]+@/gi,
      '$1***@',
    )
    .replace(
      /\b(?:gh[pousr]_[A-Za-z0-9_]{10,}|github_pat_[A-Za-z0-9_]{10,}|sk-(?:ant-)?[A-Za-z0-9_-]{12,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|npm_[A-Za-z0-9]{36}|gl(?:pat|dt|rt|cbt|ptt|oas)-[A-Za-z0-9_-]{20,}(?:\.[A-Za-z0-9_-]+)*)\b/g,
      '***',
    )
    // Google: API key, OAuth client secret, access token.
    .replace(
      /\b(?:AIza[A-Za-z0-9_-]{35}(?![A-Za-z0-9_-])|GOCSPX-[A-Za-z0-9_-]{20,}|ya29\.[A-Za-z0-9_-]{20,})/g,
      '***',
    )
    .replace(
      /(\bhooks\.slack(?:-gov)?\.com\/(?:services|triggers|workflows)\/)[A-Za-z0-9_/-]{10,}/g,
      '$1***',
    )
    // JWT: a header and a payload, each a JSON object, and the signature.
    .replace(
      /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]*/g,
      '***',
    )
    // The heading of stderr and the marker of a cut, which Ringi puts after what
    // a gate printed, are no value: a text can come here a second time.
    .replace(
      /\b(Authorization\s*:\s*(?:Bearer|Basic)\s+)(?!\[stderr\]\s|…\[log )[^\s,;]+/gi,
      '$1***',
    )
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/-]+=*/gi, '$1***')
    .replace(
      /\b(?=[A-Z0-9_]*?(?:TOKEN|PASSWORD|PASSWD|SECRET|API_KEY|PRIVATE_KEY|CREDENTIALS))([A-Z0-9_]+\s*[=:]\s*)(?!\[stderr\]\s|…\[log )[^\s,;]+/gi,
      '$1***',
    )
    .replace(
      /\b(token|password|passwd|secret|api[_-]?key)=([^\s&]+)/gi,
      '$1=***',
    );
}

// Whether the value of a secret can follow the text, behind any whitespace: it
// ends with what a pattern of redactSensitive takes before a value, or with a
// name whose = or : can still come.
function awaitsValue(text) {
  if (/\b(?:Bearer|Authorization(?:\s*:(?:\s*Basic)?)?)$/i.test(text)) return true;
  const [, name, quote] =
    text
      .replace(/(?:=>|[:=])$/, '')
      .trimEnd()
      .match(/(?<![\w.-])([\w.-]+)(\\{0,15}["'`])?$/) ?? [];
  if (name === undefined) return false;
  return (
    isSecretName(name) ||
    (quote === undefined &&
      /TOKEN|PASSWORD|PASSWD|SECRET|API_KEY|PRIVATE_KEY|CREDENTIALS/i.test(
        name.split(/[.-]/).at(-1),
      ))
  );
}

// Takes an output line by line and says whether a secret can go over the end of
// the line: a value that can still come, or a private key, also one without its
// BEGIN, that END can still close. It keeps only what the next line needs, so
// each line is read a fixed number of times.
function createOpenCheck() {
  // "Authorization : Basic" is the longest text before a value.
  let words = [];
  // The characters since the last run or BEGIN of a key. The whitespace around
  // a line is not counted, so that blank lines do not end a key.
  let keyGap = Infinity;
  // The characters since the first run of a key without its BEGIN. Lines that
  // all have base64 in them, such as hashes, do not wait without end.
  let keyLength = 0;
  let open = false;
  return (rawLine) => {
    const line = cleanControlCharacters(rawLine);
    const lineWords = line.match(/\S+/g);
    if (lineWords === null) return open;
    words = [...words, ...lineWords].slice(-3);
    const marker = [...line.matchAll(KEY_MARKER)].at(-1);
    if (keyGap > KEY_GAP + 33) keyLength = 0;
    keyLength += line.length;
    if (marker) {
      keyGap = marker[1] === 'BEGIN' ? 0 : Infinity;
      keyLength = marker[1] === 'BEGIN' ? -Infinity : 0;
    }
    let rest = marker ? line.slice(marker.index + marker[0].length) : line;
    const run = [...rest.matchAll(KEY_RUN)].at(-1);
    if (run) {
      keyGap = 0;
      rest = rest.slice(run.index + run[0].length);
    }
    keyGap += rest.trim().length;
    // The last line of a key (KEY_LAST_LINE, at most 33 characters) is no gap.
    open =
      (keyGap <= KEY_GAP + 33 && keyLength <= MAX_KEY_LENGTH) ||
      awaitsValue(words.join(' '));
    return open;
  };
}

// JSON text with every string in it redacted. Redacting the text itself could
// take a quote with a value.
const redactedJson = (value, indent) =>
  JSON.stringify(
    value,
    (_, item) => (typeof item === 'string' ? redactSensitive(item) : item),
    indent,
  );

// A long output keeps its beginning and its end, with a marker between them
// that says how much is left out. Test runners print the failures at the end,
// so the end gets three quarters of the room.
const HEAD_SHARE = 1 / 4;
// The marker in both locales (log.truncated), also without the word "about", as
// earlier versions wrote it.
const CUT_MARKER =
  /…\[log (?:truncated: (?:about )?(\d+) bytes left out|obcięty: pominięto (?:około )?(\d+) B)\]…/g;

const joinEnds = (head, bytes, tail) =>
  [head, msg('log.truncated', { bytes }), tail].filter(Boolean).join('\n');

// Where a beginning that was cut off behind its last character ends: at its
// last line break, or at the last whitespace when that would drop half of it.
function lastBreak(text) {
  const line = text.lastIndexOf('\n');
  if (line * 2 >= text.length) return Math.max(0, line);
  let word = text.length;
  while (word > 0 && !/\s/.test(text[word - 1])) word -= 1;
  return word;
}

// The same for the start of an end.
function firstBreak(text) {
  const line = text.indexOf('\n') + 1;
  if (line > 0 && line * 2 <= text.length) return line;
  let word = 0;
  while (word < text.length && !/\s/.test(text[word])) word += 1;
  return word;
}

// Cuts the middle out of a text that is redacted already. Bytes that an
// earlier cut left out of that middle are counted again.
export function cutMiddle(text, maxBytes) {
  const buffer = Buffer.from(text);
  if (buffer.length <= maxBytes) return text;
  const room =
    maxBytes -
    Buffer.byteLength(joinEnds('', Number.MAX_SAFE_INTEGER, '')) -
    2;
  // Never inside a character.
  const inside = (index) => (buffer[index] & 0xc0) === 0x80;
  let end = Math.floor(room * HEAD_SHARE);
  let start = buffer.length - (room - end);
  while (inside(end)) end -= 1;
  while (inside(start)) start += 1;
  let head = buffer.toString('utf8', 0, end);
  let tail = buffer.toString('utf8', start);
  // A line without whitespace that fills the room is cut anywhere.
  const headEnd = lastBreak(head);
  if (headEnd * 2 >= head.length) head = head.slice(0, headEnd);
  const tailStart = firstBreak(tail);
  if (tailStart * 2 <= tail.length) tail = tail.slice(tailStart);
  const middle = buffer.toString(
    'utf8',
    Buffer.byteLength(head),
    buffer.length - Buffer.byteLength(tail),
  );
  let bytes = Buffer.byteLength(middle);
  for (const [marker, en, pl] of middle.matchAll(CUT_MARKER))
    bytes += Number(en ?? pl) - Buffer.byteLength(marker);
  return joinEnds(head, bytes, tail);
}

// Where the text before a private key ends that is still open at the end of a
// text cut off there: its END is missing or cut too. undefined without one.
function openKeyStart(text) {
  const marker = [...text.matchAll(KEY_MARKER)].at(-1);
  if (marker?.[1] !== 'BEGIN') return undefined;
  const rest = text.slice(marker.index + marker[0].length);
  return rest.length - keyBodyEnd(rest) <= KEY_GAP ? marker.index : undefined;
}

// What the start of an end can still hold of a private key whose BEGIN was cut
// off and whose END is missing: its lines and the one after them, which can be
// its short last line behind the prefix of a log. Other base64 there looks the
// same and goes with it, but not more than the longest key has: a long list of
// test names must not take the failure after it along. 0 without such lines.
function openKeyEnd(text) {
  const end = keyRunsEnd(text, MAX_KEY_LENGTH);
  return end === 0
    ? 0
    : end + text.slice(end).match(/^[^\r\n]*[\r\n]*[^\r\n]*/)[0].length;
}

const isLineBreak = (byte) => byte === 0x0a || byte === 0x0d;

// The first and the last bytes of an output of any length, in constant
// memory. finish() gives them redacted.
function createEndsBuffer(maxBytes) {
  const head = Buffer.alloc(Math.floor(maxBytes * HEAD_SHARE));
  const ring = Buffer.alloc(maxBytes - head.length);
  let bytes = 0;
  // The terminal view removes these, also from the middle of a marker.
  const readable = (part) =>
    part.toString('utf8').replace(/[\u202a-\u202e\u2066-\u2069]/g, '');
  // What a gate prints itself cannot pass for the marker.
  const cleaned = (part) =>
    redactSensitive(typeof part === 'string' ? part : readable(part)).replace(
      CUT_MARKER,
      (marker) => `...${marker.slice(1)}`,
    );
  const lastBytes = () => {
    const at = (bytes - head.length) % ring.length;
    return Buffer.concat([ring.subarray(at), ring.subarray(0, at)]);
  };
  // How many bytes of a part are not in what is kept of it. When cleaning or
  // redaction changed what is kept, only the cleaned text can be compared, so the
  // number is not exact. A byte that is no UTF-8 is three bytes in a text, so a
  // part never counts more than its own length.
  const dropped = (part, text, kept) => {
    const raw = part.toString('utf8');
    const from = raw.startsWith(kept) || raw.endsWith(kept) ? raw : text;
    return Math.min(part.length, Buffer.byteLength(from) - Buffer.byteLength(kept));
  };
  return {
    append(chunk) {
      const taken = bytes < head.length ? chunk.copy(head, bytes) : 0;
      const last = chunk.subarray(Math.max(taken, chunk.length - ring.length));
      if (last.length > 0) {
        const at = (bytes + chunk.length - last.length - head.length) % ring.length;
        last.copy(ring, 0, last.copy(ring, at));
      }
      bytes += chunk.length;
    },
    finish() {
      const inRing = bytes - head.length;
      if (inRing <= ring.length)
        return cleaned(
          inRing <= 0
            ? head.subarray(0, bytes)
            : Buffer.concat([head, ring.subarray(0, inRing)]),
        );
      const start = cleanControlCharacters(readable(head));
      const openKey = openKeyStart(start);
      const first = cleaned(start.slice(0, openKey));
      const last = cleaned(lastBytes());
      // redactSensitive did not see what was left out, so a secret can be open
      // on both sides of the cut. The beginning ends before a private key that is
      // still open there. redactSensitive took a value in quotes up to the cut.
      // The lines of a key without its BEGIN are still there, because END was left
      // out, so the beginning ends before them; also before one such line, which
      // can be the first of a key, so other base64 at this place is left out with
      // it. Any other secret has no whitespace in it, so the last, perhaps halved
      // word goes. In the end only a pattern that began before the cut was not seen.
      // "Authorization : Basic <secret>" is the longest one, so the end starts
      // after the fourth word, and then with a new line, because a value in
      // quotes can have more words, but not a line break. The lines of a private
      // key without its BEGIN are redacted up to END; without END too, the end
      // starts after them (openKeyEnd).
      let beginning = first.slice(0, lastBreak(first));
      const key = keyBodyStart(beginning);
      if (key < beginning.length) beginning = beginning.slice(0, key).trimEnd();
      const [open] = last.match(/^\S*(?:\s+\S+){0,3}/);
      const from = Math.max(open.length, openKeyEnd(last));
      const [end] = last.slice(from).match(/(?<=[\r\n])[^\r\n][^]*|$/);
      const left =
        inRing -
        ring.length +
        dropped(head, first + start.slice(openKey ?? start.length), beginning) +
        dropped(lastBytes(), last, end);
      return joinEnds(beginning, left, end);
    },
    // For an output over maxBytes whose first bytes, up to the offset shown, are
    // on the screen: what follows them, with a marker when a part is lost.
    finishAfter(shown) {
      const last = lastBytes();
      const lost = bytes - last.length;
      // As in finish(): four words and the rest of their line can belong to a
      // secret that began in the lost part.
      let safe = 0;
      for (let words = 0; words < 4 && safe < last.length; ) {
        const line = safe;
        while (safe < last.length && !isLineBreak(last[safe])) safe += 1;
        while (safe < last.length && isLineBreak(last[safe])) safe += 1;
        words += cleaned(last.subarray(line, safe)).match(/\S+/g)?.length ?? 0;
      }
      const from = Math.max(safe, shown - lost);
      // A secret can also be open at from. So the text before it is redacted
      // together with the text after it, and then taken off: up to where the two
      // differ, because a private key can go over from.
      const before = cleaned(last.subarray(0, from));
      const all = cleaned(last);
      let same = 0;
      while (same < before.length && before[same] === all[same]) same += 1;
      const left = lost + from - shown;
      if (left <= 0) return all.slice(same);
      // The lines of a private key without its BEGIN and END, as in finish().
      const rest = all.slice(same);
      const key = openKeyEnd(all) - same;
      const [end] =
        key > 0 ? rest.slice(key).match(/(?<=[\r\n])[^\r\n][^]*|$/) : [rest];
      // At most as much as it was made from, as in finish().
      const more = Math.min(
        Buffer.byteLength(rest) - Buffer.byteLength(end),
        last.length - from,
      );
      return joinEnds('', left + more, end);
    },
  };
}

// keepEnds: an output over maxBytes keeps its beginning and its end. Without
// it nothing of such an output is kept, so that a caller that reads the output
// never takes a part for the whole.
export function createStreamingRedactor({
  maxBytes = MAX_PROCESS_LOG_BYTES,
  onText = () => {},
  live = false,
  keepEnds = false,
} = {}) {
  let ends;
  const chunks = [];
  let bytes = 0;
  let truncated = false;
  // Live mode: whole lines that wait, and the start of the next line.
  let pending = '';
  let line = '';
  // The offset in the output where what live mode has shown ends.
  let shownEnd = 0;
  const decoder = new StringDecoder('utf8');
  const isOpen = createOpenCheck();

  const showLines = (buffer, offset) => {
    let ready = '';
    let start = 0;
    for (let end; (end = buffer.indexOf(0x0a, start) + 1) > 0; start = end) {
      line += decoder.write(buffer.subarray(start, end));
      pending += line;
      // A line behind which a secret can go on waits for what follows it.
      if (!isOpen(line)) {
        ready += pending;
        pending = '';
        shownEnd = offset + end;
      }
      line = '';
    }
    line += decoder.write(buffer.subarray(start));
    if (ready) onText(redactSensitive(ready));
  };

  return {
    append(chunk) {
      const buffer = Buffer.from(chunk);
      if (keepEnds) (ends ??= createEndsBuffer(maxBytes)).append(buffer);
      if (truncated) return;
      const offset = bytes;
      bytes += buffer.length;
      if (bytes > maxBytes) {
        // Not shown live: finishAfter() redacts this chunk together with what
        // is before and after it.
        truncated = true;
        chunks.length = 0;
        pending = '';
        line = '';
        return;
      }
      if (!keepEnds) chunks.push(buffer);
      if (live) showLines(buffer, offset);
    },
    flush() {
      const kept = ends?.finish();
      const value =
        kept ??
        (truncated
          ? `${msg('log.omitted')}\n`
          : redactSensitive(Buffer.concat(chunks).toString('utf8')));
      if (live) {
        pending += line + decoder.end();
        if (!truncated && pending) onText(redactSensitive(pending));
        if (truncated)
          onText(ends && shownEnd > 0 ? ends.finishAfter(shownEnd) : value);
      } else {
        onText(value);
      }
      chunks.length = 0;
      pending = '';
      line = '';
      return value;
    },
    wasTruncated() {
      return truncated;
    },
  };
}

function createExactCollector(maxBytes, onLimit) {
  const chunks = [];
  let bytes = 0;
  let limitExceeded = false;
  return {
    append(chunk) {
      if (limitExceeded) return;
      const buffer = Buffer.from(chunk);
      bytes += buffer.length;
      if (bytes > maxBytes) {
        limitExceeded = true;
        chunks.length = 0;
        onLimit();
        return;
      }
      chunks.push(buffer);
    },
    value() {
      return limitExceeded ? '' : Buffer.concat(chunks).toString('utf8');
    },
    limitExceeded() {
      return limitExceeded;
    },
  };
}

function interruptionResult(stage) {
  return {
    code: 130,
    signal: 'SIGINT',
    stdout: '',
    stderr: msg('process.interrupted', {
      stage: stage ?? msg('process.defaultStage'),
    }),
    timedOut: false,
    stdoutTruncated: false,
    stderrTruncated: false,
    stdoutLimitExceeded: false,
  };
}

function killProcessGroup(child, signal) {
  if (!child?.pid) return;
  try {
    if (process.platform === 'win32') child.kill(signal);
    else process.kill(-child.pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      // Proces już zakończony.
    }
  }
}

// The process table as pid -> { ppid, pgid, start }, read with ps (macOS,
// Linux procps); start is the start time (lstart), opaque text that together
// with the PID identifies a process. Zombies are left out (they run
// nothing). Rejects when no ps is found at an absolute path, when it cannot
// run, prints an unexpected line (also without a start time) or does not
// list the runner itself.
const PS_PROGRAM = ['/bin/ps', '/usr/bin/ps'].find((path) => existsSync(path));

function readProcessTable() {
  return new Promise((resolvePromise, rejectPromise) => {
    if (!PS_PROGRAM) {
      rejectPromise(new Error('ps not found at /bin/ps or /usr/bin/ps'));
      return;
    }
    execFile(
      PS_PROGRAM,
      ['-A', '-o', 'pid=,ppid=,pgid=,stat=,lstart='],
      {
        env: { ...process.env, LC_ALL: 'C' },
        maxBuffer: 16 * 1024 * 1024,
        timeout: 10_000,
      },
      (error, stdout) => {
        if (error) return rejectPromise(error);
        const table = new Map();
        for (const line of stdout.split('\n')) {
          if (!line.trim()) continue;
          const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)(.*)$/.exec(line);
          if (!match) return rejectPromise(new Error('unexpected ps output'));
          if (match[4].startsWith('Z')) continue;
          const start = match[5].trim();
          if (!start || !/^\s/.test(match[5]))
            return rejectPromise(new Error('ps lists no start time'));
          table.set(Number(match[1]), {
            ppid: Number(match[2]),
            pgid: Number(match[3]),
            start,
          });
        }
        if (!table.has(process.pid))
          return rejectPromise(new Error('ps does not list the runner'));
        resolvePromise(table);
      },
    );
  });
}

// Interval of the process watch: a reading costs one ps run, so a shorter
// interval keeps ps running most of the round.
const PROCESS_WATCH_INTERVAL_MS = 200;

// Best effort for killProcessGroupOnExit (background process watch): processes a program
// started that left its process group. A process is identified by its PID
// and start time, so a PID the system gave to another process is never taken
// for a recorded one. While the program runs, the process table is read
// every intervalMs. Each reading first drops the recorded processes that are
// gone (PID absent) and fails the check when a recorded PID is present with
// another start time, then records the program, the
// children of recorded processes and the members of the groups kept from the
// previous reading, and keeps only the groups that have a recorded member (a
// recorded process that changed its group brings the new one). A group whose
// leader (PID equal to the group ID) is present but not recorded is a reused
// number and records nothing. The runner's own group and processes are
// never recorded. When the program exits, the recorded processes still
// present are killed (SIGKILL) whatever their group, a group only when its
// leader and all its present members are recorded, and the table is read
// again until none is left. finish() resolves to { status: 'clean' }, {
// status: 'survived', pids } when one is still there after
// survivalTimeoutMs, { status: 'changed', pids } when a recorded PID was
// present with another start time (nothing is killed then), or { status:
// 'unavailable' } when the table could not be read or processed at any
// point. Not covered: a process that left the
// tree and the recorded groups between two readings, and one whose parent
// died before the first reading; SECURITY.md describes the limits.
function watchProcessTree(
  rootPid,
  { readProcesses, kill, intervalMs, survivalTimeoutMs },
) {
  // pid -> { start, pgid } of the recorded processes.
  const recorded = new Map();
  let groups = new Set([rootPid]);
  let ownGroup;
  let failed = false;
  // Recorded PIDs found with another start time; set once, then failed.
  const changed = [];
  let reading;
  const record = (table) => {
    ownGroup ??= table.get(process.pid)?.pgid;
    for (const [pid, identity] of recorded) {
      const entry = table.get(pid);
      // A recorded PID still present with another start time cannot be told
      // apart from a shifted clock, so it fails the check.
      if (entry && entry.start !== identity.start) changed.push(pid);
      else if (!entry || entry.pgid === ownGroup) recorded.delete(pid);
      else identity.pgid = entry.pgid;
    }
    if (changed.length > 0) {
      failed = true;
      return;
    }
    const usable = (pgid) =>
      groups.has(pgid) && (!table.has(pgid) || recorded.has(pgid));
    let added = true;
    while (added) {
      added = false;
      for (const [pid, { ppid, pgid, start }] of table) {
        if (recorded.has(pid) || pid === process.pid || pgid === ownGroup)
          continue;
        if (
          (pid === rootPid && ppid === process.pid) ||
          recorded.has(ppid) ||
          usable(pgid)
        ) {
          recorded.set(pid, { start, pgid });
          added = true;
        }
      }
    }
    groups = new Set(
      [...recorded.values()]
        .map(({ pgid }) => pgid)
        .filter((pgid) => pgid > 1 && pgid !== ownGroup),
    );
  };
  const poll = () => {
    if (reading || failed) return;
    try {
      reading = readProcesses()
        .then(record)
        .catch(() => {
          failed = true;
        })
        .finally(() => {
          reading = undefined;
        });
    } catch {
      failed = true;
    }
  };
  poll();
  const timer = setInterval(poll, intervalMs);
  timer.unref?.();
  return {
    stop() {
      clearInterval(timer);
    },
    async finish() {
      clearInterval(timer);
      await reading;
      const startedAt = Date.now();
      while (!failed) {
        let table;
        try {
          table = await readProcesses();
          record(table);
        } catch {
          break;
        }
        // Nothing is killed after a changed start time: the PID may be reused.
        if (failed) break;
        const left = [...recorded.keys()];
        if (left.length === 0) return { status: 'clean' };
        if (Date.now() - startedAt > survivalTimeoutMs)
          return { status: 'survived', pids: left };
        for (const pgid of groups) {
          const members = [...table].filter(
            ([, entry]) => entry.pgid === pgid,
          );
          if (
            (table.has(pgid) && !recorded.has(pgid)) ||
            members.some(([pid]) => !recorded.has(pid))
          )
            continue;
          try {
            kill(-pgid, 'SIGKILL');
          } catch {
            // ESRCH or EPERM: the next reading determines the outcome.
          }
        }
        for (const pid of left) {
          try {
            kill(pid, 'SIGKILL');
          } catch {
            // As above.
          }
        }
        await new Promise((resolvePause) => setTimeout(resolvePause, 50));
      }
      if (changed.length > 0) return { status: 'changed', pids: changed };
      return { status: 'unavailable' };
    },
  };
}

export function createProcessRunner({
  output = process.stdout,
  spawnImpl = spawn,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  // Process watch of killProcessGroupOnExit (watchProcessTree); replaceable
  // in tests only.
  readProcesses = readProcessTable,
  killProcess = (pid, signal) => process.kill(pid, signal),
  processWatchIntervalMs = PROCESS_WATCH_INTERVAL_MS,
  processSurvivalTimeoutMs = 2_000,
} = {}) {
  // One process at a time. The only exception is a concurrency group
  // (options.concurrencyGroup, used by the reviewers of review lanes and the
  // read-only state checks between them): processes of the same group may
  // run together, never with a process outside it.
  const active = new Set();
  let activeGroup;
  let cancelled = false;
  const abortController = new AbortController();

  function stopEntry(entry, signal = 'SIGINT') {
    if (!entry) return;
    killProcessGroup(entry.child, signal);
    if (signal === 'SIGINT') {
      entry.escalationTimers.push(
        setTimer(
          () => active.has(entry) && killProcessGroup(entry.child, 'SIGTERM'),
          1_000,
        ),
        setTimer(
          () => active.has(entry) && killProcessGroup(entry.child, 'SIGKILL'),
          3_000,
        ),
      );
    }
  }

  function stopActive(signal = 'SIGINT') {
    for (const entry of active) stopEntry(entry, signal);
  }

  return {
    async run(program, args, options = {}) {
      if (cancelled) return interruptionResult(options.stage);
      if (
        active.size > 0 &&
        (options.concurrencyGroup === undefined ||
          options.concurrencyGroup !== activeGroup)
      ) {
        throw new AgentWorkflowError(
          msg('process.concurrent'),
          { code: 'CONCURRENT_PROCESS', stage: options.stage },
        );
      }
      if (
        !Array.isArray(args) ||
        args.some((item) => typeof item !== 'string')
      ) {
        throw new AgentWorkflowError(
          msg('process.invalidArgs'),
          {
            code: 'INVALID_PROCESS_ARGS',
            stage: options.stage,
          },
        );
      }

      return new Promise((resolvePromise, rejectPromise) => {
        let timedOut = false;
        let settled = false;
        const stdoutDiagnostic = createStreamingRedactor({
          onText: options.streamOutput
            ? (text) => output.write(text)
            : undefined,
          live: Boolean(options.liveOutput),
          keepEnds: Boolean(options.keepOutputEnds),
        });
        const stderrDiagnostic = createStreamingRedactor({
          onText: options.streamOutput
            ? (text) => output.write(text)
            : undefined,
          live: Boolean(options.liveOutput),
          keepEnds: Boolean(options.keepOutputEnds),
        });
        let entry;
        const release = () => {
          for (const timer of entry?.escalationTimers ?? []) clearTimer(timer);
          active.delete(entry);
          if (active.size === 0) activeGroup = undefined;
        };
        const stdoutExact = options.exactStdoutLimitBytes
          ? createExactCollector(options.exactStdoutLimitBytes, () =>
              stopEntry(entry, 'SIGINT'),
            )
          : undefined;
        let timeoutTimer;
        const child = spawnImpl(program, args, {
          cwd: options.cwd,
          env: options.env ?? process.env,
          shell: false,
          detached: process.platform !== 'win32',
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        entry = { child, escalationTimers: [] };
        active.add(entry);
        activeGroup = options.concurrencyGroup;

        child.stdout?.on('data', (chunk) => {
          options.onStdoutChunk?.(chunk.toString());
          try {
            options.onActivityChunk?.(chunk);
          } catch {
            /* Presentation only. */
          }
          if (stdoutExact) {
            stdoutExact.append(chunk);
          } else stdoutDiagnostic.append(chunk);
        });
        child.stderr?.on('data', (chunk) => stderrDiagnostic.append(chunk));
        // A program that exits before taking its whole input closes the pipe
        // (EPIPE, ERR_STREAM_DESTROYED): the first such error is kept, never
        // thrown. It is read only when the run settles (after 'close' and,
        // with killProcessGroupOnExit, after the process check): then it
        // turns an exit code 0 into PROCESS_ERROR, while a non-zero exit or
        // an interruption is reported as it is.
        let stdinError;
        child.stdin?.on('error', (error) => {
          stdinError ??= error;
        });
        // killProcessGroupOnExit (best effort): when the program exits, the
        // processes left in its group (spawned detached) are killed, also
        // before one that holds the output pipes lets the run settle.
        // Background commands of Claude Code's Bash run in their own group
        // and session (probes of 2.1.285): the process watch
        // (watchProcessTree) kills the groups it saw and checks that nothing
        // of them survived; a survivor or an unreadable process table
        // rejects the run with IMPLEMENTER_PROCESS_SURVIVED.
        let processWatch;
        let processCheck;
        if (options.killProcessGroupOnExit) {
          processWatch = child.pid
            ? watchProcessTree(child.pid, {
                readProcesses,
                kill: killProcess,
                intervalMs: processWatchIntervalMs,
                survivalTimeoutMs: processSurvivalTimeoutMs,
              })
            : undefined;
          child.once('exit', () => {
            if (process.platform !== 'win32') {
              try {
                process.kill(-child.pid, 'SIGKILL');
              } catch {
                // ESRCH: no process left in the group.
              }
            }
            processCheck = processWatch
              ? processWatch.finish()
              : Promise.resolve({ status: 'unavailable' });
          });
        }
        child.once('error', (error) => {
          processWatch?.stop();
          if (settled) return;
          settled = true;
          if (timeoutTimer) clearTimer(timeoutTimer);
          release();
          rejectPromise(error);
        });
        child.once('close', (code, signal) => {
          if (settled) return;
          settled = true;
          if (timeoutTimer) clearTimer(timeoutTimer);
          for (const timer of entry.escalationTimers) clearTimer(timer);
          const stdout = stdoutExact
            ? stdoutExact.value()
            : stdoutDiagnostic.flush();
          const stderr = stderrDiagnostic.flush();
          const outcome = () =>
            cancelled
              ? interruptionResult(options.stage)
              : {
                  code: code ?? 1,
                  signal,
                  stdout,
                  stderr,
                  timedOut,
                  stdoutTruncated: stdoutDiagnostic.wasTruncated(),
                  stderrTruncated: stderrDiagnostic.wasTruncated(),
                  stdoutLimitExceeded: stdoutExact?.limitExceeded() ?? false,
                };
          // A program that exits with 0 without having taken its whole input
          // did not get the task it reports on (PROCESS_ERROR); a failing
          // exit is the program's own failure.
          const settle = () => {
            if (stdinError && code === 0 && !cancelled) {
              rejectPromise(
                new Error(
                  msg('process.inputNotRead', {
                    error: stdinError.code ?? stdinError.message,
                  }),
                ),
              );
              return;
            }
            resolvePromise(outcome());
          };
          if (!options.killProcessGroupOnExit) {
            release();
            settle();
            return;
          }
          // The process check settles the run; until then no other process
          // starts.
          (processCheck ?? Promise.resolve({ status: 'unavailable' }))
            .catch(() => ({ status: 'unavailable' }))
            .then((check) => {
              release();
              if (check.status === 'clean') {
                settle();
                return;
              }
              rejectPromise(
                new AgentWorkflowError(
                  check.status === 'survived'
                    ? msg('implementer.processSurvived', {
                        pids: check.pids.join(', '),
                      })
                    : check.status === 'changed'
                      ? msg('implementer.processIdentityChanged', {
                          pids: check.pids.join(', '),
                        })
                      : msg('implementer.processCheckUnavailable'),
                  {
                    code: 'IMPLEMENTER_PROCESS_SURVIVED',
                    stage: options.stage,
                    diagnostic: outcome(),
                  },
                ),
              );
            });
        });

        if (options.input !== undefined) child.stdin?.end(options.input);
        else child.stdin?.end();

        if (options.timeoutMs) {
          timeoutTimer = setTimer(() => {
            timedOut = true;
            stopEntry(entry, 'SIGINT');
          }, options.timeoutMs);
        }
      });
    },
    cancel() {
      if (cancelled) return;
      cancelled = true;
      abortController.abort();
      stopActive('SIGINT');
    },
    isCancelled() {
      return cancelled;
    },
    hasActiveProcess() {
      return active.size > 0;
    },
    signal: abortController.signal,
  };
}

function conciseProcessFailure(result) {
  const value = redactSensitive(
    result.stderr ||
      result.stdout ||
      msg('process.exitCode', { code: result.code }),
  ).trim();
  return value.length > 1_000 ? `${value.slice(0, 1_000)}…` : value;
}

// A profile name for an error message. JSON.stringify throws for a BigInt
// or a cyclic object, which must still stop with INVALID_REVIEW_PROFILE;
// such a value is described by its type alone.
function describeProfileName(value) {
  try {
    return JSON.stringify(value);
  } catch {
    return `<${typeof value}>`;
  }
}

// reviewer: the resolved reviewer section of a profile; default: the core's.
// Without a profile name the reviewer's defaultProfile applies; a name that is
// not a string is unknown, even if it converts to a profile key.
export function resolveReviewProfile(name, reviewer = DEFAULT_REVIEWER) {
  const profile = name === undefined ? reviewer.defaultProfile : name;
  if (
    typeof profile !== 'string' ||
    !Object.hasOwn(reviewer.profiles, profile)
  ) {
    throw new AgentWorkflowError(
      msg('config.unknownReviewProfile', { profile: describeProfileName(profile) }),
      { code: 'INVALID_REVIEW_PROFILE', stage: 'preflight' },
    );
  }
  const attempts = reviewer.profiles[profile];
  return {
    profile,
    attempts,
    fallbackAllowed:
      reviewer.fallbackProfile !== null && profile === reviewer.fallbackProfile,
  };
}

export function isValidCodexModel(value) {
  return codexProvider.isValidModel(value);
}

export function resolveCodexModel(model = DEFAULT_IMPLEMENTER.model) {
  if (!isValidCodexModel(model)) {
    throw new AgentWorkflowError(
      msg('config.invalidImplementerModel'),
      { code: 'INVALID_IMPLEMENTER_MODEL', stage: 'preflight' },
    );
  }
  return model;
}

// allowedEfforts: the implementer allowlist of a profile; default: the core's.
export function resolveSolEffort(
  effort = DEFAULT_IMPLEMENTER.effort,
  allowedEfforts = DEFAULT_IMPLEMENTER.allowedEfforts,
) {
  if (!allowedEfforts.includes(effort)) {
    throw new AgentWorkflowError(
      msg('config.unknownSolEffort', { effort: JSON.stringify(effort) }),
      { code: 'INVALID_IMPLEMENTER_EFFORT', stage: 'preflight' },
    );
  }
  return effort;
}

export function resolveTaskMode(mode = DEFAULT_TASK_MODE) {
  if (!TASK_MODES.includes(mode)) {
    throw new AgentWorkflowError(
      msg('config.invalidTaskMode'),
      { code: 'INVALID_TASK_MODE', stage: 'preflight' },
    );
  }
  return mode;
}

// Only a failed reviewer process without integrity violations, timeout or
// signal may fall back; the adapter classifies its redacted output.
function classifyClaudeFallbackReason(error, adapter = claudeProvider) {
  if (
    !(error instanceof AgentWorkflowError) ||
    error.code !== 'REVIEWER_PROCESS_FAILED' ||
    error.integrityViolations?.length
  ) {
    return undefined;
  }
  const diagnostic = error.diagnostic;
  if (!diagnostic || diagnostic.timedOut || diagnostic.signal) return undefined;
  const text = redactSensitive(
    `${diagnostic.stderr ?? ''}\n${diagnostic.stdout ?? ''}`,
  );
  // Only the known reasons allow a fallback, whatever a module returns.
  try {
    const reason = adapter.reviewer.fallbackReason(text);
    return REVIEW_FALLBACK_REASONS.includes(reason) ? reason : undefined;
  } catch {
    return undefined;
  }
}

async function safeRun(runner, program, args, options, label) {
  try {
    const result = await runner.run(program, args, options);
    if (result.stdoutLimitExceeded) {
      throw new AgentWorkflowError(
        msg('process.stdoutLimit', {
          label,
          limit: options.exactStdoutLimitBytes,
        }),
        {
          code: 'OUTPUT_LIMIT_EXCEEDED',
          stage: options.stage,
          diagnostic: result,
        },
      );
    }
    if (result.code === 130) {
      throw new AgentWorkflowError(msg('run.interrupted'), {
        code: 'INTERRUPTED',
        stage: options.stage,
        diagnostic: result,
      });
    }
    if (result.timedOut) {
      throw new AgentWorkflowError(msg('process.timeout', { label }), {
        code: 'TIMEOUT',
        stage: options.stage,
        diagnostic: result,
      });
    }
    return result;
  } catch (error) {
    if (error instanceof AgentWorkflowError) throw error;
    throw new AgentWorkflowError(
      `${label}: ${redactSensitive(error instanceof Error ? error.message : String(error))}`,
      { code: 'PROCESS_ERROR', stage: options.stage },
    );
  }
}

async function requiredRun(runner, program, args, options, label) {
  const result = await safeRun(runner, program, args, options, label);
  if (result.code !== 0) {
    throw new AgentWorkflowError(`${label}: ${conciseProcessFailure(result)}`, {
      code: 'PROCESS_FAILED',
      stage: options.stage,
      diagnostic: result,
    });
  }
  return result;
}

// What the CLI of an agent process says about its cost and tokens (usage() of
// the provider module), whatever became of the process: only numbers, and
// undefined without any. Tokens count as a pair.
function readUsage(definition, stdout) {
  if (!definition.usage || typeof stdout !== 'string') return undefined;
  const amount = (value) =>
    typeof value === 'number' && value >= 0 && value <= Number.MAX_SAFE_INTEGER
      ? value
      : undefined;
  try {
    const value = definition.usage(stdout) ?? {};
    const { costUsd, inputTokens, outputTokens } = value;
    // A promise is no figure, and a rejected one must not end the process.
    for (const item of [value, costUsd, inputTokens, outputTokens])
      if (types.isPromise(item)) Promise.resolve(item).catch(() => {});
    const cost = amount(costUsd);
    const [input, output] = [amount(inputTokens), amount(outputTokens)];
    const found = {
      ...(cost === undefined ? {} : { costUsd: cost }),
      ...(input === undefined || output === undefined
        ? {}
        : { inputTokens: input, outputTokens: output }),
    };
    return Object.keys(found).length > 0 ? found : undefined;
  } catch {
    return undefined;
  }
}

// Runs an agent process and hands its usage to onUsage, also when it failed.
async function runWithUsage(definition, onUsage, run) {
  let stdout;
  try {
    const result = await run();
    stdout = result.stdout;
    return result;
  } catch (error) {
    stdout = error?.diagnostic?.stdout;
    throw error;
  } finally {
    const usage = readUsage(definition, stdout);
    if (usage) onUsage(usage);
  }
}

// The usage of one process of a session whose figures cover the whole session.
// A lower figure than before is not such a total: it stands for itself.
function usageSince(usage, before = {}) {
  return Object.fromEntries(
    Object.entries(usage).map(([key, value]) => [
      key,
      value >= before[key] ? value - before[key] : value,
    ]),
  );
}

// The sum of the attempts of a role: how many there were, how many of them have
// a cost and tokens, and null for what none of them has.
function sumAttempts(attempts) {
  const sum = (key) => {
    const known = attempts.map(({ usage }) => usage?.[key]).filter((value) => value !== undefined);
    return { count: known.length, value: known.length > 0 ? known.reduce((a, b) => a + b) : null };
  };
  const [cost, input, output] = ['costUsd', 'inputTokens', 'outputTokens'].map(sum);
  return {
    attempts: attempts.length,
    attemptsWithCost: cost.count,
    costUsd: cost.value,
    attemptsWithTokens: input.count,
    inputTokens: input.value,
    outputTokens: output.value,
  };
}

// Adds two values of the same shape number by number; null is unknown.
function addUsage(left, right) {
  if (left === null || left === undefined) return right;
  if (right === null || right === undefined) return left;
  if (typeof left === 'number') return left + right;
  return Object.fromEntries(
    Object.keys(right).map((key) => [key, addUsage(left[key], right[key])]),
  );
}

async function requiredGitRun(
  runner,
  args,
  { exactStdoutLimitBytes = MAX_GIT_SCALAR_BYTES, ...options },
  label,
) {
  return requiredRun(
    runner,
    'git',
    args,
    { ...options, exactStdoutLimitBytes },
    label,
  );
}

function assertNotCancelled(runner, stage) {
  if (runner.isCancelled?.()) {
    throw new AgentWorkflowError(msg('run.interrupted'), {
      code: 'INTERRUPTED',
      stage,
    });
  }
}

function pathIsInside(root, candidate) {
  const fromRoot = relative(root, candidate);
  return (
    fromRoot !== '' &&
    fromRoot !== '..' &&
    !fromRoot.startsWith(`..${sep}`) &&
    !isAbsolute(fromRoot)
  );
}

async function resolveRepositoryRoot({
  runner,
  repositoryRoot,
  invocationCwd,
}) {
  const result = await requiredGitRun(
    runner,
    ['rev-parse', '--show-toplevel'],
    { cwd: invocationCwd, stage: 'preflight' },
    msg('git.repositoryUnknown'),
  );
  const [actual, expected] = await Promise.all([
    realpath(result.stdout.trim()),
    realpath(repositoryRoot),
  ]);
  if (actual !== expected) {
    throw new AgentWorkflowError(
      msg('git.wrongRepository', { path: JSON.stringify(actual) }),
      { code: 'WRONG_REPOSITORY', stage: 'preflight' },
    );
  }
  return expected;
}

async function readBranch(runner, cwd, stage = 'preflight') {
  const result = await requiredGitRun(
    runner,
    ['branch', '--show-current'],
    { cwd, stage },
    msg('git.branchUnreadable'),
  );
  const branch = result.stdout.trim();
  if (!branch) {
    throw new AgentWorkflowError(msg('git.detachedHead'), {
      code: 'DETACHED_HEAD',
      stage,
    });
  }
  return branch;
}

async function readHead(runner, cwd, stage = 'preflight') {
  return (
    await requiredGitRun(
      runner,
      ['rev-parse', 'HEAD'],
      { cwd, stage },
      msg('git.headUnreadable'),
    )
  ).stdout.trim();
}

// Always the repository's own index (explicit env), also when the core runs
// its other Git commands with a private index (withCoreGitIndex).
async function assertNoStagedChanges(runner, cwd, stage = 'preflight') {
  const result = await requiredGitRun(
    runner,
    ['diff', '--cached', '--name-only', '-z'],
    {
      cwd,
      env: process.env,
      stage,
      exactStdoutLimitBytes: MAX_GIT_PATH_LIST_BYTES,
    },
    msg('git.stagedUnreadable'),
  );
  if (result.stdout.split('\0').some(Boolean)) {
    throw new AgentWorkflowError(
      msg('git.stagedChanges'),
      {
        code: 'STAGED_CHANGES',
        stage,
      },
    );
  }
}

async function assertGitIdentityStable({ runner, cwd, branch, head, stage }) {
  const currentBranch = await readBranch(runner, cwd, stage);
  const currentHead = await readHead(runner, cwd, stage);
  if (currentBranch !== branch || currentHead !== head) {
    throw new AgentWorkflowError(
      msg('git.identityChanged', { stage }),
      { code: 'UNEXPECTED_GIT_MUTATION', stage },
    );
  }
  await assertNoStagedChanges(runner, cwd, stage);
}

// Fingerprint of the Git state outside the working tree that a writer whose
// sandbox lets commands write in the Git directory could change without
// moving the branch or HEAD and without staging: refs with their values,
// selected files (configuration, packed refs, HEAD, alternates), the trees
// info/ and hooks/ with modes and contents, the top-level entries of the Git
// directories, the index entries (mode, object ID, stage, path) and flags
// (skip-worktree, assume-unchanged), and the object directory by metadata
// (readGitObjectEntries). One SHA-256 per part, so a change names the parts
// that moved.
const MAX_GIT_FINGERPRINT_ENTRIES = 4_096;
const MAX_GIT_FINGERPRINT_BYTES = 16 * 1024 * 1024;
const MAX_GIT_OBJECT_ENTRIES = 262_144;
const MAX_NEW_LOOSE_OBJECT_BYTES = 64 * 1024 * 1024;
const LOOSE_OBJECT_PATH = /^[0-9a-f]{2}\/(?:[0-9a-f]{38}|[0-9a-f]{62})$/;
const LOOSE_OBJECT_DIRECTORY = /^[0-9a-f]{2}$/;
const GIT_FINGERPRINT_COMMON_FILES = Object.freeze([
  'config',
  'packed-refs',
  'shallow',
  join('objects', 'info', 'alternates'),
]);
const GIT_FINGERPRINT_PRIVATE_FILES = Object.freeze([
  'HEAD',
  'config.worktree',
  'commondir',
]);

async function hashGitPath(hash, root, relativePath, budget, stage) {
  const absolute = relativePath ? join(root, relativePath) : root;
  let stats;
  try {
    stats = await lstat(absolute);
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
    hash.update(`${relativePath}\0missing\0`);
    return;
  }
  budget.entries += 1;
  if (stats.isFile()) budget.bytes += stats.size;
  if (
    budget.entries > MAX_GIT_FINGERPRINT_ENTRIES ||
    budget.bytes > MAX_GIT_FINGERPRINT_BYTES
  ) {
    throw new AgentWorkflowError(
      msg('git.directoryTooLarge'),
      { code: 'INTEGRITY_CHECK_FAILED', stage },
    );
  }
  const mode = (stats.mode & 0o7777).toString(8);
  if (stats.isSymbolicLink()) {
    hash.update(`${relativePath}\0link\0${await readlink(absolute)}\0`);
  } else if (stats.isDirectory()) {
    hash.update(`${relativePath}\0dir\0${mode}\0`);
    for (const name of (await readdir(absolute)).sort()) {
      await hashGitPath(
        hash,
        root,
        relativePath ? join(relativePath, name) : name,
        budget,
        stage,
      );
    }
  } else if (stats.isFile()) {
    const content = await readFile(absolute);
    hash
      .update(`${relativePath}\0file\0${mode}\0${content.length}\0`)
      .update(content)
      .update('\0');
  } else {
    hash.update(`${relativePath}\0other\0`);
  }
}

// Parts read from the file system only, so that a changed configuration,
// attributes file or hook is detected before the core runs Git again.
async function readGitFileParts({ gitDirectory, commonDirectory, stage }) {
  const budget = { entries: 0, bytes: 0 };
  const directories =
    gitDirectory === commonDirectory
      ? [commonDirectory]
      : [commonDirectory, gitDirectory];
  const parts = {};
  const entries = createHash('sha256');
  for (const [position, directory] of directories.entries()) {
    const names = (await readdir(directory, { withFileTypes: true }))
      .map((entry) => {
        const type = entry.isSymbolicLink()
          ? 'link'
          : entry.isDirectory()
            ? 'dir'
            : 'file';
        return `${entry.name}\0${type}`;
      })
      .sort();
    entries.update(`${position}\0${names.join('\0')}\0`);
  }
  parts.entries = entries.digest('hex');
  const files = createHash('sha256');
  for (const name of GIT_FINGERPRINT_COMMON_FILES)
    await hashGitPath(files, commonDirectory, name, budget, stage);
  for (const name of GIT_FINGERPRINT_PRIVATE_FILES)
    await hashGitPath(files, gitDirectory, name, budget, stage);
  parts.files = files.digest('hex');
  const info = createHash('sha256');
  for (const directory of directories)
    await hashGitPath(info, join(directory, 'info'), '', budget, stage);
  parts.info = info.digest('hex');
  const hooks = createHash('sha256');
  await hashGitPath(hooks, join(commonDirectory, 'hooks'), '', budget, stage);
  parts.hooks = hooks.digest('hex');
  return parts;
}

// Every entry under objects/ by metadata, without reading contents: a file
// by type, mode, size, inode, change and modification time (rewriting or
// replacing it changes them); a directory by type, mode and inode only, as
// adding an object changes its times.
async function readGitObjectEntries(commonDirectory, stage) {
  const root = join(commonDirectory, 'objects');
  const entries = new Map();
  const visit = async (path) => {
    const absolute = path ? join(root, path) : root;
    const stats = await lstat(absolute, { bigint: true });
    if (entries.size >= MAX_GIT_OBJECT_ENTRIES) {
      throw new AgentWorkflowError(
        msg('git.objectsTooLarge'),
        { code: 'INTEGRITY_CHECK_FAILED', stage },
      );
    }
    const mode = (stats.mode & 0o7777n).toString(8);
    if (stats.isDirectory()) {
      entries.set(path, `dir\0${mode}\0${stats.ino}`);
      for (const name of (await readdir(absolute)).sort())
        await visit(path ? `${path}/${name}` : name);
      return;
    }
    const type = stats.isFile()
      ? 'file'
      : stats.isSymbolicLink()
        ? 'link'
        : 'other';
    entries.set(
      path,
      `${type}\0${mode}\0${stats.size}\0${stats.ino}\0${stats.ctimeNs}\0${stats.mtimeNs}`,
    );
  };
  await visit('');
  return entries;
}

// A loose object is valid when its inflated content hashes to its path
// (SHA-1 or SHA-256 by the length of the name).
async function looseObjectValid(root, path, budget) {
  const compressed = await readFile(join(root, path));
  budget.bytes += compressed.length;
  if (budget.bytes > MAX_NEW_LOOSE_OBJECT_BYTES) return false;
  let content;
  try {
    content = inflateSync(compressed, {
      maxOutputLength: MAX_NEW_LOOSE_OBJECT_BYTES,
    });
  } catch {
    return false;
  }
  const name = path.replace('/', '');
  return (
    createHash(name.length === 40 ? 'sha1' : 'sha256')
      .update(content)
      .digest('hex') === name
  );
}

// Entries present before the round must be unchanged. New ones are allowed
// only as loose-object directories and valid loose objects: such an object
// has the content its ID names, so it cannot change what an existing ID
// resolves to. Any other change (packs, objects/info, a rewritten or
// freshened object) stops the run.
async function assertGitObjectsUnchanged({ commonDirectory, baseline, stage }) {
  const current = await readGitObjectEntries(commonDirectory, stage);
  let changed = [...baseline].some(
    ([path, value]) => current.get(path) !== value,
  );
  const budget = { bytes: 0 };
  for (const [path, value] of current) {
    if (changed) break;
    if (baseline.has(path)) continue;
    if (value.startsWith('dir\0') && LOOSE_OBJECT_DIRECTORY.test(path))
      continue;
    changed =
      !value.startsWith('file\0') ||
      !LOOSE_OBJECT_PATH.test(path) ||
      !(await looseObjectValid(join(commonDirectory, 'objects'), path, budget));
  }
  if (changed) throw gitMutationError(['objects'], stage);
}

// Read with the repository's own index (explicit env), also when the core
// runs its other Git commands with a private index.
async function readGitCommandParts({ runner, cwd, stage }) {
  const refs = await requiredGitRun(
    runner,
    [
      'for-each-ref',
      '--format=%(refname)%00%(objectname)%00%(symref)',
    ],
    {
      cwd,
      env: process.env,
      stage,
      exactStdoutLimitBytes: MAX_GIT_PATH_LIST_BYTES,
    },
    msg('git.refsUnreadable'),
  );
  const index = await requiredGitRun(
    runner,
    ['ls-files', '-v', '-z'],
    {
      cwd,
      env: process.env,
      stage,
      exactStdoutLimitBytes: MAX_GIT_PATH_LIST_BYTES,
    },
    msg('git.indexFlagsUnreadable'),
  );
  const indexEntries = await requiredGitRun(
    runner,
    ['ls-files', '-s', '-z'],
    {
      cwd,
      env: process.env,
      stage,
      exactStdoutLimitBytes: MAX_GIT_PATH_LIST_BYTES,
    },
    msg('git.indexEntriesUnreadable'),
  );
  return {
    refs: createHash('sha256').update(refs.stdout).digest('hex'),
    indexEntries: createHash('sha256')
      .update(indexEntries.stdout)
      .digest('hex'),
    // Tag H: a plain cached entry; any other tag is a flag or state.
    indexFlags: createHash('sha256')
      .update(
        parseNullSeparated(index.stdout)
          .filter((entry) => !entry.startsWith('H '))
          .sort()
          .join('\0'),
      )
      .digest('hex'),
  };
}

// Before the round: the Git directories (resolved once) and all parts.
async function readGitDirectoryFingerprint({ runner, cwd, stage }) {
  const gitScalar = async (args) =>
    (
      await requiredGitRun(
        runner,
        args,
        { cwd, stage },
        msg('git.directoryUnreadable'),
      )
    ).stdout.trim();
  const [gitDirectory, commonDirectory] = await Promise.all([
    realpath(await gitScalar(['rev-parse', '--absolute-git-dir'])),
    realpath(resolve(cwd, await gitScalar(['rev-parse', '--git-common-dir']))),
  ]);
  return {
    gitDirectory,
    commonDirectory,
    parts: {
      ...(await readGitFileParts({ gitDirectory, commonDirectory, stage })),
      ...(await readGitCommandParts({ runner, cwd, stage })),
    },
    objects: await readGitObjectEntries(commonDirectory, stage),
  };
}

// Right after the round the run stops before the gates; a change found by
// a later check (assertImplementerStateStillUnchanged) names its stage.
function gitMutationError(changed, stage) {
  return new AgentWorkflowError(
    stage === 'post-implementer'
      ? msg('implementer.gitStateChanged', { changed: changed.join(', ') })
      : msg('implementer.gitStateChangedLater', {
          changed: changed.join(', '),
          stage,
        }),
    { code: 'UNEXPECTED_GIT_MUTATION', stage },
  );
}

function throwChangedGitParts(baseline, current, stage) {
  const changed = Object.keys(current).filter(
    (part) => baseline[part] !== current[part],
  );
  if (changed.length > 0) throw gitMutationError(changed, stage);
}

// After the round: the file parts and the object directory first; Git runs
// only when they are unchanged.
async function assertGitDirectoryUnchanged({ runner, cwd, baseline, stage }) {
  const { gitDirectory, commonDirectory, parts, objects } = baseline;
  throwChangedGitParts(
    parts,
    await readGitFileParts({ gitDirectory, commonDirectory, stage }),
    stage,
  );
  await assertGitObjectsUnchanged({
    commonDirectory,
    baseline: objects,
    stage,
  });
  throwChangedGitParts(
    parts,
    await readGitCommandParts({ runner, cwd, stage }),
    stage,
  );
}

// Directories the implementer CLI creates in the working directory (e.g.
// .claude/.cc-writes of Claude Code). Before a round each must be missing or
// an empty directory reached without symbolic links; after the round it must
// again be missing or empty, and an empty one created in the round is
// removed, with its parents that did not exist before the round and are
// empty (one that existed before is kept). Anything else stops the run:
// files there could be hidden
// from the other checks when Git ignores the path.
function scratchDirectoryError(directory, stage) {
  return new AgentWorkflowError(
    msg('implementer.scratchNotEmpty', { path: JSON.stringify(directory) }),
    { code: 'IMPLEMENTER_SCRATCH_NOT_EMPTY', stage },
  );
}

async function scratchDirectoryPresent(repositoryRoot, directory, stage) {
  let current = repositoryRoot;
  for (const segment of directory.split('/')) {
    current = join(current, segment);
    let stats;
    try {
      stats = await lstat(current);
    } catch (error) {
      if (error?.code === 'ENOENT') return false;
      throw error;
    }
    if (!stats.isDirectory()) throw scratchDirectoryError(directory, stage);
  }
  if ((await readdir(current)).length > 0)
    throw scratchDirectoryError(directory, stage);
  return true;
}

async function readScratchDirectoryBaseline({
  repositoryRoot,
  directories,
  stage,
}) {
  const baseline = [];
  for (const directory of directories) {
    const existed = await scratchDirectoryPresent(
      repositoryRoot,
      directory,
      stage,
    );
    const parents = [];
    for (
      let parent = dirname(directory);
      parent !== '.';
      parent = dirname(parent)
    ) {
      parents.push({
        path: parent,
        existed: await lstat(join(repositoryRoot, parent)).then(
          () => true,
          () => false,
        ),
      });
    }
    baseline.push({ directory, existed, parents });
  }
  return baseline;
}

async function removeScratchDirectories({ repositoryRoot, baseline, stage }) {
  for (const { directory, existed, parents } of baseline) {
    if (
      (await scratchDirectoryPresent(repositoryRoot, directory, stage)) &&
      !existed
    ) {
      try {
        await rmdir(join(repositoryRoot, directory));
      } catch {
        throw scratchDirectoryError(directory, stage);
      }
    }
    for (const { path, existed } of parents) {
      if (existed) break;
      try {
        await rmdir(join(repositoryRoot, path));
      } catch {
        // Not empty or missing: its contents go through the other checks.
        break;
      }
    }
  }
}

// State checked around each round for providers that declare it
// (gitDirectoryWritable, scratchDirectories) and for every provider module
// from a profile (implementerStateChecks); undefined for codex, so its
// rounds run as before.
async function readImplementerStateBaseline({
  runner,
  repositoryRoot,
  adapter,
  stage,
}) {
  const { gitDirectoryWritable, scratchDirectories } =
    implementerStateChecks(adapter);
  if (!gitDirectoryWritable && scratchDirectories.length === 0)
    return undefined;
  return {
    scratch: await readScratchDirectoryBaseline({
      repositoryRoot,
      directories: scratchDirectories,
      stage,
    }),
    git: gitDirectoryWritable
      ? await readGitDirectoryFingerprint({ runner, cwd: repositoryRoot, stage })
      : undefined,
  };
}

async function assertImplementerStateUnchanged({
  runner,
  repositoryRoot,
  baseline,
  stage,
}) {
  const failures = [];
  try {
    await removeScratchDirectories({
      repositoryRoot,
      baseline: baseline.scratch,
      stage,
    });
  } catch (error) {
    failures.push(error);
  }
  if (baseline.git) {
    try {
      await assertGitDirectoryUnchanged({
        runner,
        cwd: repositoryRoot,
        baseline: baseline.git,
        stage,
      });
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) {
    let error = failures[0];
    for (const additional of failures.slice(1)) {
      error = appendIntegrityViolation(error, additional);
    }
    throw error;
  }
}

// The private index against a new one built from HEAD (HEAD is checked to
// be unchanged): the same entries (mode, object ID, stage, path) and flags.
// The core never changes its entries after the build, so a difference is a
// write by another process. The index in use is kept; the new one removed.
async function assertCoreGitIndexUnchanged({ state, runner, cwd, stage }) {
  if (!state.index) {
    throw new AgentWorkflowError(msg('git.privateIndexMissing'), {
      code: 'INTEGRITY_CHECK_FAILED',
      stage,
    });
  }
  const fresh = await createCoreGitIndex({ runner, cwd, stage });
  try {
    const read = async (env, args, label) =>
      (
        await requiredGitRun(
          runner,
          args,
          { cwd, env, stage, exactStdoutLimitBytes: MAX_GIT_PATH_LIST_BYTES },
          label,
        )
      ).stdout;
    const flags = (text) =>
      parseNullSeparated(text)
        .filter((entry) => !entry.startsWith('H '))
        .sort()
        .join('\0');
    for (const [args, label, normalize] of [
      [['ls-files', '-s', '-z'], msg('git.indexEntriesUnreadable'), String],
      [['ls-files', '-v', '-z'], msg('git.indexFlagsUnreadable'), flags],
    ]) {
      const current = normalize(await read(state.index.env, args, label));
      const expected = normalize(await read(fresh.env, args, label));
      if (current !== expected) throw gitMutationError(['privateIndex'], stage);
    }
  } finally {
    await rm(fresh.directory, { recursive: true, force: true }).catch(() => {});
  }
}

// Checks after the gates: the CLI has exited, but a process it left behind could still
// write. After the gates (before the reviewer's snapshot or the report of a
// run without review) and again before the final report, the Git directory
// is compared with the baseline of the round and the private index with a
// new one; a difference stops the run (UNEXPECTED_GIT_MUTATION). For
// providers checked around the round only (implementerStateChecks).
async function assertImplementerStateStillUnchanged({
  runner,
  repositoryRoot,
  baseline,
  coreGitIndex,
  stage,
}) {
  if (baseline.git)
    await assertGitDirectoryUnchanged({
      runner,
      cwd: repositoryRoot,
      baseline: baseline.git,
      stage,
    });
  if (coreGitIndex)
    await assertCoreGitIndexUnchanged({
      state: coreGitIndex,
      runner,
      cwd: repositoryRoot,
      stage,
    });
}

// Repository layouts the Git directory fingerprint does not cover, refused
// before any process of a provider that declares gitDirectoryWritable (or
// any provider module from a profile): a
// .git file (linked worktree, submodule) or a Git directory elsewhere,
// submodules (.gitmodules, repositories under modules/), linked worktrees
// (worktrees/) and object alternates, whose objects lie outside the
// fingerprinted directory.
async function assertImplementerRepositoryLayout({ runner, cwd, adapter }) {
  if (!implementerStateChecks(adapter).gitDirectoryWritable) return;
  const refuse = (reason) => {
    throw new AgentWorkflowError(
      msg('implementer.layout', { program: adapter.program, reason }),
      { code: 'IMPLEMENTER_PREFLIGHT_FAILED', stage: 'preflight' },
    );
  };
  const present = (path) =>
    lstat(path).catch((error) => {
      if (error?.code === 'ENOENT') return undefined;
      throw error;
    });
  const dotGit = join(cwd, '.git');
  if (!(await present(dotGit))?.isDirectory())
    refuse(msg('implementer.layoutDotGit'));
  if (await present(join(cwd, '.gitmodules')))
    refuse(msg('implementer.layoutGitmodules'));
  const gitScalar = async (args) =>
    (
      await requiredGitRun(
        runner,
        args,
        { cwd, stage: 'preflight' },
        msg('git.directoryUnreadable'),
      )
    ).stdout.trim();
  const expected = await realpath(dotGit);
  const gitDirectory = await realpath(
    await gitScalar(['rev-parse', '--absolute-git-dir']),
  );
  const commonDirectory = await realpath(
    resolve(cwd, await gitScalar(['rev-parse', '--git-common-dir'])),
  );
  if (gitDirectory !== expected || commonDirectory !== expected)
    refuse(msg('implementer.layoutGitDirectory'));
  for (const name of ['modules', 'worktrees']) {
    const stats = await present(join(commonDirectory, name));
    if (
      stats &&
      (!stats.isDirectory() ||
        (await readdir(join(commonDirectory, name))).length > 0)
    )
      refuse(msg('implementer.layoutEntries', { name }));
  }
  if (await present(join(commonDirectory, 'objects', 'info', 'alternates')))
    refuse(msg('implementer.layoutAlternates'));
  // The fingerprint reads these entries as plain files and directories: a
  // symbolic link would be hashed by its target path only, and changes
  // behind it would go unseen.
  for (const name of [
    ...GIT_FINGERPRINT_COMMON_FILES,
    ...GIT_FINGERPRINT_PRIVATE_FILES,
    'index',
    'refs',
    'logs',
  ]) {
    if ((await present(join(commonDirectory, name)))?.isSymbolicLink())
      refuse(msg('implementer.layoutSymlink', { path: JSON.stringify(name) }));
  }
  for (const name of ['objects', 'info', 'hooks']) {
    const link = await findSymbolicLink(join(commonDirectory, name));
    if (link !== undefined)
      refuse(
        msg('implementer.layoutSymlink', {
          path: JSON.stringify(link ? `${name}/${link}` : name),
        }),
      );
  }
}

// The first symbolic link at or below path (relative; '' for path itself),
// or undefined; a missing path has none. Reads directory entries only.
async function findSymbolicLink(path) {
  let stats;
  try {
    stats = await lstat(path);
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined;
    throw error;
  }
  if (stats.isSymbolicLink()) return '';
  if (!stats.isDirectory()) return undefined;
  const pending = [''];
  let entries = 0;
  while (pending.length > 0) {
    const relativePath = pending.pop();
    for (const entry of await readdir(
      relativePath ? join(path, relativePath) : path,
      { withFileTypes: true },
    )) {
      entries += 1;
      if (entries > MAX_GIT_OBJECT_ENTRIES) {
        throw new AgentWorkflowError(msg('git.objectsTooLarge'), {
          code: 'INTEGRITY_CHECK_FAILED',
          stage: 'preflight',
        });
      }
      const child = relativePath ? `${relativePath}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) return child;
      if (entry.isDirectory()) pending.push(child);
    }
  }
  return undefined;
}

// For a provider that declares gitDirectoryWritable the core does not trust
// the repository index, which a round could rewrite: its Git commands
// (diffs and path lists for the reviewer, gates, the secret scan, manifests,
// snapshots) run with a private index built from HEAD and refreshed against
// the working tree, in a new directory outside the repository, with replace
// refs off. Built in the preflight and again after every round, once the
// fingerprint has passed; the fingerprint itself reads the repository index.
async function createCoreGitIndex({ runner, cwd, stage }) {
  const directory = await mkdtemp(join(tmpdir(), 'ringi-git-index-'));
  const env = {
    ...process.env,
    GIT_INDEX_FILE: join(directory, 'index'),
    GIT_NO_REPLACE_OBJECTS: '1',
  };
  try {
    await requiredGitRun(
      runner,
      ['read-tree', 'HEAD'],
      { cwd, env, stage },
      msg('git.privateIndexBuild'),
    );
    await requiredGitRun(
      runner,
      ['update-index', '-q', '--refresh'],
      { cwd, env, stage },
      msg('git.privateIndexRefresh'),
    );
  } catch (error) {
    await rm(directory, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
  return { directory, env };
}

async function removeCoreGitIndex(state) {
  const previous = state.index;
  state.index = undefined;
  if (previous)
    await rm(previous.directory, { recursive: true, force: true });
}

async function refreshCoreGitIndex({ state, runner, cwd, stage }) {
  await removeCoreGitIndex(state);
  state.index = await createCoreGitIndex({ runner, cwd, stage });
}

// The runner whose processes belong to one concurrency group (see
// createProcessRunner): the processes of review lanes, which may run
// together but never with a process outside the group.
function withConcurrencyGroup(runner, group) {
  return new Proxy(runner, {
    get(target, key) {
      if (key === 'run') {
        return (program, args, options = {}) =>
          target.run(program, args, { ...options, concurrencyGroup: group });
      }
      const value = Reflect.get(target, key);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

// The runner with the private index for Git commands that pass no env of
// their own. Without a private index (removed, or its rebuild failed) such a
// command is refused, never run with the repository index.
function withCoreGitIndex(runner, state) {
  return new Proxy(runner, {
    get(target, key) {
      if (key === 'run') {
        return (program, args, options = {}) => {
          if (program !== 'git' || options.env !== undefined)
            return target.run(program, args, options);
          if (!state.index)
            return Promise.reject(
              new AgentWorkflowError(msg('git.privateIndexMissing'), {
                code: 'INTEGRITY_CHECK_FAILED',
                stage: options.stage,
              }),
            );
          return target.run(program, args, { ...options, env: state.index.env });
        };
      }
      const value = Reflect.get(target, key);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

function normalizeHeading(value) {
  return value.trim().toLocaleLowerCase('pl-PL').replace(/\s+/g, ' ');
}

// Headings that match an alias of the task schema are stored under the
// canonical section name. Headings inside fenced code blocks (the same fence
// rule as markdownHeadings) are not sections; the block stays part of the
// section it stands in, and an unclosed block hides the rest of the file.
function parseMarkdownSections(markdown, taskSchema) {
  const headings = [];
  const lines = markdownLines(markdown);
  let lineIndex = 0;
  const pattern = /^(#{2,6})\s+(.+?)\s*$/gm;
  let match;
  while ((match = pattern.exec(markdown))) {
    while (lines[lineIndex + 1]?.start <= match.index) lineIndex += 1;
    if (lines[lineIndex].fenced) {
      // Resume right after the match start rather than after the match
      // (defensive).
      pattern.lastIndex = match.index + 1;
      continue;
    }
    const title = normalizeHeading(match[2]);
    const alias = Object.hasOwn(taskSchema.aliases, title);
    headings.push({
      title: alias ? taskSchema.aliases[title] : title,
      alias,
      level: match[1].length,
      start: pattern.lastIndex,
      headingStart: match.index,
    });
  }
  // A section written under an alias must not appear again, under its
  // canonical name or another alias; the parser never picks one silently.
  // Under the default en schema a repeated canonical section heading is
  // rejected the same way; other headings (e.g. two "### Notes") and other
  // schemas keep their earlier behaviour (the last one wins).
  const strictSections = STRICT_DUPLICATE_TASK_SCHEMAS.has(taskSchema)
    ? new Set([...taskSchema.requiredSections, ...taskSchema.optionalSections])
    : new Set();
  for (const { title } of headings.filter(
    (heading) => heading.alias || strictSections.has(heading.title),
  )) {
    if (headings.filter((heading) => heading.title === title).length > 1) {
      throw new AgentWorkflowError(
        msg('task.duplicateSection', { title }),
        { code: 'INVALID_TASK', stage: 'preflight' },
      );
    }
  }
  const sections = new Map();
  for (let index = 0; index < headings.length; index += 1) {
    const heading = headings[index];
    const end = headings[index + 1]?.headingStart ?? markdown.length;
    sections.set(heading.title, markdown.slice(heading.start, end).trim());
  }
  return { sections, headings };
}

function extractRequestedChecks(section, definitions, defaults) {
  const requested = [];
  for (const match of section.matchAll(/`([^`\r\n]+)`/g)) {
    const command = match[1].trim().replace(/\s+/g, ' ');
    if (command) requested.push(command);
  }
  if (requested.length === 0) {
    throw new AgentWorkflowError(
      msg('task.checksBackticks'),
      { code: 'INVALID_TASK', stage: 'preflight' },
    );
  }
  for (const command of requested) {
    if (!Object.hasOwn(definitions, command)) {
      throw new AgentWorkflowError(
        msg('task.unsupportedCheck', { command: JSON.stringify(command) }),
        { code: 'UNSUPPORTED_CHECK', stage: 'preflight' },
      );
    }
  }
  return [...new Set([...defaults, ...requested])];
}

function extractReviewFilePaths(section) {
  if (!section?.trim()) {
    throw new AgentWorkflowError(
      msg('task.reviewFilesRequired'),
      { code: 'INVALID_ANALYSIS_REVIEW_FILES', stage: 'preflight' },
    );
  }
  const paths = [];
  for (const line of section.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const match = line.match(/^\s*[-*]\s+`([^`]+)`[.;]?\s*$/);
    if (!match) {
      throw new AgentWorkflowError(
        msg('task.reviewFilesBackticks'),
        { code: 'INVALID_ANALYSIS_REVIEW_FILES', stage: 'preflight' },
      );
    }
    const path = match[1];
    const segments = path.split('/');
    if (
      !path ||
      path.length > 500 ||
      isAbsolute(path) ||
      /^[A-Za-z]:/.test(path) ||
      path.includes('\\') ||
      path.includes('\0') ||
      /[*?\[\]{}!]/.test(path) ||
      isSuspiciousSecretPath(path) ||
      segments.some(
        (segment) =>
          !segment ||
          segment === '.' ||
          segment === '..' ||
          ['.git', '.review-context', STATE_DIRECTORY].includes(segment),
      )
    ) {
      throw new AgentWorkflowError(
        msg('task.reviewFilesNonCanonical'),
        { code: 'INVALID_ANALYSIS_REVIEW_FILES', stage: 'preflight' },
      );
    }
    paths.push(path);
  }
  if (paths.length === 0 || paths.length > MAX_ANALYSIS_REVIEW_FILES) {
    throw new AgentWorkflowError(
      msg('task.reviewFilesCount', { max: MAX_ANALYSIS_REVIEW_FILES }),
      { code: 'INVALID_ANALYSIS_REVIEW_FILES', stage: 'preflight' },
    );
  }
  if (new Set(paths).size !== paths.length) {
    throw new AgentWorkflowError(
      msg('task.reviewFilesDuplicate'),
      { code: 'INVALID_ANALYSIS_REVIEW_FILES', stage: 'preflight' },
    );
  }
  return paths;
}

async function validateAnalysisReviewFiles({ repositoryRoot, paths }) {
  const root = await realpath(repositoryRoot);
  const validated = [];
  const actualPaths = new Set();
  const inodes = new Set();
  let totalBytes = 0;
  for (const path of paths) {
    let current = root;
    for (const segment of path.split('/')) {
      current = join(current, segment);
      const metadata = await lstat(current).catch((error) => {
        if (error?.code === 'ENOENT') return undefined;
        throw error;
      });
      if (!metadata) {
        throw new AgentWorkflowError(
          msg('task.reviewFileMissing', { path: JSON.stringify(path) }),
          { code: 'INVALID_ANALYSIS_REVIEW_FILES', stage: 'preflight' },
        );
      }
      if (metadata.isSymbolicLink()) {
        throw new AgentWorkflowError(
          msg('task.reviewFileLink', { path: JSON.stringify(path) }),
          { code: 'INVALID_ANALYSIS_REVIEW_FILES', stage: 'preflight' },
        );
      }
    }
    let handle;
    let metadata;
    let content;
    try {
      handle = await open(
        current,
        fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0),
      );
      metadata = await handle.stat();
      content = await handle.readFile();
    } catch {
      throw new AgentWorkflowError(
        msg('task.reviewFileUnsafe', { path: JSON.stringify(path) }),
        { code: 'INVALID_ANALYSIS_REVIEW_FILES', stage: 'preflight' },
      );
    } finally {
      await handle?.close().catch(() => {});
    }
    const currentMetadata = await lstat(current).catch(() => undefined);
    if (
      !metadata.isFile() ||
      !currentMetadata?.isFile() ||
      currentMetadata.isSymbolicLink() ||
      currentMetadata.dev !== metadata.dev ||
      currentMetadata.ino !== metadata.ino ||
      currentMetadata.size !== metadata.size ||
      metadata.size > MAX_FILE_BYTES ||
      content.length !== metadata.size
    ) {
      throw new AgentWorkflowError(
        msg('task.reviewFileSize', { path: JSON.stringify(path) }),
        { code: 'INVALID_ANALYSIS_REVIEW_FILES', stage: 'preflight' },
      );
    }
    const actual = await realpath(current);
    if (!pathIsInside(root, actual) || relative(root, actual) !== path) {
      throw new AgentWorkflowError(
        msg('task.reviewFileNonCanonical', { path: JSON.stringify(path) }),
        { code: 'INVALID_ANALYSIS_REVIEW_FILES', stage: 'preflight' },
      );
    }
    const inode = `${metadata.dev}:${metadata.ino}`;
    if (actualPaths.has(actual) || inodes.has(inode)) {
      throw new AgentWorkflowError(
        msg('task.reviewFilesSame'),
        { code: 'INVALID_ANALYSIS_REVIEW_FILES', stage: 'preflight' },
      );
    }
    actualPaths.add(actual);
    inodes.add(inode);
    assertNoSecretContent(content.toString('utf8'), path, 'preflight');
    totalBytes += metadata.size;
    if (totalBytes > MAX_ANALYSIS_REVIEW_FILES_BYTES) {
      throw new AgentWorkflowError(
        msg('task.reviewFilesTotal'),
        { code: 'INVALID_ANALYSIS_REVIEW_FILES', stage: 'preflight' },
      );
    }
    validated.push({
      path,
      absolutePath: actual,
      sizeBytes: metadata.size,
      dev: metadata.dev,
      ino: metadata.ino,
      sha256: createHash('sha256').update(content).digest('hex'),
    });
  }
  return validated;
}

// Its messages are in the locale of the profile, also outside of a run.
export function validateTaskMarkdown(
  markdown,
  taskMode = DEFAULT_TASK_MODE,
  profile,
) {
  return withLocale(profileLocale(profile), () =>
    validateTaskMarkdownInLocale(markdown, taskMode, profile),
  );
}

function validateTaskMarkdownInLocale(
  markdown,
  taskMode = DEFAULT_TASK_MODE,
  profile,
) {
  const selectedTaskMode = resolveTaskMode(taskMode);
  const selectedProfile = resolveRunnerProfile(profile);
  if (Buffer.byteLength(markdown) > MAX_TASK_BYTES) {
    throw new AgentWorkflowError(msg('task.tooLarge'), {
      code: 'INVALID_TASK',
      stage: 'preflight',
    });
  }
  const { taskSchema } = selectedProfile;
  const roles = taskSchemaRoles(taskSchema);
  const { sections, headings } = parseMarkdownSections(markdown, taskSchema);
  const classHeadings = headings.filter(
    (heading) => heading.title === roles.taskClass,
  );
  // Only a level-2 heading (canonical name or alias) sets the class; a
  // deeper one is rejected rather than read as the class or ignored.
  if (classHeadings.some((heading) => heading.level !== 2)) {
    throw new AgentWorkflowError(
      msg('task.classHeading'),
      { code: 'INVALID_TASK_CLASS', stage: 'preflight' },
    );
  }
  const taskClass = sections.has(roles.taskClass)
    ? sections.get(roles.taskClass).trim()
    : DEFAULT_TASK_CLASS;
  if (
    classHeadings.length > 1 ||
    !Object.hasOwn(selectedProfile.taskClasses, taskClass) ||
    (selectedTaskMode === 'analysis' &&
      classHeadings.length &&
      taskClass !== DEFAULT_TASK_CLASS)
  ) {
    throw new AgentWorkflowError(
      msg('task.classInvalid'),
      { code: 'INVALID_TASK_CLASS', stage: 'preflight' },
    );
  }
  const quality = taskQualityPolicy(
    selectedProfile,
    taskClass,
    selectedTaskMode,
  );
  for (const required of taskSchema.requiredSections) {
    if (!sections.get(required)?.trim()) {
      throw new AgentWorkflowError(
        msg('task.sectionMissing', { section: required }),
        { code: 'INVALID_TASK', stage: 'preflight' },
      );
    }
  }
  const recognizedSections = [
    ...taskSchema.requiredSections,
    ...taskSchema.optionalSections.filter((section) => sections.has(section)),
  ];
  const reviewFilePaths =
    selectedTaskMode === 'analysis'
      ? extractReviewFilePaths(sections.get(roles.reviewFiles))
      : [];
  return {
    taskClass,
    quality,
    sections: Object.fromEntries(
      recognizedSections.map((section) => [section, sections.get(section)]),
    ),
    checks:
      selectedTaskMode === 'implementation'
        ? extractRequestedChecks(
            sections.get(roles.requiredChecks),
            selectedProfile.checks,
            selectedProfile.checkSets[
              selectedProfile.taskClasses[taskClass].checkSet
            ],
          )
        : [],
    reviewFilePaths,
  };
}

export async function loadTaskFile({
  repositoryRoot,
  taskPath,
  taskMode = DEFAULT_TASK_MODE,
  profile,
}) {
  const selectedTaskMode = resolveTaskMode(taskMode);
  if (!taskPath || typeof taskPath !== 'string') {
    throw new AgentWorkflowError(msg('task.pathMissing'), {
      code: 'INVALID_TASK_PATH',
      stage: 'preflight',
    });
  }
  const root = await realpath(repositoryRoot);
  const lexical = resolve(root, taskPath);
  if (!pathIsInside(root, lexical)) {
    throw new AgentWorkflowError(
      msg('task.notInRepository'),
      {
        code: 'TASK_PATH_ESCAPE',
        stage: 'preflight',
      },
    );
  }
  const metadata = await lstat(lexical).catch(() => undefined);
  if (!metadata?.isFile() || metadata.isSymbolicLink()) {
    throw new AgentWorkflowError(
      msg('task.notRegular'),
      { code: 'INVALID_TASK_PATH', stage: 'preflight' },
    );
  }
  const actual = await realpath(lexical);
  if (!pathIsInside(root, actual)) {
    throw new AgentWorkflowError(msg('task.escapes'), {
      code: 'TASK_PATH_ESCAPE',
      stage: 'preflight',
    });
  }
  const markdown = await readFile(actual, 'utf8');
  const relativeTaskPath = relative(root, actual);
  if (selectedTaskMode === 'analysis' && relativeTaskPath.length > 500) {
    throw new AgentWorkflowError(
      msg('task.analysisPathLength'),
      { code: 'INVALID_TASK_PATH', stage: 'preflight' },
    );
  }
  const validation = validateTaskMarkdown(markdown, selectedTaskMode, profile);
  const reviewFiles =
    selectedTaskMode === 'analysis'
      ? await validateAnalysisReviewFiles({
          repositoryRoot: root,
          paths: validation.reviewFilePaths,
        })
      : [];
  assertNoSecretContent(markdown, relativeTaskPath);
  return {
    path: relativeTaskPath,
    absolutePath: actual,
    markdown,
    hash: createHash('sha256').update(markdown).digest('hex'),
    mode: selectedTaskMode,
    reviewFiles,
    ...validation,
  };
}

export function isSuspiciousSecretPath(path) {
  const name = basename(path).toLowerCase();
  if (name === '.env' || name.startsWith('.env.')) return true;
  if (['.npmrc', '.pypirc', '.netrc', 'credentials.json'].includes(name)) {
    return true;
  }
  if (/^(?:id_rsa|id_dsa|id_ecdsa|id_ed25519)$/.test(name)) return true;
  return /\.(?:key|pem|p12|pfx|crt|cer|der|jks|keystore)$/i.test(name);
}

function contentSecretFindings(value, path) {
  const findings = [];
  const patterns = [
    [
      msg('secret.providerToken'),
      /\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-(?:ant-)?[A-Za-z0-9_-]{20,}|xox[baprs]-[A-Za-z0-9-]{20,}|AKIA[0-9A-Z]{16})\b/g,
    ],
    [
      msg('secret.authorizationHeader'),
      /\bAuthorization\s*:\s*(?:Bearer|Basic)\s+[A-Za-z0-9._~+/-]{12,}=*/gi,
    ],
    [msg('secret.urlCredentials'), /\b[a-z][a-z0-9+.-]*:\/\/[^\s/@:]+:[^\s/@]{8,}@/gi],
    [
      msg('secret.secretVariable'),
      /\b[A-Z0-9_]*(?:TOKEN|PASSWORD|PASSWD|SECRET|API_KEY|PRIVATE_KEY|CREDENTIALS)[A-Z0-9_]*\s*[=:]\s*["']?([A-Za-z0-9._~+/-]{16,})/gi,
    ],
  ];
  for (const [label, pattern] of patterns) {
    for (const match of value.matchAll(pattern)) {
      findings.push({
        path,
        label,
        fingerprint: createHash('sha256')
          .update(`${label}\0${match[0]}`)
          .digest('hex'),
      });
    }
  }
  return findings;
}

export function assertNoSecretContent(
  value,
  path = msg('secret.defaultPath'),
  stage = 'preflight',
) {
  const findings = contentSecretFindings(value, path);
  if (findings.length > 0) {
    const labels = [...new Set(findings.map((finding) => finding.label))];
    throw new AgentWorkflowError(
      msg('secret.detected', {
        path: JSON.stringify(path),
        labels: labels.join(', '),
      }),
      { code: 'SECRET_DETECTED', stage },
    );
  }
}

function parseNullSeparated(value) {
  return value.split('\0').filter(Boolean);
}

function addFindingCount(counts, finding) {
  const current = counts.get(finding.fingerprint);
  counts.set(finding.fingerprint, {
    ...finding,
    count: (current?.count ?? 0) + 1,
    paths: [...new Set([...(current?.paths ?? []), finding.path])],
  });
}

function scanEntryForSecrets(entry) {
  const findings = [];
  if (isSuspiciousSecretPath(entry.path)) {
    const label = msg('secret.suspiciousPath');
    findings.push({
      path: entry.path,
      label,
      fingerprint: createHash('sha256')
        .update(`${entry.path}\0${label}`)
        .digest('hex'),
    });
  }
  if (entry.type === 'file' && !entry.content.includes(0)) {
    findings.push(
      ...contentSecretFindings(entry.content.toString('utf8'), entry.path),
    );
  }
  return findings;
}

async function readAllRepositoryPaths(runner, cwd, stage) {
  const result = await requiredGitRun(
    runner,
    ['ls-files', '-z', '--cached', '--others', '--exclude-standard'],
    { cwd, stage, exactStdoutLimitBytes: MAX_GIT_PATH_LIST_BYTES },
    msg('secret.filesUnreadable'),
  );
  return parseNullSeparated(result.stdout).sort();
}

async function scanWorkingTreeSecrets({ runner, cwd, stage }) {
  const counts = new Map();
  for (const path of await readAllRepositoryPaths(runner, cwd, stage)) {
    assertNotCancelled(runner, stage);
    const entry = await inspectRepositoryPath(cwd, path);
    if (entry.type === 'missing') continue;
    for (const finding of scanEntryForSecrets(entry)) {
      addFindingCount(counts, finding);
    }
  }
  return counts;
}

async function scanHeadSecretsForCurrentFindings({
  runner,
  cwd,
  stage,
  current,
}) {
  const trackedResult = await requiredGitRun(
    runner,
    ['ls-files', '-z', '--cached'],
    { cwd, stage, exactStdoutLimitBytes: MAX_GIT_PATH_LIST_BYTES },
    msg('secret.trackedUnreadable'),
  );
  const tracked = new Set(parseNullSeparated(trackedResult.stdout));
  const changedResult = await requiredGitRun(
    runner,
    ['diff', '--name-only', '-z', '--no-renames', 'HEAD', '--'],
    { cwd, stage, exactStdoutLimitBytes: MAX_GIT_PATH_LIST_BYTES },
    msg('secret.basePathsUnreadable'),
  );
  const paths = [
    ...new Set([
      ...[...current.values()].flatMap(({ paths, path }) => paths ?? [path]),
      ...parseNullSeparated(changedResult.stdout),
    ]),
  ];
  const baseline = new Map();
  for (const path of paths) {
    if (!tracked.has(path)) continue;
    const result = await requiredGitRun(
      runner,
      ['show', `HEAD:${path}`],
      { cwd, stage, exactStdoutLimitBytes: MAX_FILE_BYTES },
      msg('secret.baseVersionUnreadable', { path: JSON.stringify(path) }),
    );
    const entry = {
      path,
      type: 'file',
      content: Buffer.from(result.stdout),
    };
    for (const finding of scanEntryForSecrets(entry)) {
      addFindingCount(baseline, finding);
    }
  }
  return baseline;
}

function newSecretFindings(current, baseline) {
  return [...current.values()].filter(
    (finding) =>
      finding.count > (baseline.get(finding.fingerprint)?.count ?? 0),
  );
}

function throwNewSecretFindings(findings, stage) {
  if (findings.length === 0) return;
  const summary = findings
    .slice(0, 10)
    .map(
      ({ path, label }) => `${JSON.stringify(redactSensitive(path))}: ${label}`,
    )
    .join(', ');
  throw new AgentWorkflowError(
    msg('secret.newFindings', { count: findings.length, summary }),
    { code: 'SECRET_DETECTED', stage },
  );
}

async function establishSecretBaseline({ runner, cwd, stage = 'preflight' }) {
  const current = await scanWorkingTreeSecrets({ runner, cwd, stage });
  const head = await scanHeadSecretsForCurrentFindings({
    runner,
    cwd,
    stage,
    current,
  });
  throwNewSecretFindings(newSecretFindings(current, head), stage);
  return current;
}

async function assertNoNewSecrets({ runner, cwd, baseline, stage }) {
  const current = await scanWorkingTreeSecrets({ runner, cwd, stage });
  throwNewSecretFindings(newSecretFindings(current, baseline), stage);
}

function safeAgentEnvironment(source = process.env) {
  const allowed = [
    'PATH',
    'HOME',
    'USER',
    'LOGNAME',
    'SHELL',
    'TMPDIR',
    'LANG',
    'LC_ALL',
    'TERM',
    'NO_COLOR',
    'CODEX_HOME',
    'CLAUDE_CONFIG_DIR',
    // Set only by ringi hook: a hook started inside its review sees it and
    // starts no other review.
    'RINGI_HOOK',
  ];
  const env = { CI: '1', NO_COLOR: '1' };
  for (const key of allowed) {
    if (source[key]) env[key] = source[key];
  }
  return env;
}

// The environment of a reviewer without the credentials of ringi ci review.
// Within a subscription's plan Claude Code caches prompts for 1 hour, and such
// a write costs more than one for 5 minutes. Each read renews the time: in the
// reviews measured at effort medium, at most about 150 s passed between two
// requests. Versions before 2.1.242 ignore the variable.
function reviewerEnvironment(program, source) {
  return {
    ...safeAgentEnvironment(source),
    ...(program === 'claude' ? { CLAUDE_CODE_PROMPT_CACHE_TTL: '5m' } : {}),
  };
}

// The reviewer's credentials of ringi ci review: 1 to 4 variables named as
// in ci.review.credentials, each a non-empty value without a control
// character, none of them a variable of safeAgentEnvironment. Frozen copy,
// or INVALID_CONFIGURATION.
function validReviewerCredentials(value) {
  const entries =
    isPlainObject(value) ? Object.entries(value) : undefined;
  if (
    !entries ||
    entries.length === 0 ||
    entries.length > MAX_CI_REVIEW_CREDENTIALS ||
    !entries.every(
      ([name, secret]) =>
        CI_REVIEW_CREDENTIAL_NAME.test(name) &&
        typeof secret === 'string' &&
        secret.length > 0 &&
        !/[\x00-\x1f\x7f]/.test(secret),
    )
  )
    throw new AgentWorkflowError(
      'The reviewer credentials of ringi ci review are not valid.',
      { code: 'INVALID_CONFIGURATION', stage: 'preflight' },
    );
  return Object.freeze(Object.fromEntries(entries));
}

// The variables of the project's package manager in both environments. root:
// the directory of the environment. npm gets an empty global configuration
// instead of the one of the machine. It must not be the file of the user
// configuration; npm refuses to load one file twice.
async function packageManagerEnvironment({ root, corepackHome, npm }) {
  const globalConfig = join(root, 'npmrc-global');
  if (npm) await writeFile(globalConfig, ISOLATED_NPMRC, { mode: 0o600 });
  return npm
    ? {
        COREPACK_ENABLE_NETWORK: '0',
        npm_config_globalconfig: globalConfig,
        ...NPM_ENVIRONMENT,
      }
    : {
        COREPACK_HOME: corepackHome,
        COREPACK_ENABLE_NETWORK: '0',
        ...PNPM_ENVIRONMENT,
      };
}

async function createIsolatedCodexEnvironment({
  tempRoot,
  source = process.env,
  corepackHome,
  npm = false,
}) {
  const root = join(tempRoot, 'codex-environment');
  await mkdir(root, { recursive: true, mode: 0o700 });
  const npmConfig = join(root, 'npmrc');
  await writeFile(npmConfig, ISOLATED_NPMRC, { mode: 0o600 });
  // An empty, private zsh startup directory: the command shell of the
  // implementer CLI reads $ZDOTDIR/.zshenv (without ZDOTDIR, the one in
  // HOME), and a PATH change there would put other directories before the
  // guard directory. /etc/zshenv is still read. Read-only, like the guard
  // directory, so that the agent cannot add a .zshenv there.
  const zdotdir = join(root, 'zdotdir');
  await mkdir(zdotdir, { recursive: true, mode: 0o700 });
  await chmod(zdotdir, 0o500);
  const env = safeAgentEnvironment(source);
  delete env.CLAUDE_CONFIG_DIR;
  return {
    ...env,
    ZDOTDIR: zdotdir,
    NPM_CONFIG_USERCONFIG: npmConfig,
    ...(await packageManagerEnvironment({ root, corepackHome, npm })),
    DO_NOT_TRACK: '1',
    NEXT_TELEMETRY_DISABLED: '1',
    TURBO_TELEMETRY_DISABLED: '1',
  };
}

function readOptionalLocalDockerHost(source) {
  const value = source.DOCKER_HOST;
  if (value === undefined || value === '') return undefined;

  const fail = () => {
    throw new AgentWorkflowError(
      msg('docker.invalidHost'),
      { code: 'INVALID_DOCKER_HOST', stage: 'preflight' },
    );
  };

  if (
    typeof value !== 'string' ||
    /[\u0000-\u001f\u007f\\%]/.test(value) ||
    !value.startsWith('unix:///')
  ) {
    fail();
  }

  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    fail();
  }

  const socketPath = value.slice('unix://'.length);
  const segments = socketPath.split('/').slice(1);
  const allowedSocketPaths = new Set(['/var/run/docker.sock']);
  const sourceHome = source.HOME;
  if (
    typeof sourceHome === 'string' &&
    sourceHome !== '/' &&
    isAbsolute(sourceHome) &&
    resolve(sourceHome) === sourceHome
  ) {
    allowedSocketPaths.add(join(sourceHome, '.docker', 'run', 'docker.sock'));
  }
  if (
    parsed.protocol !== 'unix:' ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.host !== '' ||
    parsed.hostname !== '' ||
    parsed.port !== '' ||
    parsed.search !== '' ||
    parsed.hash !== '' ||
    parsed.pathname !== socketPath ||
    parsed.href !== value ||
    !isAbsolute(socketPath) ||
    socketPath.length <= 1 ||
    !allowedSocketPaths.has(socketPath) ||
    segments.some(
      (segment) => segment === '' || segment === '.' || segment === '..',
    )
  ) {
    fail();
  }

  return value;
}

async function createIsolatedCheckEnvironment({
  tempRoot,
  source = process.env,
  corepackHome,
  npm = false,
}) {
  const root = join(tempRoot, 'check-environment');
  const home = join(root, 'home');
  const config = join(root, 'xdg-config');
  const cache = join(root, 'xdg-cache');
  const temporary = join(root, 'tmp');
  const ghConfig = join(root, 'gh');
  await Promise.all(
    [home, config, cache, temporary, ghConfig].map((path) =>
      mkdir(path, { recursive: true, mode: 0o700 }),
    ),
  );
  const npmConfig = join(root, 'npmrc');
  await writeFile(npmConfig, ISOLATED_NPMRC, { mode: 0o600 });
  const env = {
    PATH: source.PATH ?? '',
    HOME: home,
    XDG_CONFIG_HOME: config,
    XDG_CACHE_HOME: cache,
    TMPDIR: temporary,
    GH_CONFIG_DIR: ghConfig,
    NPM_CONFIG_USERCONFIG: npmConfig,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GCM_INTERACTIVE: 'never',
    CI: '1',
    NO_COLOR: '1',
    DO_NOT_TRACK: '1',
    NEXT_TELEMETRY_DISABLED: '1',
    TURBO_TELEMETRY_DISABLED: '1',
    ...(await packageManagerEnvironment({ root, corepackHome, npm })),
  };
  for (const key of ['LANG', 'LC_ALL', 'TERM']) {
    if (source[key]) env[key] = source[key];
  }
  return env;
}

const lockfileName = (npm) => (npm ? 'package-lock.json' : 'pnpm-lock.yaml');

const lockfileExists = (repositoryRoot, npm) =>
  lstat(join(repositoryRoot, lockfileName(npm))).then(
    (metadata) => metadata.isFile(),
    () => false,
  );

const missingLockfileMessage = (npm) =>
  dependencyStateRepairMessage(
    msg('deps.lockMissing', { lockfile: lockfileName(npm) }),
    npm ? NPM_LOCK_COMMAND : PNPM_LOCK_COMMAND,
  );

// For a lockfile that is not among the inputs. Git does not list a file that
// it ignores.
async function unlistedLockfileError(repositoryRoot, npm) {
  return new AgentWorkflowError(
    (await lockfileExists(repositoryRoot, npm))
      ? msg('deps.lockIgnored', { lockfile: lockfileName(npm) })
      : missingLockfileMessage(npm),
    { code: 'DEPENDENCY_STATE_STALE', stage: 'preflight' },
  );
}

async function readDependencyMetadataEntry({
  repositoryRoot,
  path,
  required,
  stage,
  missingCode,
  npm = false,
}) {
  const parts = path.split('/');
  let current = repositoryRoot;
  for (let index = 0; index < parts.length; index += 1) {
    current = join(current, parts[index]);
    let metadata;
    try {
      metadata = await lstat(current);
    } catch (error) {
      if (error?.code === 'ENOENT') {
        if (!required) return { path, exists: false };
        // Without a lockfile, the install command that needs one fails.
        throw new AgentWorkflowError(
          (await lockfileExists(repositoryRoot, npm))
            ? msg('deps.metadataMissing', {
                install: npm ? NPM_INSTALL_COMMAND : PNPM_INSTALL_COMMAND,
              })
            : missingLockfileMessage(npm),
          { code: missingCode, stage },
        );
      }
      throw error;
    }
    if (metadata.isSymbolicLink()) {
      throw new AgentWorkflowError(
        msg('deps.metadataSymlink', { path: JSON.stringify(path) }),
        { code: 'DEPENDENCY_METADATA_INVALID', stage },
      );
    }
    const isLast = index === parts.length - 1;
    if (
      (!isLast && !metadata.isDirectory()) ||
      (isLast && !metadata.isFile())
    ) {
      throw new AgentWorkflowError(
        msg('deps.metadataNotRegular', { path: JSON.stringify(path) }),
        { code: 'DEPENDENCY_METADATA_INVALID', stage },
      );
    }
  }

  const noFollow = fsConstants.O_NOFOLLOW ?? 0;
  const handle = await open(current, fsConstants.O_RDONLY | noFollow);
  try {
    const before = await handle.stat();
    if (before.size > MAX_DEPENDENCY_METADATA_FILE_BYTES) {
      throw new AgentWorkflowError(
        msg('deps.metadataFileLimit', {
          path: JSON.stringify(path),
          limit: MAX_DEPENDENCY_METADATA_FILE_BYTES,
        }),
        { code: 'DEPENDENCY_METADATA_TOO_LARGE', stage },
      );
    }
    const content = await handle.readFile();
    const after = await handle.stat();
    if (
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      before.size !== after.size ||
      before.mtimeMs !== after.mtimeMs ||
      content.length !== after.size
    ) {
      throw new AgentWorkflowError(
        msg('deps.metadataFileChanged', { path: JSON.stringify(path) }),
        { code: 'DEPENDENCY_METADATA_CHANGED', stage },
      );
    }
    return {
      path,
      exists: true,
      inode: before.ino,
      mode: before.mode & 0o777,
      mtimeMs: before.mtimeMs,
      size: content.length,
      sha256: createHash('sha256').update(content).digest('hex'),
    };
  } finally {
    await handle.close();
  }
}

async function createDependencyMetadataFingerprint({
  repositoryRoot,
  stage = 'preflight',
  missingCode = 'DEPENDENCIES_NOT_INSTALLED',
  npm = false,
}) {
  const entries = [];
  if (npm) {
    entries.push(
      await readDependencyMetadataEntry({
        repositoryRoot,
        path: NPM_INSTALLED_LOCK_PATH,
        required: !(await npmMayInstallNothing(repositoryRoot)),
        stage,
        missingCode,
        npm,
      }),
    );
  }
  for (const path of npm ? [] : REQUIRED_DEPENDENCY_METADATA_PATHS) {
    entries.push(
      await readDependencyMetadataEntry({
        repositoryRoot,
        path,
        required: true,
        stage,
        missingCode,
      }),
    );
  }
  for (const path of npm ? [] : OPTIONAL_DEPENDENCY_METADATA_PATHS) {
    entries.push(
      await readDependencyMetadataEntry({
        repositoryRoot,
        path,
        required: false,
        stage,
        missingCode,
      }),
    );
  }
  const totalBytes = entries.reduce(
    (total, entry) => total + (entry.size ?? 0),
    0,
  );
  if (totalBytes > MAX_DEPENDENCY_METADATA_TOTAL_BYTES) {
    throw new AgentWorkflowError(
      msg('deps.metadataTotalLimit', {
        limit: MAX_DEPENDENCY_METADATA_TOTAL_BYTES,
      }),
      { code: 'DEPENDENCY_METADATA_TOO_LARGE', stage },
    );
  }
  return {
    hash: createHash('sha256').update(JSON.stringify(entries)).digest('hex'),
    entries,
    totalBytes,
    ...(npm ? { npm: true } : {}),
  };
}

// npm writes no state of what it installed when it installed nothing. True
// only when package-lock.json has nothing but the entry of the root and
// optional packages.
async function npmMayInstallNothing(repositoryRoot) {
  const path = join(repositoryRoot, 'package-lock.json');
  const metadata = await lstat(path).catch(() => undefined);
  if (!metadata?.isFile()) return false;
  const lock = parseJsonObject(await readFile(path));
  if (!isPlainObject(lock?.packages)) return false;
  const removed = removedNpmWorkspaces(lock.packages);
  return Object.entries(lock.packages).every(
    ([key, entry]) =>
      key === '' || entry?.optional === true || removed.has(key),
  );
}

// The entries that npm 10 keeps in package-lock.json for a workspace or a
// linked directory that is no longer one; npm install, ci and prune neither
// update nor remove them. Only one that npm itself marks as extraneous,
// outside node_modules, to which no link of the lockfile leads.
function removedNpmWorkspaces(packages) {
  const linked = new Set(
    Object.values(packages)
      .filter((entry) => entry?.link === true)
      .map((entry) => entry.resolved),
  );
  return new Set(
    Object.keys(packages).filter(
      (path) =>
        packages[path]?.extraneous === true &&
        path !== '' &&
        !path.split('/').includes('node_modules') &&
        !linked.has(path),
    ),
  );
}

// The object in a JSON file, or undefined for anything else. npm accepts a
// byte order mark.
function parseJsonObject(content) {
  try {
    const value = JSON.parse(content.toString('utf8').replace(/^\uFEFF/, ''));
    return isPlainObject(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

async function assertDependencyMetadataUnchanged({
  repositoryRoot,
  baseline,
  stage,
}) {
  const current = await createDependencyMetadataFingerprint({
    repositoryRoot,
    stage,
    missingCode: 'DEPENDENCY_METADATA_CHANGED',
    npm: baseline.npm,
  });
  if (current.hash !== baseline.hash) {
    throw new AgentWorkflowError(
      msg('deps.metadataChanged'),
      { code: 'DEPENDENCY_METADATA_CHANGED', stage },
    );
  }
}

function isDependencyInputPath(path) {
  const name = basename(path);
  return DEPENDENCY_INPUT_NAMES.has(name) || name.endsWith('.patch');
}

// Of a package.json above the root npm uses only the field workspaces.
const isManifestAbove = (path) =>
  path.startsWith('..') && basename(path) === 'package.json';
function workspacesOf(manifest) {
  try {
    const { workspaces } = JSON.parse(manifest);
    return workspaces === undefined ? undefined : Buffer.from(JSON.stringify(workspaces));
  } catch {
    // Compared whole: npm reads more than JSON.parse, such as a file with a BOM.
    return manifest;
  }
}

// A file as pnpm or npm reads it, behind a link and outside the repository too:
// only whether it exists and its content count.
async function inspectInputContent(repositoryRoot, path) {
  const file = resolve(repositoryRoot, path);
  const metadata = await stat(file).catch(() => undefined);
  let content = metadata?.isFile()
    ? await readFile(file).catch(() => undefined)
    : undefined;
  if (content !== undefined && isManifestAbove(path)) content = workspacesOf(content);
  return content === undefined
    ? { path, type: 'missing', size: 0, hash: null }
    : {
        path,
        type: 'file',
        size: content.length,
        hash: createHash('sha256').update(content).digest('hex'),
      };
}

// The dependency inputs that the list of Git (known) does not have, because Git
// ignores them: by name in the directory of every manifest of that list and in
// the directories above it, up to the root. Package managers look for them there
// whatever Git says. The names on disk are compared without case, as a
// case-insensitive file system does. Also the file above the root that makes the
// repository a part of a workspace: npm looks for one always, pnpm when the root
// has no pnpm-workspace.yaml.
async function findUnlistedInputs(repositoryRoot, known, npm) {
  const directories = new Set(['.']);
  for (const path of known) {
    if (!MANIFEST_NAMES.includes(basename(path))) continue;
    for (let at = dirname(path); !directories.has(at); at = dirname(at))
      directories.add(at);
  }
  const found = await Promise.all(
    [...directories].map(async (directory) => {
      const names = await readdir(join(repositoryRoot, directory)).catch((error) => {
        if (['ENOENT', 'ENOTDIR'].includes(error?.code)) return [];
        throw error;
      });
      return names
        .filter((name) => DEPENDENCY_INPUT_NAMES.has(asciiLowerCase(name)))
        .map((name) => join(directory, name));
    }),
  );
  const inputs = found.flat().filter((path) => !known.has(path));
  const name = npm ? 'package.json' : 'pnpm-workspace.yaml';
  if (!npm && (known.has(name) || inputs.includes(name))) return inputs;
  for (let at = dirname(repositoryRoot); ; at = dirname(at)) {
    const file = join(at, name);
    if ((await stat(file).catch(() => undefined))?.isFile())
      inputs.push(relative(repositoryRoot, file));
    if (at === dirname(at)) return inputs;
  }
}

// pnpmfiles: the files that the settings pnpmfile and globalPnpmfile name,
// relative to the root.
async function createDependencyInputFingerprint({
  runner,
  repositoryRoot,
  stage = 'preflight',
  npm = false,
  pnpmfiles = [],
}) {
  let paths = (await listRepositoryPaths(runner, repositoryRoot, stage))
    .filter(isDependencyInputPath)
    .sort();
  // An .npmrc that Git ignores is compared below like every other input. In an
  // npm project it is also one that the validation of the lockfile needs.
  if (npm) {
    const known = new Set(paths);
    for (const path of ['package.json', ...paths]) {
      if (basename(path) !== 'package.json') continue;
      const settings = join(dirname(path), '.npmrc');
      if (await lstat(join(repositoryRoot, settings)).catch(() => undefined))
        known.add(settings);
    }
    paths = [...known].sort();
  }
  const entries = [];
  let totalBytes = 0;
  for (const path of paths) {
    assertNotCancelled(runner, stage);
    const entry = await inspectRepositoryPath(repositoryRoot, path);
    if (entry.type === 'symlink') {
      throw new AgentWorkflowError(
        msg('deps.inputSymlink', { path: JSON.stringify(path) }),
        { code: 'DEPENDENCY_INPUT_INVALID', stage },
      );
    }
    totalBytes += entry.size;
    if (totalBytes > MAX_DEPENDENCY_INPUT_TOTAL_BYTES) {
      throw new AgentWorkflowError(
        msg('deps.inputTotalLimit', { limit: MAX_DEPENDENCY_INPUT_TOTAL_BYTES }),
        { code: 'DEPENDENCY_INPUT_TOO_LARGE', stage },
      );
    }
    entries.push(entry);
  }
  const unlisted = await findUnlistedInputs(repositoryRoot, new Set(paths), npm);
  // Without an extension Node.js looks for more than the name itself.
  const named = pnpmfiles
    .map((path) => normalize(path))
    .flatMap((path) =>
      /\.[cm]?js$/.test(path) ? [path] : [path, `${path}.js`, join(path, 'index.js')],
    );
  const others = (
    await Promise.all(
      [...unlisted, ...named].map((path) => inspectInputContent(repositoryRoot, path)),
    )
  ).filter(({ path, type }) => type === 'file' || !isManifestAbove(path));
  // In the order of the paths: whether Git lists a file does not count.
  const compared = [...entries, ...others].sort((left, right) =>
    left.path < right.path ? -1 : left.path > right.path ? 1 : 0,
  );
  return {
    paths,
    entries,
    totalBytes,
    hash: manifestHash(compared),
    // Path and hash of every file, for the message of a change.
    compared: compared.map((entry) => ({ path: entry.path, hash: manifestHash([entry]) })),
    pnpmfiles,
    ...(npm ? { npm: true } : {}),
  };
}

async function assertDependencyInputsUnchanged({
  runner,
  repositoryRoot,
  baseline,
  stage,
}) {
  const current = await createDependencyInputFingerprint({
    runner,
    repositoryRoot,
    stage,
    npm: baseline.npm,
    pnpmfiles: baseline.pnpmfiles,
  });
  if (current.hash !== baseline.hash) {
    const differences = (from, to) => {
      const same = new Set(to.compared.map(({ hash }) => hash));
      return from.compared.filter(({ hash }) => !same.has(hash)).map(({ path }) => path);
    };
    const changed = [
      ...new Set([...differences(baseline, current), ...differences(current, baseline)]),
    ].sort();
    const more = changed.length - MAX_LISTED_INPUTS;
    throw new AgentWorkflowError(
      msg('deps.inputsChanged', {
        files: `${changed
          .slice(0, MAX_LISTED_INPUTS)
          .map((path) => redactSensitive(JSON.stringify(path)))
          .join(', ')}${more > 0 ? ` (+${more})` : ''}`,
        install: baseline.npm ? NPM_INSTALL_COMMAND : PNPM_INSTALL_COMMAND,
      }),
      { code: 'DEPENDENCY_INPUT_CHANGED', stage },
    );
  }
}

function dependencyStateRepairMessage(reason, install = PNPM_INSTALL_COMMAND) {
  return msg('deps.repair', { reason, install });
}

const isPnpmValidationInput = (path) =>
  [
    ...MANIFEST_NAMES,
    'pnpm-lock.yaml',
    'pnpm-workspace.yaml',
    '.npmrc',
    '.pnpmfile.cjs',
    '.pnpmfile.mjs',
  ].includes(basename(path)) ||
  path.endsWith('.patch');
const isNpmValidationInput = (path) =>
  ['package.json', 'package-lock.json', '.npmrc'].includes(basename(path));

async function copyValidationInputs({ dependencyInputs, targetRoot, isInput }) {
  for (const entry of dependencyInputs.entries) {
    if (entry.type !== 'file' || !isInput(entry.path)) {
      continue;
    }
    const target = resolve(targetRoot, entry.path);
    if (!pathIsInside(targetRoot, target)) {
      throw new AgentWorkflowError(
        msg('deps.validationEscape'),
        { code: 'PATH_ESCAPE', stage: 'preflight' },
      );
    }
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    await writeFile(target, entry.content, { mode: 0o600 });
  }
}

// The dependency fields of a manifest as npm repeats them in the lockfile: an
// empty object is left out, and a name that is also in optionalDependencies
// is not in dependencies.
function npmDependencyFields(manifest) {
  const fields = Object.fromEntries(
    NPM_DEPENDENCY_FIELDS.map((field) => [
      field,
      isPlainObject(manifest?.[field]) ? { ...manifest[field] } : {},
    ]),
  );
  for (const name of Object.keys(fields.optionalDependencies))
    delete fields.dependencies[name];
  return fields;
}

// The version of a package as npm compares it: without a leading v or = and
// without build metadata, which a registry leaves out.
const npmVersion = (version) =>
  typeof version === 'string'
    ? version.trim().replace(/^[v=\s]+/, '').replace(/\+.*$/s, '')
    : undefined;

// The first installed package whose package.json is missing or has another
// version than its entry, or undefined. npm trusts its record of what it
// installed, and npm install --package-lock-only changes that record without
// the packages. Links have no version here, and the directories they lead to
// (workspaces) are not installed. An optional package may be absent: npm 10
// then also records the ones that do not fit this platform.
async function findOtherInstalledVersion({ repositoryRoot, installed }) {
  const paths = Object.keys(installed).filter(
    (path) =>
      path.split('/').includes('node_modules') && installed[path]?.link !== true,
  );
  for (let index = 0; index < paths.length; index += 64) {
    const matches = await Promise.all(
      paths.slice(index, index + 64).map(async (path) => {
        const directory = join(repositoryRoot, path);
        if (
          installed[path]?.optional === true &&
          (await lstat(directory).catch((error) => error))?.code === 'ENOENT'
        )
          return true;
        const manifest = await readFile(join(directory, 'package.json')).then(
          parseJsonObject,
          () => undefined,
        );
        return (
          manifest !== undefined &&
          npmVersion(manifest.version) === npmVersion(installed[path]?.version)
        );
      }),
    );
    const other = matches.indexOf(false);
    if (other !== -1) return paths[index + other];
  }
  return undefined;
}

// The installed state and the manifests of an npm project against its
// package-lock.json. npm ls trusts npm's record and does not see another
// version on disk or a missing optional package, and npm ci --dry-run does not
// see a removed dependency; the comparisons here do. npm ls --all adds a stray
// copy of a package that is nested where another one would be used, a missing
// link of a workspace and a lockfile that contradicts itself.
async function verifyInstalledNpmState({
  runner,
  repositoryRoot,
  dependencyMetadata,
  dependencyInputs,
  environment,
  tempRoot,
  gitGatesOnly,
}) {
  const stop = (code, reason) =>
    new AgentWorkflowError(
      dependencyStateRepairMessage(reason, NPM_INSTALL_COMMAND),
      { code, stage: 'preflight' },
    );
  const inputs = new Map(
    dependencyInputs.entries.map((entry) => [entry.path, entry]),
  );
  const lockEntry = inputs.get('package-lock.json');
  if (lockEntry?.type !== 'file')
    throw await unlistedLockfileError(repositoryRoot, true);
  const lock = parseJsonObject(lockEntry.content);
  if (![2, 3].includes(lock?.lockfileVersion) || !isPlainObject(lock.packages))
    throw new AgentWorkflowError(msg('deps.npmLockInvalid'), {
      code: 'DEPENDENCY_INPUT_INVALID',
      stage: 'preflight',
    });

  const [recorded] = dependencyMetadata.entries;
  let installed = {};
  if (recorded.exists) {
    const content = await readFile(join(repositoryRoot, recorded.path));
    installed = parseJsonObject(content)?.packages;
    if (
      createHash('sha256').update(content).digest('hex') !== recorded.sha256 ||
      !isPlainObject(installed)
    )
      throw stop(
        'DEPENDENCY_STATE_STALE',
        msg('deps.npmLockMismatch', { path: JSON.stringify(recorded.path) }),
      );
  }
  const removed = removedNpmWorkspaces(lock.packages);
  const without = (packages) =>
    Object.fromEntries(
      Object.entries(packages).filter(([path]) => !removed.has(path)),
    );
  const locked = without(lock.packages);
  installed = without(installed);
  // Only packages that nothing but optional dependencies need may be missing.
  // devOptional and peer packages are installed.
  const different =
    Object.keys(installed).find(
      (path) =>
        !Object.hasOwn(locked, path) ||
        !isDeepStrictEqual(installed[path], locked[path]),
    ) ??
    Object.keys(locked).find(
      (path) =>
        path !== '' &&
        !Object.hasOwn(installed, path) &&
        locked[path]?.optional !== true,
    );
  if (different !== undefined)
    throw stop(
      'DEPENDENCY_STATE_STALE',
      msg('deps.npmLockMismatch', { path: JSON.stringify(different) }),
    );
  const other = await findOtherInstalledVersion({ repositoryRoot, installed });
  if (other !== undefined)
    throw stop(
      'DEPENDENCY_STATE_STALE',
      msg('deps.npmVersionOnDisk', { path: JSON.stringify(other) }),
    );

  // For every dependency npm walks all packages that lead to it, as npm ci
  // does too: about 2 s each for 1,500 packages, 20 s and more for 4,000. A
  // timeout is a STOP (safeRun).
  const runNpm = (args, cwd, label) =>
    safeRun(
      runner,
      'npm',
      [...args],
      { cwd, env: environment, stage: 'preflight', timeoutMs: 5 * 60_000 },
      label,
    );
  // The root ('') and the workspaces and linked directories of the project.
  // A directory outside the repository has no manifest here.
  for (const path of new Set(['', ...Object.keys(locked)])) {
    const segments = path.split('/');
    if (segments.includes('node_modules') || segments[0] === '..') continue;
    const manifestPath = path === '' ? 'package.json' : `${path}/package.json`;
    const entry = inputs.get(manifestPath);
    const manifest =
      entry?.type === 'file' ? parseJsonObject(entry.content) : undefined;
    if (
      !manifest ||
      !isDeepStrictEqual(
        npmDependencyFields(manifest),
        npmDependencyFields(locked[path]),
      )
    )
      throw stop(
        'DEPENDENCY_MANIFEST_MISMATCH',
        msg('deps.npmManifestMismatch', { path: JSON.stringify(manifestPath) }),
      );
  }
  if (gitGatesOnly) return;
  const listed = await runNpm(
    NPM_LS_ARGS,
    repositoryRoot,
    msg('deps.npmTreeUnverifiable'),
  );
  if (listed.code !== 0)
    throw stop(
      'DEPENDENCY_STATE_STALE',
      msg('deps.npmTreeInvalid', { detail: conciseProcessFailure(listed) }),
    );
  const validationRoot = join(tempRoot, 'dependency-validation');
  await mkdir(validationRoot, { recursive: true, mode: 0o700 });
  try {
    await copyValidationInputs({
      dependencyInputs,
      targetRoot: validationRoot,
      isInput: isNpmValidationInput,
    });
    const validation = await runNpm(
      NPM_CI_ARGS,
      validationRoot,
      msg('deps.manifestsUnverifiable', { lockfile: 'package-lock.json' }),
    );
    if (validation.code !== 0)
      throw stop(
        'DEPENDENCY_MANIFEST_MISMATCH',
        msg('deps.manifestsMismatch', {
          lockfile: 'package-lock.json',
          detail: conciseProcessFailure(validation),
        }),
      );
  } finally {
    await rm(validationRoot, { recursive: true, force: true });
  }
}

// gitGatesOnly: only the comparisons of files, without pnpm or npm.
async function verifyInstalledDependencyState({
  runner,
  repositoryRoot,
  dependencyMetadata,
  dependencyInputs,
  environment,
  tempRoot,
  gitGatesOnly = false,
}) {
  if (dependencyMetadata.npm)
    return verifyInstalledNpmState({
      runner,
      repositoryRoot,
      dependencyMetadata,
      dependencyInputs,
      environment,
      tempRoot,
      gitGatesOnly,
    });
  const repositoryLock = dependencyInputs.entries.find(
    (entry) => entry.path === 'pnpm-lock.yaml',
  );
  const installedLock = dependencyMetadata.entries.find(
    (entry) => entry.path === 'node_modules/.pnpm/lock.yaml',
  );
  if (repositoryLock?.type !== 'file')
    throw await unlistedLockfileError(repositoryRoot, false);
  if (
    !installedLock?.exists ||
    repositoryLock.size !== installedLock.size ||
    repositoryLock.hash !== installedLock.sha256
  ) {
    throw new AgentWorkflowError(
      dependencyStateRepairMessage(
        msg('deps.lockMismatch'),
      ),
      { code: 'DEPENDENCY_STATE_STALE', stage: 'preflight' },
    );
  }
  if (gitGatesOnly) return;

  const validationRoot = join(tempRoot, 'dependency-validation');
  const storeDirectory = join(validationRoot, '.pnpm-store');
  const modulesDirectory = join(validationRoot, '.modules');
  const virtualStoreDirectory = join(validationRoot, '.virtual-store');
  await mkdir(validationRoot, { recursive: true, mode: 0o700 });
  try {
    await copyValidationInputs({
      dependencyInputs,
      targetRoot: validationRoot,
      isInput: isPnpmValidationInput,
    });
    const validation = await safeRun(
      runner,
      'pnpm',
      [
        'install',
        '--lockfile-only',
        '--offline',
        '--frozen-lockfile',
        '--trust-lockfile',
        '--ignore-scripts',
        '--ignore-pnpmfile',
        '--store-dir',
        storeDirectory,
        '--modules-dir',
        modulesDirectory,
        '--virtual-store-dir',
        virtualStoreDirectory,
        '--reporter=append-only',
      ],
      {
        cwd: validationRoot,
        env: environment,
        stage: 'preflight',
        timeoutMs: 2 * 60_000,
      },
      msg('deps.manifestsUnverifiable', { lockfile: 'pnpm-lock.yaml' }),
    );
    if (validation.code !== 0) {
      throw new AgentWorkflowError(
        dependencyStateRepairMessage(
          msg('deps.manifestsMismatch', {
            lockfile: 'pnpm-lock.yaml',
            detail: conciseProcessFailure(validation),
          }),
        ),
        { code: 'DEPENDENCY_MANIFEST_MISMATCH', stage: 'preflight' },
      );
    }
  } finally {
    await rm(validationRoot, { recursive: true, force: true });
  }
}

// The npm version a project asks for ({ specification, version }, both null
// without a packageManager field), or undefined for a project that is not an
// npm project: that one takes the pnpm path with its own checks. Without the
// field and without any trace of a package manager nothing is guessed.
async function readNpmProject(repositoryRoot) {
  const stop = (message) =>
    new AgentWorkflowError(message, {
      code: 'INVALID_PACKAGE_MANAGER',
      stage: 'preflight',
    });
  const present = (name) =>
    lstat(join(repositoryRoot, name)).then(
      () => true,
      () => false,
    );
  const packagePath = join(repositoryRoot, 'package.json');
  const metadata = await lstat(packagePath).catch(() => undefined);
  if (!metadata?.isFile()) return undefined;
  const packageJson = parseJsonObject(await readFile(packagePath));
  if (!packageJson) return undefined;
  const { packageManager: specification = null } = packageJson;
  let version = null;
  if (!Object.hasOwn(packageJson, 'packageManager')) {
    if (!(await present('package-lock.json'))) {
      for (const name of [
        'pnpm-lock.yaml',
        'pnpm-workspace.yaml',
        'npm-shrinkwrap.json',
        ...OTHER_LOCKFILES,
      ])
        if (await present(name)) return undefined;
      throw stop(
        msg('npm.orPnpm', { npm: NPM_LOCK_COMMAND, minimum: MINIMUM_PNPM_VERSION }),
      );
    }
    if (await present('pnpm-lock.yaml')) return undefined;
    for (const name of OTHER_LOCKFILES)
      if (await present(name)) throw stop(msg('npm.lockfiles', { name }));
  } else {
    if (typeof specification !== 'string' || !specification.startsWith('npm@'))
      return undefined;
    version = specification.slice('npm@'.length);
    if (EXACT_SEMVER_PATTERN.test(version.split('+')[0]) && version.includes('+'))
      throw stop(msg('npm.hashSuffix'));
    if (!EXACT_SEMVER_PATTERN.test(version)) throw stop(msg('npm.pinExact'));
  }
  if (await present('npm-shrinkwrap.json')) throw stop(msg('npm.shrinkwrap'));
  return { specification, version };
}

// The package manager of a project: { manager: 'npm' | 'pnpm', ... } with the
// fields of readNpmProject or readPinnedPnpmVersion.
async function readPackageManager(repositoryRoot) {
  const npm = await readNpmProject(repositoryRoot);
  return npm
    ? { manager: 'npm', ...npm }
    : { manager: 'pnpm', ...(await readPinnedPnpmVersion(repositoryRoot)) };
}

// Runs npm --version and returns the version; expected: the version it must
// be, or null for any exact one.
async function verifyNpmVersion({
  runner,
  repositoryRoot,
  environment,
  expected,
  stage = 'preflight',
}) {
  const result = await requiredRun(
    runner,
    'npm',
    ['--version'],
    {
      cwd: repositoryRoot,
      env: environment,
      stage,
      timeoutMs: 30_000,
      exactStdoutLimitBytes: MAX_GIT_SCALAR_BYTES,
    },
    msg('npm.versionUnreadable'),
  );
  const version = result.stdout.trim();
  if (expected === null && !EXACT_SEMVER_PATTERN.test(version))
    throw new AgentWorkflowError(
      msg('npm.versionInvalid', { actual: JSON.stringify(version) }),
      { code: 'NPM_VERSION_MISMATCH', stage },
    );
  if (expected !== null && version !== expected)
    throw new AgentWorkflowError(
      msg('npm.versionMismatch', {
        actual: JSON.stringify(version),
        expected: JSON.stringify(expected),
      }),
      { code: 'NPM_VERSION_MISMATCH', stage },
    );
  return version;
}

// npm refuses this command when workspace is set (.npmrc) and when the
// repository is itself a workspace of a project above it. In both cases
// npm run would run the script of another package. globalconfig in .npmrc wins
// over the environment and even over an option, and the file it names is no
// dependency input, so it is refused. Returns whether npm leaves out scripts:
// anything but false counts.
async function assertNpmSettings({ runner, repositoryRoot, environment }) {
  const result = await safeRun(
    runner,
    'npm',
    ['config', 'get', 'ignore-scripts', 'globalconfig'],
    { cwd: repositoryRoot, env: environment, stage: 'preflight', timeoutMs: 30_000 },
    msg('npm.settingsUnreadable'),
  );
  if (result.code !== 0)
    throw new AgentWorkflowError(
      msg('npm.workspaceSetting', { detail: conciseProcessFailure(result) }),
      { code: 'INVALID_CONFIGURATION', stage: 'preflight' },
    );
  const [ignoreScripts, globalConfig] = result.stdout.trim().split('\n');
  if (globalConfig !== `globalconfig=${environment.npm_config_globalconfig}`)
    throw new AgentWorkflowError(msg('npm.globalConfigSetting'), {
      code: 'INVALID_CONFIGURATION',
      stage: 'preflight',
    });
  return { ignoreScripts: ignoreScripts !== 'ignore-scripts=false' };
}

// The program of every gate is Git or the package manager of the project.
function assertCheckPrograms(profile, manager) {
  for (const [check, { program }] of Object.entries(
    resolveRunnerProfile(profile).checks,
  ))
    if (program !== 'git' && program !== manager)
      throw new AgentWorkflowError(
        msg('profile.checkProgram', { check, manager }),
        { code: 'INVALID_CONFIGURATION', stage: 'preflight' },
      );
}

// npm run exits 0 for a script that is an empty text, so a gate with one
// would be green without a check. A missing script stays with npm: exit 1.
// With ignore-scripts npm leaves out the pre and post scripts of a gate.
async function assertNpmScripts({
  runner,
  repositoryRoot,
  environment,
  profile,
  ignoreScripts,
}) {
  const manifests = new Map();
  const readScripts = async (check, workspace) => {
    if (workspace === undefined) {
      const manifest = parseJsonObject(
        await readFile(join(repositoryRoot, 'package.json')),
      );
      return [manifest?.scripts];
    }
    const result = await safeRun(
      runner,
      'npm',
      ['pkg', 'get', 'scripts', '--workspace', workspace],
      {
        cwd: repositoryRoot,
        env: environment,
        stage: 'preflight',
        timeoutMs: 30_000,
        // The scripts as they are, not redacted.
        exactStdoutLimitBytes: MAX_FILE_BYTES,
      },
      msg('npm.settingsUnreadable'),
    );
    const scripts =
      result.code === 0
        ? parseJsonObject(Buffer.from(result.stdout))
        : undefined;
    if (!scripts)
      throw new AgentWorkflowError(
        msg('npm.workspaceUnreadable', {
          check,
          detail: conciseProcessFailure(result),
        }),
        { code: 'INVALID_CONFIGURATION', stage: 'preflight' },
      );
    return Object.values(scripts);
  };
  for (const [check, { program, args }] of Object.entries(
    resolveRunnerProfile(profile).checks,
  )) {
    if (program !== 'npm') continue;
    const { script, workspace } = parseNpmScriptArgv(args);
    if (!manifests.has(workspace))
      manifests.set(workspace, await readScripts(check, workspace));
    const texts = (name) =>
      manifests
        .get(workspace)
        .filter((scripts) => typeof scripts?.[name] === 'string')
        .map((scripts) => scripts[name].trim());
    if (texts(script).includes(''))
      throw new AgentWorkflowError(msg('npm.emptyScript', { check }), {
        code: 'INVALID_CONFIGURATION',
        stage: 'preflight',
      });
    const left = [`pre${script}`, `post${script}`].find((name) =>
      texts(name).some((text) => text !== ''),
    );
    if (ignoreScripts && left !== undefined)
      throw new AgentWorkflowError(
        msg('npm.ignoredScript', { check, script: left }),
        { code: 'INVALID_CONFIGURATION', stage: 'preflight' },
      );
  }
}

// pnpm run exits 0 without running anything when a setting that Ringi cannot
// override says so, when --filter matches no package, when the filtered package
// has no script test, and for a script of blanks only. Any other missing
// script stays with pnpm: exit 1. The manifests and pnpm-workspace.yaml are
// dependency inputs, so what holds here holds for the gates. Returns the
// pnpmfiles that the settings name, which become dependency inputs too.
async function assertPnpmGates({ runner, repositoryRoot, environment, profile }) {
  const gates = Object.entries(resolveRunnerProfile(profile).checks)
    .filter(([, { program }]) => program === 'pnpm')
    .map(([check, { args }]) => ({ check, ...parsePnpmScriptArgv(args) }));
  if (gates.length === 0) return [];
  const refuse = (key, values) => {
    throw new AgentWorkflowError(msg(key, values), {
      code: 'INVALID_CONFIGURATION',
      stage: 'preflight',
    });
  };
  const readJson = async (args, settings) => {
    const result = await safeRun(
      runner,
      'pnpm',
      [...args, '--json'],
      {
        cwd: repositoryRoot,
        env: { ...environment, ...settings },
        stage: 'preflight',
        timeoutMs: 30_000,
        exactStdoutLimitBytes: MAX_FILE_BYTES,
      },
      msg('pnpm.settingsUnreadable'),
    );
    let answer;
    try {
      answer = JSON.parse(result.stdout);
      if (result.code === 0) return answer;
    } catch {
      // Refused below.
    }
    // The message of pnpm goes on with an excerpt of the broken file.
    const { code, message } = answer?.error ?? {};
    return refuse('pnpm.settingsInvalid', {
      detail: code
        ? redactSensitive(`${code}: ${String(message).split('\n')[0]}`)
        : conciseProcessFailure(result),
    });
  };
  // Without the variable pnpm runs every pnpmfile before it answers.
  const settings = await readJson(['config', 'list'], {
    PNPM_CONFIG_IGNORE_PNPMFILE: 'true',
  });
  const refused = PNPM_REFUSED_SETTINGS.find(
    (name) =>
      settings[name] &&
      (name !== 'recursive' || gates.some(({ filter }) => filter === undefined)),
  );
  if (refused) refuse('pnpm.refusedSetting', { setting: refused });
  // The scripts of every package that --filter selects. pnpm also takes a
  // package.yaml or package.json5, which only pnpm can read.
  const readScripts = async (filter) => {
    const select = filter === undefined ? [] : ['--filter', filter];
    const packages =
      filter === undefined
        ? [{ path: repositoryRoot }]
        : await readJson([...select, 'list', '--depth', '-1']);
    const manifests = await Promise.all(
      packages.map(({ path }) =>
        readFile(join(path, 'package.json')).then(parseJsonObject, () => null),
      ),
    );
    return (
      manifests.includes(null)
        ? Object.values(await readJson([...select, 'pkg', 'get', 'scripts']))
        : manifests
    ).map((manifest) => manifest?.scripts);
  };
  const scripts = new Map();
  for (const { check, filter, script } of gates) {
    if (!scripts.has(filter)) scripts.set(filter, await readScripts(filter));
    if (scripts.get(filter).length === 0)
      refuse('pnpm.noPackage', { check, filter });
    const texts = scripts
      .get(filter)
      .map((entries) => entries?.[script])
      .filter((text) => typeof text === 'string')
      .map((text) => text.trim());
    if (
      texts.includes('') ||
      (filter !== undefined && script === 'test' && texts.length === 0)
    )
      refuse('pnpm.emptyScript', { check });
  }
  return [settings.pnpmfile, settings.globalPnpmfile]
    .flat()
    .filter((path) => typeof path === 'string' && path !== '');
}

// The npm of PATH and the settings of an npm project outside a run (doctor),
// in a temporary environment that is removed. npm would write its logs to the
// home directory otherwise.
async function checkNpmProject({ runner, repositoryRoot, source }) {
  const tempRoot = await mkdtemp(join(tmpdir(), 'ringi-npm-'));
  try {
    const { npm } = await createCheckEnvironment({
      runner,
      repositoryRoot,
      tempRoot,
      source,
    });
    return npm;
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
}

// What the preflight of a run checks of the package manager, the gates and the
// installed dependencies, outside a run (doctor), with the same functions and
// in a temporary directory that is removed.
async function checkProjectDependencies({
  runner,
  repositoryRoot,
  source,
  profile,
}) {
  const tempRoot = await mkdtemp(join(tmpdir(), 'ringi-dependencies-'));
  try {
    const npm = Boolean(await readNpmProject(repositoryRoot));
    const dependencyMetadata = await createDependencyMetadataFingerprint({
      repositoryRoot,
      npm,
    });
    const dependencyInputs = await createDependencyInputFingerprint({
      runner,
      repositoryRoot,
      npm,
    });
    const { environment } = await createCheckEnvironment({
      runner,
      repositoryRoot,
      tempRoot,
      source,
      profile,
    });
    await verifyInstalledDependencyState({
      runner,
      repositoryRoot,
      dependencyMetadata,
      dependencyInputs,
      environment,
      tempRoot,
    });
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
}

// The sandbox check of a round outside a run (doctor), with the round's
// isolated environment and in an empty repository of its own: where the
// sandbox does not hold, the check command writes to the Git directory for a
// moment. The temporary directory is removed.
async function checkImplementerSandbox({ runner, source, adapter }) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'ringi-sandbox-')));
  try {
    const tempRoot = join(base, 'temp');
    const repositoryRoot = join(base, 'repository');
    const env = await createIsolatedCodexEnvironment({
      tempRoot,
      source,
      corepackHome: join(base, 'corepack'),
    });
    await requiredRun(
      runner,
      'git',
      ['init', '--quiet', repositoryRoot],
      {
        cwd: base,
        env: { ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
        stage: 'preflight',
        timeoutMs: 15_000,
      },
      'git init',
    );
    await runSandboxCheck({
      runner,
      adapter,
      taskMode: DEFAULT_TASK_MODE,
      repositoryRoot,
      tempRoot,
      env,
      round: 1,
    });
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

function parsePinnedPnpmSpecification(specification) {
  if (typeof specification !== 'string') {
    throw new AgentWorkflowError(
      msg('pnpm.pinExact'),
      { code: 'INVALID_PACKAGE_MANAGER', stage: 'preflight' },
    );
  }
  const managerSeparator = specification.indexOf('@');
  if (
    managerSeparator <= 0 ||
    managerSeparator !== specification.lastIndexOf('@')
  ) {
    throw new AgentWorkflowError(
      msg('pnpm.pinFormat'),
      { code: 'INVALID_PACKAGE_MANAGER', stage: 'preflight' },
    );
  }
  const manager = specification.slice(0, managerSeparator);
  const reference = specification.slice(managerSeparator + 1);
  if (manager !== 'pnpm') {
    throw new AgentWorkflowError(
      msg('pnpm.onlyPnpm'),
      { code: 'INVALID_PACKAGE_MANAGER', stage: 'preflight' },
    );
  }
  const integritySeparator = reference.indexOf('+');
  const version =
    integritySeparator === -1
      ? reference
      : reference.slice(0, integritySeparator);
  const integrity =
    integritySeparator === -1
      ? undefined
      : reference.slice(integritySeparator + 1);
  if (!EXACT_SEMVER_PATTERN.test(version)) {
    throw new AgentWorkflowError(
      msg('pnpm.pinSemver'),
      { code: 'INVALID_PACKAGE_MANAGER', stage: 'preflight' },
    );
  }
  if (integrity !== undefined) {
    const match = /^(sha1|sha224|sha256|sha384|sha512)\.([0-9a-f]+)$/.exec(
      integrity,
    );
    const expectedLength = match
      ? COREPACK_INTEGRITY_HEX_LENGTHS.get(match[1])
      : undefined;
    if (!match || match[2].length !== expectedLength) {
      throw new AgentWorkflowError(
        msg('pnpm.integritySuffix'),
        { code: 'INVALID_PACKAGE_MANAGER', stage: 'preflight' },
      );
    }
  }
  return { specification, version, integrity };
}

async function readPinnedPnpmVersion(repositoryRoot) {
  const packagePath = join(repositoryRoot, 'package.json');
  const metadata = await lstat(packagePath).catch(() => undefined);
  if (!metadata?.isFile() || metadata.isSymbolicLink()) {
    throw new AgentWorkflowError(
      msg('pnpm.packageJsonRegular'),
      { code: 'INVALID_PACKAGE_MANAGER', stage: 'preflight' },
    );
  }
  const raw = await readFile(packagePath, 'utf8');
  let packageJson;
  try {
    packageJson = JSON.parse(raw);
  } catch {
    throw new AgentWorkflowError(msg('pnpm.packageJsonInvalid'), {
      code: 'INVALID_PACKAGE_MANAGER',
      stage: 'preflight',
    });
  }
  return parsePinnedPnpmSpecification(packageJson.packageManager);
}

// version: an exact one without build metadata (parsePinnedPnpmSpecification).
// A pre-release of the lowest version comes before it.
function assertSupportedPnpmVersion(version) {
  const [release] = version.split('-', 1);
  const lowest = MINIMUM_PNPM_VERSION.split('.').map(Number);
  const difference = release
    .split('.')
    .map((number, index) => Number(number) - lowest[index])
    .find((value) => value !== 0);
  if (difference > 0 || (difference === undefined && release === version)) return;
  throw new AgentWorkflowError(
    msg('pnpm.unsupportedVersion', { version, minimum: MINIMUM_PNPM_VERSION }),
    { code: 'INVALID_PACKAGE_MANAGER', stage: 'preflight' },
  );
}

function resolveCorepackHome(source = process.env) {
  const fallbackHome = source.HOME || homedir();
  const cacheBase =
    source.COREPACK_HOME ??
    source.XDG_CACHE_HOME ??
    source.LOCALAPPDATA ??
    join(
      fallbackHome,
      process.platform === 'win32' ? 'AppData/Local' : '.cache',
    );
  const candidate = source.COREPACK_HOME
    ? cacheBase
    : join(cacheBase, 'node', 'corepack');
  if (!isAbsolute(candidate)) {
    throw new AgentWorkflowError(
      msg('corepack.homeAbsolute'),
      { code: 'INVALID_COREPACK_CACHE', stage: 'preflight' },
    );
  }
  return resolve(candidate);
}

async function walkCorepackTree({
  sourceRoot,
  maxEntries = MAX_COREPACK_CACHE_ENTRIES,
  maxBytes = MAX_COREPACK_CACHE_BYTES,
  onDirectory = async () => {},
  onFile = async () => {},
}) {
  const rootMetadata = await lstat(sourceRoot).catch(() => undefined);
  if (!rootMetadata?.isDirectory() || rootMetadata.isSymbolicLink()) {
    throw new AgentWorkflowError(
      msg('corepack.versionMissing'),
      { code: 'PNPM_CACHE_MISSING', stage: 'preflight' },
    );
  }
  const realRoot = await realpath(sourceRoot);
  let entryCount = 0;
  let totalBytes = 0;
  const manifest = [];

  async function visit(relativePath = '') {
    const directory = relativePath
      ? join(sourceRoot, relativePath)
      : sourceRoot;
    const entries = await readdir(directory, { withFileTypes: true });
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      const childRelative = relativePath
        ? join(relativePath, entry.name)
        : entry.name;
      const child = join(sourceRoot, childRelative);
      const metadata = await lstat(child);
      entryCount += 1;
      if (entryCount > maxEntries) {
        throw new AgentWorkflowError(
          msg('corepack.cacheEntries', { limit: maxEntries }),
          { code: 'COREPACK_CACHE_LIMIT', stage: 'preflight' },
        );
      }
      if (metadata.isSymbolicLink()) {
        throw new AgentWorkflowError(
          msg('corepack.cacheLink', { path: JSON.stringify(childRelative) }),
          { code: 'COREPACK_CACHE_SYMLINK', stage: 'preflight' },
        );
      }
      const actual = await realpath(child);
      if (!pathIsInside(realRoot, actual)) {
        throw new AgentWorkflowError(
          msg('corepack.cacheEscape'),
          { code: 'COREPACK_CACHE_ESCAPE', stage: 'preflight' },
        );
      }
      if (metadata.isDirectory()) {
        await onDirectory(childRelative);
        manifest.push({ path: childRelative, type: 'directory' });
        await visit(childRelative);
        continue;
      }
      if (!metadata.isFile()) {
        throw new AgentWorkflowError(
          msg('corepack.cacheUnsupported', {
            path: JSON.stringify(childRelative),
          }),
          { code: 'INVALID_COREPACK_CACHE', stage: 'preflight' },
        );
      }
      totalBytes += metadata.size;
      if (totalBytes > maxBytes) {
        throw new AgentWorkflowError(
          msg('corepack.cacheBytes', { limit: maxBytes }),
          { code: 'COREPACK_CACHE_LIMIT', stage: 'preflight' },
        );
      }
      const handle = await open(
        child,
        fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW,
      );
      let content;
      try {
        const openedMetadata = await handle.stat();
        if (!openedMetadata.isFile() || openedMetadata.size !== metadata.size) {
          throw new AgentWorkflowError(
            msg('corepack.cacheChangedRead'),
            { code: 'COREPACK_CACHE_CHANGED', stage: 'preflight' },
          );
        }
        content = await handle.readFile();
      } finally {
        await handle.close();
      }
      const hash = createHash('sha256').update(content).digest('hex');
      manifest.push({
        path: childRelative,
        type: 'file',
        size: content.length,
        hash,
      });
      await onFile(childRelative, content, metadata.mode);
    }
  }

  await visit();
  return {
    entryCount,
    totalBytes,
    hash: createHash('sha256').update(JSON.stringify(manifest)).digest('hex'),
  };
}

async function copyPinnedCorepackCache({
  sourceHome,
  targetHome,
  version,
  maxEntries = MAX_COREPACK_CACHE_ENTRIES,
  maxBytes = MAX_COREPACK_CACHE_BYTES,
}) {
  const sourceRoot = join(sourceHome, 'v1', 'pnpm', version);
  const targetRoot = join(targetHome, 'v1', 'pnpm', version);
  const sourceHomeMetadata = await lstat(sourceHome).catch(() => undefined);
  if (!sourceHomeMetadata) {
    throw new AgentWorkflowError(msg('corepack.homeMissing'), {
      code: 'PNPM_CACHE_MISSING',
      stage: 'preflight',
    });
  }
  if (
    !sourceHomeMetadata.isDirectory() ||
    sourceHomeMetadata.isSymbolicLink()
  ) {
    throw new AgentWorkflowError(
      msg('corepack.homeNotDirectory'),
      { code: 'INVALID_COREPACK_CACHE', stage: 'preflight' },
    );
  }
  for (const component of [
    join(sourceHome, 'v1'),
    join(sourceHome, 'v1', 'pnpm'),
    sourceRoot,
  ]) {
    const metadata = await lstat(component).catch(() => undefined);
    if (metadata?.isSymbolicLink()) {
      throw new AgentWorkflowError(
        msg('corepack.pinnedLink'),
        { code: 'COREPACK_CACHE_SYMLINK', stage: 'preflight' },
      );
    }
  }
  const realSourceHome = await realpath(sourceHome);
  const realSourceRoot = await realpath(sourceRoot).catch(() => undefined);
  if (realSourceRoot && !pathIsInside(realSourceHome, realSourceRoot)) {
    throw new AgentWorkflowError(
      msg('corepack.pinnedEscape'),
      { code: 'COREPACK_CACHE_ESCAPE', stage: 'preflight' },
    );
  }
  if (await lstat(targetRoot).catch(() => undefined)) {
    throw new AgentWorkflowError(msg('corepack.isolatedExists'), {
      code: 'INVALID_COREPACK_CACHE',
      stage: 'preflight',
    });
  }
  await mkdir(targetRoot, { recursive: true, mode: 0o700 });
  const copied = await walkCorepackTree({
    sourceRoot,
    maxEntries,
    maxBytes,
    onDirectory: async (relativePath) => {
      await mkdir(join(targetRoot, relativePath), {
        recursive: true,
        mode: 0o700,
      });
    },
    onFile: async (relativePath, content, mode) => {
      const target = join(targetRoot, relativePath);
      await writeFile(target, content, {
        mode: (mode & 0o111) !== 0 ? 0o500 : 0o400,
      });
    },
  });
  const sourceAfter = await walkCorepackTree({
    sourceRoot,
    maxEntries,
    maxBytes,
  });
  if (copied.hash !== sourceAfter.hash) {
    throw new AgentWorkflowError(
      msg('corepack.sourceChanged'),
      { code: 'COREPACK_CACHE_CHANGED', stage: 'preflight' },
    );
  }
  return { ...copied, sourceRoot, targetRoot };
}

async function validatePinnedCorepackIntegrity(cacheRoot, pinned) {
  if (!pinned.integrity) return;
  const metadataPath = join(cacheRoot, '.corepack');
  const metadata = await lstat(metadataPath).catch(() => undefined);
  if (!metadata?.isFile() || metadata.isSymbolicLink()) {
    throw new AgentWorkflowError(
      msg('corepack.integrityMissing'),
      { code: 'PNPM_INTEGRITY_MISMATCH', stage: 'preflight' },
    );
  }
  let corepackMetadata;
  try {
    corepackMetadata = JSON.parse(await readFile(metadataPath, 'utf8'));
  } catch {
    throw new AgentWorkflowError(
      msg('corepack.integrityInvalid'),
      { code: 'PNPM_INTEGRITY_MISMATCH', stage: 'preflight' },
    );
  }
  const expectedReference = `${pinned.version}+${pinned.integrity}`;
  if (
    corepackMetadata?.hash !== pinned.integrity ||
    corepackMetadata?.locator?.name !== 'pnpm' ||
    corepackMetadata?.locator?.reference !== expectedReference
  ) {
    throw new AgentWorkflowError(
      msg('corepack.integrityMismatch'),
      { code: 'PNPM_INTEGRITY_MISMATCH', stage: 'preflight' },
    );
  }
}

async function preparePinnedCorepackCopy({
  sourceHome,
  targetHome,
  pinned,
  maxEntries,
  maxBytes,
}) {
  const copied = await copyPinnedCorepackCache({
    sourceHome,
    targetHome,
    version: pinned.version,
    maxEntries,
    maxBytes,
  });
  await validatePinnedCorepackIntegrity(copied.targetRoot, pinned);
  return {
    entryCount: copied.entryCount,
    totalBytes: copied.totalBytes,
    manifestHash: copied.hash,
    targetRoot: copied.targetRoot,
  };
}

async function assertPreparedCorepackCacheUnchanged({
  cache,
  stage = 'checks',
}) {
  const current = await walkCorepackTree({
    sourceRoot: cache.targetRoot,
    maxEntries: MAX_COREPACK_CACHE_ENTRIES,
    maxBytes: MAX_COREPACK_CACHE_BYTES,
  });
  if (
    current.hash !== cache.manifestHash ||
    current.entryCount !== cache.entryCount ||
    current.totalBytes !== cache.totalBytes
  ) {
    throw new AgentWorkflowError(
      msg('corepack.checkCacheChanged'),
      { code: 'COREPACK_CACHE_CHANGED', stage },
    );
  }
}

async function verifyPinnedPnpm({
  runner,
  repositoryRoot,
  environment,
  version,
  label,
}) {
  const versionResult = await requiredRun(
    runner,
    'pnpm',
    ['--version'],
    {
      cwd: repositoryRoot,
      env: environment,
      stage: 'preflight',
      timeoutMs: 30_000,
      exactStdoutLimitBytes: MAX_GIT_SCALAR_BYTES,
    },
    msg('corepack.runPinned', { label }),
  );
  const actualVersion = versionResult.stdout.trim();
  if (actualVersion !== version) {
    throw new AgentWorkflowError(
      msg('corepack.versionMismatch', {
        label,
        actual: JSON.stringify(actualVersion),
        expected: JSON.stringify(version),
      }),
      { code: 'PNPM_VERSION_MISMATCH', stage: 'preflight' },
    );
  }
}

// The npm of the project comes from PATH and is trusted like Node.js and Git:
// no Corepack and no copy, only its version is checked.
async function createNpmCheckEnvironment({
  runner,
  repositoryRoot,
  tempRoot,
  source,
  profile,
  dockerHost,
  pinned,
}) {
  await findExecutable('npm', source);
  const [environment, codexEnvironment] = await Promise.all([
    createIsolatedCheckEnvironment({ tempRoot, source, npm: true }),
    createIsolatedCodexEnvironment({ tempRoot, source, npm: true }),
  ]);
  const version = await verifyNpmVersion({
    runner,
    repositoryRoot,
    environment,
    expected: pinned.version,
  });
  const { ignoreScripts } = await assertNpmSettings({
    runner,
    repositoryRoot,
    environment,
  });
  if (profile !== undefined)
    await assertNpmScripts({
      runner,
      repositoryRoot,
      environment,
      profile,
      ignoreScripts,
    });
  return {
    environment,
    codexEnvironment,
    dockerHost,
    npm: { required: pinned.specification, version },
  };
}

// What the gates run with must be what the preflight checked: the version of
// npm, or the isolated Corepack cache.
async function assertPackageManagerUnchanged({
  runner,
  repositoryRoot,
  prepared,
  stage,
}) {
  if (prepared.gitGatesOnly) return;
  if (prepared.npm)
    await verifyNpmVersion({
      runner,
      repositoryRoot,
      environment: prepared.environment,
      expected: prepared.npm.version,
      stage,
    });
  else
    await assertPreparedCorepackCacheUnchanged({ cache: prepared.cache, stage });
}

// profile: with it, every gate must fit the package manager of the project.
// gitGatesOnly: the gates are git commands alone, which need no package manager,
// so none is started. The working tree may be a pull request, and every pnpm
// command, pnpm --version too, first runs the pnpmfiles of the project.
async function createCheckEnvironment({
  runner,
  repositoryRoot,
  tempRoot,
  source = process.env,
  profile,
  gitGatesOnly = false,
  anyPnpmVersion = false,
  maxEntries,
  maxBytes,
}) {
  const dockerHost = readOptionalLocalDockerHost(source);
  const { manager, ...pinned } = await readPackageManager(repositoryRoot);
  if (profile !== undefined) assertCheckPrograms(profile, manager);
  if (gitGatesOnly)
    return {
      environment: await createIsolatedCheckEnvironment({
        tempRoot,
        source,
        corepackHome: join(tempRoot, 'check-environment', 'corepack'),
        npm: manager === 'npm',
      }),
      dockerHost,
      gitGatesOnly: true,
    };
  if (manager === 'npm')
    return createNpmCheckEnvironment({
      runner,
      repositoryRoot,
      tempRoot,
      source,
      profile,
      dockerHost,
      pinned,
    });
  if (!anyPnpmVersion) assertSupportedPnpmVersion(pinned.version);
  const sourceHome = resolveCorepackHome(source);
  const codexCorepackHome = join(tempRoot, 'codex-environment', 'corepack');
  const checkCorepackHome = join(tempRoot, 'check-environment', 'corepack');
  let codexCache;
  let checkCache;
  try {
    codexCache = await preparePinnedCorepackCopy({
      sourceHome,
      targetHome: codexCorepackHome,
      pinned,
      maxEntries,
      maxBytes,
    });
    checkCache = await preparePinnedCorepackCopy({
      sourceHome,
      targetHome: checkCorepackHome,
      pinned,
      maxEntries,
      maxBytes,
    });
  } catch (error) {
    if (
      error instanceof AgentWorkflowError &&
      error.code === 'PNPM_CACHE_MISSING'
    ) {
      throw new AgentWorkflowError(
        msg('corepack.cacheMissing', { specification: pinned.specification }),
        { code: 'PNPM_CACHE_MISSING', stage: 'preflight' },
      );
    }
    throw error;
  }
  if (
    resolve(codexCache.targetRoot) === resolve(checkCache.targetRoot) ||
    codexCache.manifestHash !== checkCache.manifestHash
  ) {
    throw new AgentWorkflowError(
      msg('corepack.copiesUnconfirmed'),
      { code: 'COREPACK_CACHE_CHANGED', stage: 'preflight' },
    );
  }
  const environment = await createIsolatedCheckEnvironment({
    tempRoot,
    source,
    corepackHome: checkCorepackHome,
  });
  const codexEnvironment = await createIsolatedCodexEnvironment({
    tempRoot,
    source,
    corepackHome: codexCorepackHome,
  });
  await verifyPinnedPnpm({
    runner,
    repositoryRoot,
    environment: codexEnvironment,
    version: pinned.version,
    label: msg('corepack.labelWriter'),
  });
  await verifyPinnedPnpm({
    runner,
    repositoryRoot,
    environment,
    version: pinned.version,
    label: msg('corepack.labelChecks'),
  });
  const pnpmfiles =
    profile === undefined
      ? []
      : await assertPnpmGates({ runner, repositoryRoot, environment, profile });
  return {
    environment,
    codexEnvironment,
    dockerHost,
    pnpmfiles,
    packageManager: pinned.specification,
    pnpmVersion: pinned.version,
    cache: checkCache,
    caches: { codex: codexCache, checks: checkCache },
  };
}

function createRunId(
  now = new Date(),
  random = randomBytes(4).toString('hex'),
) {
  return `${now.toISOString().replace(/[:.]/g, '-')}--${random}`;
}

function codexSchema(taskMode = DEFAULT_TASK_MODE) {
  const selectedTaskMode = resolveTaskMode(taskMode);
  const responseProperties = {
    findingId: {
      type: 'string',
      pattern: `^${FINDING_ID_PREFIX}[0-9a-f]{24}$`,
    },
    status: {
      type: 'string',
      enum: ['CONFIRMED', 'REJECTED', 'NEEDS_HUMAN'],
    },
    analysis: { type: 'string', maxLength: 2_000 },
    evidence: { type: 'string', maxLength: 4_000 },
    fix: { type: 'string', maxLength: 2_000 },
    regressionTest: { type: 'string', maxLength: 2_000 },
    checks: {
      type: 'array',
      maxItems: 20,
      items: {
        type: 'string',
        minLength: 1,
        maxLength: MAX_FINDING_RESPONSE_CHECK_CHARACTERS,
        pattern: FINDING_RESPONSE_CHECK_SCHEMA_PATTERN,
      },
    },
    question: { type: 'string', maxLength: 2_000 },
  };
  const required = [
    'status',
    'changes',
    'checks',
    'deferred',
    'summary',
    'findingResponses',
  ];
  const properties = {
    status: {
      type: 'string',
      enum: [
        'COMPLETED',
        'NEEDS_HUMAN_DECISION',
        'NEEDS_PERMISSION',
        'BLOCKED',
      ],
    },
    changes: { type: 'array', items: { type: 'string' }, maxItems: 20 },
    checks: {
      type: 'array',
      items: {
        type: 'string',
        ...(selectedTaskMode === 'analysis' ? { maxLength: 500 } : {}),
      },
      maxItems: 20,
    },
    deferred: {
      type: 'array',
      items: {
        type: 'string',
        ...(selectedTaskMode === 'analysis' ? { maxLength: 500 } : {}),
      },
      maxItems: 20,
    },
    summary: { type: 'string', maxLength: 2_000 },
    findingResponses: {
      type: 'array',
      maxItems: 50,
      items: {
        type: 'object',
        additionalProperties: false,
        required: FINDING_RESPONSE_FIELDS,
        properties: responseProperties,
      },
    },
  };
  if (selectedTaskMode === 'analysis') {
    required.push('fullAnalysis');
    properties.fullAnalysis = {
      type: 'string',
      minLength: ANALYSIS_COMPLETENESS_SENTINEL.length + 1,
      maxLength: MAX_ANALYSIS_ARTIFACT_BYTES,
    };
  }
  return {
    type: 'object',
    additionalProperties: false,
    required,
    properties,
  };
}

function readConfirmationSchema() {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['path', 'sha256', 'fullyRead'],
    properties: {
      path: { type: 'string', minLength: 1, maxLength: 500 },
      sha256: { type: 'string', pattern: '^[0-9a-f]{64}$' },
      fullyRead: { type: 'boolean' },
    },
  };
}

// What the reviewer saw and did not report as a finding, with its reason. For
// a person only: it never changes the verdict, the rounds or a stop code, and
// neither the writer nor a later reviewer gets it.
const MAX_NOT_REPORTED = 20;
const NOT_REPORTED_FIELDS = Object.freeze([
  'file',
  'anchor',
  'location',
  'observation',
  'reason',
]);

function claudeSchema(taskMode = DEFAULT_TASK_MODE) {
  const selectedTaskMode = resolveTaskMode(taskMode);
  const required = [
    'verdict',
    'findings',
    'notReported',
    'checks',
    'confirmedNoChanges',
  ];
  const text = (maxLength) => ({ type: 'string', minLength: 1, maxLength });
  const properties = {
    verdict: { type: 'string', enum: ['APPROVE', 'REQUEST_CHANGES'] },
    findings: {
      type: 'array',
      maxItems: 50,
      items: {
        type: 'object',
        additionalProperties: false,
        required: [
          'severity',
          'file',
          'anchor',
          'category',
          'location',
          'impact',
          'recommendation',
        ],
        properties: {
          severity: {
            type: 'string',
            enum: FINDING_SEVERITIES,
          },
          findingId: {
            type: 'string',
            pattern: `^${FINDING_ID_PREFIX}[0-9a-f]{24}$`,
          },
          file: { type: 'string', minLength: 1, maxLength: 500 },
          anchor: { type: 'string', minLength: 1, maxLength: 500 },
          category: {
            type: 'string',
            pattern: '^[a-z][a-z0-9._-]{0,99}$',
          },
          location: { type: 'string', minLength: 1, maxLength: 500 },
          impact: { type: 'string', minLength: 1, maxLength: 2_000 },
          recommendation: {
            type: 'string',
            minLength: 1,
            maxLength: 2_000,
          },
        },
      },
    },
    notReported: {
      type: 'array',
      maxItems: MAX_NOT_REPORTED,
      items: {
        type: 'object',
        additionalProperties: false,
        required: NOT_REPORTED_FIELDS,
        properties: {
          file: text(500),
          anchor: text(500),
          location: text(500),
          observation: text(2_000),
          reason: text(2_000),
        },
      },
    },
    checks: {
      type: 'array',
      items: {
        type: 'string',
        ...(selectedTaskMode === 'analysis' ? { maxLength: 500 } : {}),
      },
      maxItems: 30,
    },
    confirmedNoChanges: { type: 'boolean' },
  };
  if (selectedTaskMode === 'analysis') {
    required.push('reviewConfirmation');
    properties.reviewConfirmation = {
      type: 'object',
      additionalProperties: false,
      required: ['task', 'manifest', 'artifact', 'documents'],
      properties: {
        task: readConfirmationSchema(),
        manifest: readConfirmationSchema(),
        artifact: readConfirmationSchema(),
        documents: {
          type: 'array',
          maxItems: MAX_ANALYSIS_REVIEW_FILES,
          items: readConfirmationSchema(),
        },
      },
    };
  }
  return {
    type: 'object',
    additionalProperties: false,
    required,
    properties,
  };
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function assertExactObjectKeys(value, expected, label, stage = 'implementer') {
  const actual = Object.keys(value).sort();
  const wanted = [...expected].sort();
  if (
    actual.length !== wanted.length ||
    actual.some((key, index) => key !== wanted[index])
  ) {
    throw new AgentWorkflowError(msg('output.wrongFields', { label }), {
      code: 'INVALID_AGENT_OUTPUT',
      stage,
    });
  }
}

function isNonEmptyString(value, maxLength) {
  return (
    typeof value === 'string' &&
    value.trim().length > 0 &&
    value.length <= maxLength
  );
}

function isReservedFindingResponseFieldLabel(value) {
  const delimiterIndex = value.search(/[:,]/u);
  const rawLabel = (
    delimiterIndex < 0 ? value : value.slice(0, delimiterIndex)
  ).trim();
  const unquotedLabel = rawLabel
    .replace(/^["'`]/u, '')
    .replace(/["'`]$/u, '')
    .trim()
    .toLowerCase();
  return FINDING_RESPONSE_RESERVED_RESULT_FIELD_SET.has(unquotedLabel);
}

function isStandaloneJsonStructuralFragment(value) {
  const compact = value.replace(/\s/gu, '');
  return (
    /^[{}\[\],:"'`]+$/u.test(compact) ||
    /^["'][^"'\\\r\n]+["']\s*:\s*[\[{]?\s*,?$/u.test(value)
  );
}

function containsForbiddenFindingResponseMarker(value) {
  const normalized = value.toLowerCase();
  return FINDING_RESPONSE_CHECK_FORBIDDEN_MARKERS.some((marker) =>
    normalized.includes(marker.toLowerCase()),
  );
}

function resemblesAnalysisArtifact(value, fullAnalysis) {
  if (/^(?:#{1,6}\s|```|~~~)/u.test(value)) return true;
  return (
    typeof fullAnalysis === 'string' &&
    [...value].length >= MIN_ANALYSIS_ARTIFACT_FRAGMENT_CHARACTERS &&
    fullAnalysis.includes(value)
  );
}

function isValidFindingResponseCheck(value, { fullAnalysis } = {}) {
  return (
    typeof value === 'string' &&
    [...value].length <= MAX_FINDING_RESPONSE_CHECK_CHARACTERS &&
    FINDING_RESPONSE_CHECK_SCHEMA_REGEX.test(value) &&
    !isReservedFindingResponseFieldLabel(value) &&
    !isStandaloneJsonStructuralFragment(value) &&
    !containsForbiddenFindingResponseMarker(value) &&
    !resemblesAnalysisArtifact(value, fullAnalysis)
  );
}

function validateFindingResponse(response, options = {}) {
  if (!isPlainObject(response)) {
    throw new AgentWorkflowError(
      msg('writer.invalidResponse'),
      {
        code: 'INVALID_AGENT_OUTPUT',
        stage: 'implementer',
      },
    );
  }
  const commonValid =
    typeof response.findingId === 'string' &&
    new RegExp(`^${FINDING_ID_PREFIX}[0-9a-f]{24}$`).test(response.findingId) &&
    ['CONFIRMED', 'REJECTED', 'NEEDS_HUMAN'].includes(response.status);
  if (!commonValid) {
    throw new AgentWorkflowError(
      msg('writer.invalidResponse'),
      {
        code: 'INVALID_AGENT_OUTPUT',
        stage: 'implementer',
      },
    );
  }
  assertExactObjectKeys(
    response,
    FINDING_RESPONSE_FIELDS,
    msg('label.findingResponse', { status: response.status }),
  );
  const fieldsValid =
    typeof response.analysis === 'string' &&
    response.analysis.length <= 2_000 &&
    typeof response.evidence === 'string' &&
    response.evidence.length <= 4_000 &&
    typeof response.fix === 'string' &&
    response.fix.length <= 2_000 &&
    typeof response.regressionTest === 'string' &&
    response.regressionTest.length <= 2_000 &&
    Array.isArray(response.checks) &&
    response.checks.length <= 20 &&
    response.checks.every((check) =>
      isValidFindingResponseCheck(check, options),
    ) &&
    typeof response.question === 'string' &&
    response.question.length <= 2_000;
  if (!fieldsValid) {
    throw new AgentWorkflowError(
      msg('writer.invalidResponse'),
      { code: 'INVALID_AGENT_OUTPUT', stage: 'implementer' },
    );
  }
  if (response.status === 'CONFIRMED') {
    if (
      !isNonEmptyString(response.analysis, 2_000) ||
      !isNonEmptyString(response.evidence, 4_000) ||
      !isNonEmptyString(response.fix, 2_000) ||
      !isNonEmptyString(response.regressionTest, 2_000) ||
      response.checks.length === 0 ||
      response.question !== ''
    ) {
      throw new AgentWorkflowError(
        msg('writer.confirmedFields'),
        { code: 'INVALID_AGENT_OUTPUT', stage: 'implementer' },
      );
    }
  } else if (response.status === 'REJECTED') {
    if (
      !isNonEmptyString(response.analysis, 2_000) ||
      !isNonEmptyString(response.evidence, 4_000) ||
      response.fix !== '' ||
      response.regressionTest !== '' ||
      response.question !== ''
    ) {
      throw new AgentWorkflowError(
        msg('writer.rejectedFields'),
        { code: 'INVALID_AGENT_OUTPUT', stage: 'implementer' },
      );
    }
  } else {
    if (
      !isNonEmptyString(response.question, 2_000) ||
      response.analysis !== '' ||
      response.evidence !== '' ||
      response.fix !== '' ||
      response.regressionTest !== '' ||
      response.checks.length !== 0
    ) {
      throw new AgentWorkflowError(
        msg('writer.needsHumanFields'),
        { code: 'INVALID_AGENT_OUTPUT', stage: 'implementer' },
      );
    }
  }
  return response;
}

function validateFindingResponseList(value, options = {}) {
  if (!Array.isArray(value) || value.length > 50) {
    throw new AgentWorkflowError(
      msg('writer.invalidResponses'),
      { code: 'INVALID_AGENT_OUTPUT', stage: 'implementer' },
    );
  }
  for (const response of value) validateFindingResponse(response, options);
  return value;
}

function validateFullAnalysis(value) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new AgentWorkflowError(
      msg('writer.analysisMissing'),
      { code: 'ANALYSIS_ARTIFACT_MISSING', stage: 'implementer' },
    );
  }
  const sizeBytes = Buffer.byteLength(value);
  if (sizeBytes > MAX_ANALYSIS_ARTIFACT_BYTES) {
    throw new AgentWorkflowError(msg('analysis.tooLarge'), {
      code: 'ANALYSIS_ARTIFACT_TOO_LARGE',
      stage: 'implementer',
    });
  }
  const sentinelIndex = value.indexOf(ANALYSIS_COMPLETENESS_SENTINEL);
  if (
    sentinelIndex < 0 ||
    sentinelIndex !== value.length - ANALYSIS_COMPLETENESS_SENTINEL.length ||
    value.lastIndexOf(ANALYSIS_COMPLETENESS_SENTINEL) !== sentinelIndex ||
    !value.slice(0, sentinelIndex).trim()
  ) {
    throw new AgentWorkflowError(
      msg('analysis.sentinel'),
      { code: 'ANALYSIS_ARTIFACT_INCOMPLETE', stage: 'implementer' },
    );
  }
  if (ANALYSIS_TRUNCATION_PATTERNS.some((pattern) => pattern.test(value))) {
    throw new AgentWorkflowError(msg('analysis.truncated'), {
      code: 'ANALYSIS_ARTIFACT_TRUNCATED',
      stage: 'implementer',
    });
  }
  const headings = markdownHeadings(value);
  if (headings.length === 0 || new Set(headings).size !== headings.length) {
    throw new AgentWorkflowError(
      msg('analysis.heading'),
      { code: 'ANALYSIS_ARTIFACT_INCOMPLETE', stage: 'implementer' },
    );
  }
  return {
    content: value,
    sizeBytes,
    sha256: createHash('sha256').update(Buffer.from(value)).digest('hex'),
    complete: true,
    headings,
  };
}

function validateCodexReport(
  value,
  expectedFindings = [],
  taskMode = DEFAULT_TASK_MODE,
) {
  const selectedTaskMode = resolveTaskMode(taskMode);
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new AgentWorkflowError(
      msg('writer.invalidResult'),
      {
        code: 'INVALID_AGENT_OUTPUT',
        stage: 'implementer',
      },
    );
  }
  if (
    selectedTaskMode === 'analysis' &&
    !Object.hasOwn(value, 'fullAnalysis')
  ) {
    throw new AgentWorkflowError(
      msg('writer.analysisFieldMissing'),
      { code: 'ANALYSIS_ARTIFACT_MISSING', stage: 'implementer' },
    );
  }
  assertExactObjectKeys(
    value,
    [
      'status',
      'changes',
      'checks',
      'deferred',
      'summary',
      'findingResponses',
      ...(selectedTaskMode === 'analysis' ? ['fullAnalysis'] : []),
    ],
    msg('label.writerResult'),
  );
  if (
    ![
      'COMPLETED',
      'NEEDS_HUMAN_DECISION',
      'NEEDS_PERMISSION',
      'BLOCKED',
    ].includes(value.status) ||
    !Array.isArray(value.changes) ||
    !Array.isArray(value.checks) ||
    !Array.isArray(value.deferred) ||
    typeof value.summary !== 'string' ||
    !Array.isArray(value.findingResponses) ||
    value.findingResponses.length > 50 ||
    value.changes.length > 20 ||
    value.checks.length > 20 ||
    value.deferred.length > 20 ||
    value.summary.length > 2_000 ||
    [value.changes, value.checks, value.deferred].some((items) =>
      items.some((item) => typeof item !== 'string'),
    )
  ) {
    throw new AgentWorkflowError(
      msg('writer.invalidResult'),
      {
        code: 'INVALID_AGENT_OUTPUT',
        stage: 'implementer',
      },
    );
  }
  if (selectedTaskMode === 'analysis') {
    validateFullAnalysis(value.fullAnalysis);
    if (
      value.changes.length !== 0 ||
      value.summary.includes(ANALYSIS_COMPLETENESS_SENTINEL) ||
      [...value.checks, ...value.deferred].some((item) => item.length > 500)
    ) {
      throw new AgentWorkflowError(
        msg('writer.analysisMetadata'),
        { code: 'INVALID_AGENT_OUTPUT', stage: 'implementer' },
      );
    }
  }
  const expectedIds = new Set(
    expectedFindings.map(({ findingId }) => findingId),
  );
  const findingResponseOptions =
    selectedTaskMode === 'analysis'
      ? { fullAnalysis: value.fullAnalysis }
      : undefined;
  const responseIds = new Set();
  for (const response of value.findingResponses) {
    validateFindingResponse(response, findingResponseOptions);
    if (!expectedIds.has(response.findingId)) {
      throw new AgentWorkflowError(
        msg('writer.unknownFindingId', {
          findingId: JSON.stringify(response.findingId),
        }),
        { code: 'INVALID_AGENT_OUTPUT', stage: 'implementer' },
      );
    }
    if (responseIds.has(response.findingId)) {
      throw new AgentWorkflowError(
        msg('writer.duplicateResponse', {
          findingId: JSON.stringify(response.findingId),
        }),
        { code: 'INVALID_AGENT_OUTPUT', stage: 'implementer' },
      );
    }
    responseIds.add(response.findingId);
  }
  const missing = [...expectedIds].filter(
    (findingId) => !responseIds.has(findingId),
  );
  if (missing.length > 0 || responseIds.size !== expectedIds.size) {
    throw new AgentWorkflowError(
      msg('writer.incompleteResponses', {
        missing: missing.join(', ') || msg('writer.responseCountMismatch'),
      }),
      { code: 'INVALID_AGENT_OUTPUT', stage: 'implementer' },
    );
  }
  const humanResponse = value.findingResponses.find(
    ({ status }) => status === 'NEEDS_HUMAN',
  );
  if (humanResponse) {
    if (!['COMPLETED', 'NEEDS_HUMAN_DECISION'].includes(value.status)) {
      throw new AgentWorkflowError(
        msg('writer.needsHumanConflict'),
        { code: 'INVALID_AGENT_OUTPUT', stage: 'implementer' },
      );
    }
    return value;
  }
  if (value.status !== 'COMPLETED') {
    throw new AgentWorkflowError(
      msg('writer.stopped', {
        status: value.status,
        summary: redactSensitive(value.summary),
      }),
      {
        code:
          value.status === 'NEEDS_PERMISSION'
            ? 'NEW_PERMISSION_REQUIRED'
            : 'HUMAN_DECISION_REQUIRED',
        stage: 'implementer',
      },
    );
  }
  return value;
}

function assertReadConfirmation(actual, expected, label) {
  if (!isPlainObject(actual)) {
    throw new AgentWorkflowError(msg('reviewer.readUnconfirmed', { label }), {
      code: 'ANALYSIS_REVIEW_UNCONFIRMED',
      stage: 'reviewer',
    });
  }
  assertExactObjectKeys(
    actual,
    ['path', 'sha256', 'fullyRead'],
    msg('label.confirmation', { label }),
    'reviewer',
  );
  if (
    actual.path !== expected?.path ||
    actual.sha256 !== expected?.sha256 ||
    actual.fullyRead !== true
  ) {
    throw new AgentWorkflowError(
      msg('reviewer.readMismatch', { label }),
      { code: 'ANALYSIS_REVIEW_UNCONFIRMED', stage: 'reviewer' },
    );
  }
}

function validateAnalysisReviewConfirmation(actual, expected) {
  if (!isPlainObject(expected)) {
    throw new AgentWorkflowError(
      msg('reviewer.manifestMissing'),
      { code: 'ANALYSIS_PACKAGE_INVALID', stage: 'reviewer' },
    );
  }
  if (!isPlainObject(actual)) {
    throw new AgentWorkflowError(
      msg('reviewer.confirmationMissing'),
      { code: 'ANALYSIS_REVIEW_UNCONFIRMED', stage: 'reviewer' },
    );
  }
  assertExactObjectKeys(
    actual,
    ['task', 'manifest', 'artifact', 'documents'],
    msg('label.analysisConfirmation'),
    'reviewer',
  );
  assertReadConfirmation(actual.task, expected.task, msg('label.readTask'));
  assertReadConfirmation(
    actual.manifest,
    expected.manifest,
    msg('label.readManifest'),
  );
  assertReadConfirmation(
    actual.artifact,
    expected.artifact,
    msg('label.readArtifact'),
  );
  if (
    !Array.isArray(actual.documents) ||
    actual.documents.length !== expected.documents.length
  ) {
    throw new AgentWorkflowError(
      msg('reviewer.filesUnconfirmed'),
      { code: 'ANALYSIS_REVIEW_FILES_UNCONFIRMED', stage: 'reviewer' },
    );
  }
  const expectedByPath = new Map(
    expected.documents.map((document) => [document.path, document]),
  );
  const seen = new Set();
  for (const document of actual.documents) {
    const path = document?.path;
    if (seen.has(path) || !expectedByPath.has(path)) {
      throw new AgentWorkflowError(
        msg('reviewer.filesMismatch'),
        { code: 'ANALYSIS_REVIEW_FILES_UNCONFIRMED', stage: 'reviewer' },
      );
    }
    seen.add(path);
    assertReadConfirmation(
      document,
      expectedByPath.get(path),
      msg('label.readReviewFile', { path: JSON.stringify(path) }),
    );
  }
}

function validateClaudeReview(
  value,
  {
    taskMode = DEFAULT_TASK_MODE,
    expectedConfirmation,
    analysisHeadings = [],
  } = {},
) {
  const selectedTaskMode = resolveTaskMode(taskMode);
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new AgentWorkflowError(
      msg('reviewer.invalidResult'),
      {
        code: 'INVALID_AGENT_OUTPUT',
        stage: 'reviewer',
      },
    );
  }
  assertExactObjectKeys(
    value,
    [
      'verdict',
      'findings',
      'notReported',
      'checks',
      'confirmedNoChanges',
      ...(selectedTaskMode === 'analysis' ? ['reviewConfirmation'] : []),
    ],
    msg('label.reviewerResult'),
    'reviewer',
  );
  if (
    !['APPROVE', 'REQUEST_CHANGES'].includes(value.verdict) ||
    !Array.isArray(value.findings) ||
    !Array.isArray(value.notReported) ||
    !Array.isArray(value.checks) ||
    value.confirmedNoChanges !== true ||
    value.findings.length > 50 ||
    value.notReported.length > MAX_NOT_REPORTED ||
    value.checks.length > 30 ||
    value.checks.some(
      (check) =>
        typeof check !== 'string' ||
        (selectedTaskMode === 'analysis' && check.length > 500),
    )
  ) {
    throw new AgentWorkflowError(
      msg('reviewer.invalidResult'),
      {
        code: 'INVALID_AGENT_OUTPUT',
        stage: 'reviewer',
      },
    );
  }
  if (selectedTaskMode === 'analysis')
    validateAnalysisReviewConfirmation(
      value.reviewConfirmation,
      expectedConfirmation,
    );
  // Without a finding there is nothing to correct, and the run would end with
  // APPROVE. APPROVE with findings is corrected like any other review, but not
  // in an analysis.
  if (
    (value.verdict === 'REQUEST_CHANGES' && value.findings.length === 0) ||
    (selectedTaskMode === 'analysis' &&
      value.verdict === 'APPROVE' &&
      value.findings.length !== 0)
  )
    throw new AgentWorkflowError(msg('reviewer.verdictConflict'), {
      code: 'INVALID_AGENT_OUTPUT',
      stage: 'reviewer',
    });
  const analysisHeadingSet = new Set(analysisHeadings);
  for (const finding of value.findings) {
    if (isPlainObject(finding)) {
      const keys = [
        'severity',
        'file',
        'anchor',
        'category',
        'location',
        'impact',
        'recommendation',
        ...(finding.findingId === undefined ? [] : ['findingId']),
      ];
      assertExactObjectKeys(
        finding,
        keys,
        msg('label.reviewerFinding'),
        'reviewer',
      );
    }
    if (
      !finding ||
      !FINDING_SEVERITIES.includes(finding.severity) ||
      [
        'file',
        'anchor',
        'category',
        'location',
        'impact',
        'recommendation',
      ].some(
        (field) => typeof finding[field] !== 'string' || !finding[field].trim(),
      ) ||
      finding.file.length > 500 ||
      finding.anchor.length > 500 ||
      finding.location.length > 500 ||
      finding.impact.length > 2_000 ||
      finding.recommendation.length > 2_000 ||
      !/^[a-z][a-z0-9._-]{0,99}$/.test(finding.category) ||
      (finding.findingId !== undefined &&
        !new RegExp(`^${FINDING_ID_PREFIX}[0-9a-f]{24}$`).test(
          finding.findingId,
        ))
    ) {
      throw new AgentWorkflowError(msg('reviewer.invalidFinding'), {
        code: 'INVALID_AGENT_OUTPUT',
        stage: 'reviewer',
      });
    }
    if (
      isAbsolute(finding.file) ||
      finding.file.split(/[\\/]/).includes('..')
    ) {
      throw new AgentWorkflowError(
        msg('reviewer.findingOutside'),
        {
          code: 'INVALID_AGENT_OUTPUT',
          stage: 'reviewer',
        },
      );
    }
    if (
      selectedTaskMode === 'analysis' &&
      (finding.file !== ANALYSIS_FINDING_FILE ||
        !analysisHeadingSet.has(finding.anchor))
    ) {
      throw new AgentWorkflowError(
        msg('reviewer.analysisFindingTarget'),
        { code: 'INVALID_AGENT_OUTPUT', stage: 'reviewer' },
      );
    }
  }
  for (const entry of value.notReported) {
    if (isPlainObject(entry))
      assertExactObjectKeys(
        entry,
        NOT_REPORTED_FIELDS,
        msg('label.reviewerNotReported'),
        'reviewer',
      );
    if (
      !isPlainObject(entry) ||
      !NOT_REPORTED_FIELDS.every((field) =>
        isNonEmptyString(
          entry[field],
          ['observation', 'reason'].includes(field) ? 2_000 : 500,
        ),
      ) ||
      (selectedTaskMode === 'analysis' &&
        (entry.file !== ANALYSIS_FINDING_FILE ||
          !analysisHeadingSet.has(entry.anchor)))
    )
      throw new AgentWorkflowError(msg('reviewer.invalidNotReported'), {
        code: 'INVALID_AGENT_OUTPUT',
        stage: 'reviewer',
      });
    normalizeFindingPath(entry.file);
  }
  return value;
}

// The notReported entries of a valid review for the report, with the paths
// as in findings and, with review lanes, the id of the lane.
function notReportedEntries(review, lane) {
  return review.notReported.map((entry) => ({
    ...entry,
    file: normalizeFindingPath(entry.file),
    ...(lane === undefined ? {} : { lane }),
  }));
}

// JSON text of a value, or '' when it has none (undefined, a function) or
// cannot be serialized.
function jsonText(value) {
  try {
    return JSON.stringify(value) ?? '';
  } catch {
    return '';
  }
}

function parseJson(value, label, stage) {
  try {
    return JSON.parse(value);
  } catch {
    throw new AgentWorkflowError(msg('output.invalidJson', { label }), {
      code: 'INVALID_AGENT_OUTPUT',
      stage,
    });
  }
}

export function parseClaudeOutput(
  stdout,
  options,
  adapter = claudeProvider,
) {
  const wrapper = parseJson(
    stdout.trim(),
    msg('label.reviewerOutput'),
    'reviewer',
  );
  const output = adapter.reviewer.reviewOutput(wrapper);
  if (output && Object.hasOwn(output, 'value')) {
    // A module from a profile: the core validates and uses a JSON copy of
    // the review (getters and proxies are read once), never the module's
    // object.
    return validateClaudeReview(
      isBuiltinProvider(adapter)
        ? output.value
        : parseJson(
            jsonText(output.value),
            msg('label.reviewerResult'),
            'reviewer',
          ),
      options,
    );
  }
  if (output) {
    return validateClaudeReview(
      parseJson(output.text, msg('label.reviewerResult'), 'reviewer'),
      options,
    );
  }
  throw new AgentWorkflowError(msg('reviewer.noStructuredOutput'), {
    code: 'INVALID_AGENT_OUTPUT',
    stage: 'reviewer',
  });
}

function codexPrompt({
  task,
  round,
  findings,
  taskMode = DEFAULT_TASK_MODE,
  codexModel = DEFAULT_IMPLEMENTER.model,
  // The implementer's project guidance (isPromptGuidance), implementation
  // mode only; without it the prompt is exactly the fixed one.
  guidance,
  npm = false,
  // The ids of the findings whose correction needs a regression proof.
  proofFindings,
}) {
  // Order of validation as before the move: model first, then task mode.
  const selectedCodexModel = resolveCodexModel(codexModel);
  const selectedTaskMode = resolveTaskMode(taskMode);
  // Prompts follow the locale of the run, like its messages.
  return buildCodexPrompt({
    locale: currentLocale(),
    ...promptGuidanceOption(guidance, selectedTaskMode, 'implementer'),
    ...(npm ? { npm: true } : {}),
    ...(proofFindings ? { proofFindings } : {}),
    task,
    round,
    findings,
    taskMode: selectedTaskMode,
    codexModel: selectedCodexModel,
    maxAnalysisArtifactBytes: MAX_ANALYSIS_ARTIFACT_BYTES,
    analysisCompletenessSentinel: ANALYSIS_COMPLETENESS_SENTINEL,
  });
}

function claudePrompt({
  task,
  taskMode = DEFAULT_TASK_MODE,
  instructionsPath,
  diffPath,
  gatesPath,
  correctionContextPath,
  originalTaskPath,
  manifestPath,
  analysisArtifactPath,
  integrityPath,
  expectedConfirmation,
  lane,
  lanePackage,
  // The reviewer's project guidance, as for codexPrompt.
  guidance,
}) {
  const selectedTaskMode = resolveTaskMode(taskMode);
  return buildClaudePrompt({
    locale: currentLocale(),
    ...promptGuidanceOption(guidance, selectedTaskMode, 'reviewer'),
    ...(lane === undefined ? {} : { lane: { id: lane.id, focus: lane.focus } }),
    ...(lane === undefined || lanePackage === undefined ? {} : { lanePackage }),
    task,
    taskMode: selectedTaskMode,
    instructionsPath,
    diffPath,
    gatesPath,
    correctionContextPath,
    originalTaskPath,
    manifestPath,
    analysisArtifactPath,
    integrityPath,
    expectedConfirmation,
    analysisFindingFile: ANALYSIS_FINDING_FILE,
  });
}

// The project guidance of a role as an option of the prompt builders: none
// without guidance; checked again here because it goes into the prompt, and
// refused outside the implementation mode (INVALID_CONFIGURATION).
function promptGuidanceOption(guidance, taskMode, stage) {
  if (guidance === undefined) return {};
  if (!isPromptGuidance(guidance) || taskMode !== 'implementation') {
    throw new AgentWorkflowError(msg('profile.invalid'), {
      code: 'INVALID_CONFIGURATION',
      stage,
    });
  }
  return { guidance };
}

// The SHA-256 of a role's project guidance in the report and the ledger, or
// null without guidance.
function promptGuidanceHash(guidance) {
  return guidance === undefined ? null : sha256Hex(guidance);
}

// The reviewer's prompt on a snapshot: the input of runClaudeReview, and the
// prompt whose size the review lane stage reports.
function reviewerPrompt({ task, taskMode, snapshot, lane, lanePackage, guidance }) {
  return claudePrompt({
    guidance,
    task,
    taskMode,
    instructionsPath: snapshot.instructionsPath,
    diffPath: snapshot.diffPath,
    gatesPath: snapshot.gatesPath,
    correctionContextPath: snapshot.correctionContextPath,
    originalTaskPath: snapshot.originalTaskPath,
    manifestPath: snapshot.manifestPath,
    analysisArtifactPath: snapshot.analysisArtifactPath,
    integrityPath: snapshot.integrityPath,
    expectedConfirmation: snapshot.expectedConfirmation,
    lane,
    lanePackage,
  });
}

// A lane's context package as the lane stage passes it to the prompt: the
// lane's paths, the names, and the file and SHA-256 of its part of the diff,
// never the diff itself. Checked again because it goes into the prompt.
const REVIEW_LANE_PACKAGE_KEYS = Object.freeze([
  'diffHash',
  'diffPath',
  'files',
  'laneFiles',
  'paths',
]);

function isReviewLanePackage(value, laneId) {
  const strings = (items) =>
    Array.isArray(items) && items.every((item) => typeof item === 'string');
  return (
    isPlainObject(value) &&
    Object.keys(value).sort().join() === REVIEW_LANE_PACKAGE_KEYS.join() &&
    normalizeReviewLanePaths(value.paths) !== undefined &&
    strings(value.files) &&
    strings(value.laneFiles) &&
    value.diffPath === reviewLaneDiffPath(laneId) &&
    typeof value.diffHash === 'string' &&
    /^[0-9a-f]{64}$/.test(value.diffHash)
  );
}

async function createGitGuard({ directory, gitPath, seal = true }) {
  const binDirectory = join(directory, 'guard-bin');
  const existing = await lstat(join(binDirectory, 'git')).catch(
    () => undefined,
  );
  if (existing?.isFile()) {
    if (seal) await chmod(binDirectory, 0o500);
    return binDirectory;
  }
  await mkdir(binDirectory, { recursive: true, mode: 0o700 });
  const guardPath = join(binDirectory, 'git');
  const source = `#!/usr/bin/env node
const { spawnSync } = require('node:child_process');
const allowed = new Set(${JSON.stringify([...READ_ONLY_GIT_SUBCOMMANDS])});
const args = process.argv.slice(2);
const subcommand = args[0];
if (!subcommand || subcommand.startsWith('-') || !allowed.has(subcommand)) {
  process.stderr.write(${JSON.stringify(`${msg('guard.gitBlocked')}\n`)});
  process.exit(126);
}
const result = spawnSync(${JSON.stringify(gitPath)}, args, { stdio: 'inherit', shell: false });
process.exit(result.status ?? 1);
`;
  await writeFile(guardPath, source, { mode: 0o500 });
  if (seal) await chmod(binDirectory, 0o500);
  return binDirectory;
}

// Returns the script invocation described by an allowed pnpm argv shape, or
// undefined for any other argv.
function parsePnpmScriptArgv(args) {
  let rest = args;
  let filter;
  if (rest[0] === '--filter') {
    filter = rest[1];
    if (!PNPM_PACKAGE_NAME.test(filter ?? '') || filter.includes('..'))
      return undefined;
    rest = rest.slice(2);
  }
  if (rest[0] === 'run') rest = rest.slice(1);
  const [script] = rest;
  if (
    rest.length !== 1 ||
    !PNPM_SCRIPT_NAME.test(script) ||
    PNPM_BUILTIN_COMMANDS.has(script)
  )
    return undefined;
  return { filter, script };
}

// The explicit [--filter package] run script form executed for an allowed
// pnpm script argv, whichever of the allowed shapes it uses.
function pnpmRunArgv(args) {
  const { filter, script } = parsePnpmScriptArgv(args);
  return [...(filter ? ['--filter', filter] : []), 'run', script];
}

// The same for npm: undefined for any argv but the allowed shapes, so also
// for every alias, abbreviation and option of npm.
function parseNpmScriptArgv(args) {
  if (args.length === 1)
    return args[0] === 'test' ? { script: 'test' } : undefined;
  const [run, script, option, workspace] = args;
  if (
    run !== 'run' ||
    !PNPM_SCRIPT_NAME.test(script) ||
    PNPM_BUILTIN_COMMANDS.has(script)
  )
    return undefined;
  if (args.length === 2) return { script };
  if (
    args.length !== 4 ||
    option !== '--workspace' ||
    !PNPM_PACKAGE_NAME.test(workspace) ||
    workspace.includes('..')
  )
    return undefined;
  return { script, workspace };
}

function npmRunArgv(args) {
  const { script, workspace } = parseNpmScriptArgv(args);
  return ['run', script, ...(workspace ? ['--workspace', workspace] : [])];
}

// Per program that runs package scripts: the parser of its allowed argv,
// the argv that is executed, and the settings it runs with.
const SCRIPT_PROGRAMS = Object.freeze({
  pnpm: Object.freeze({
    parse: parsePnpmScriptArgv,
    runArgv: pnpmRunArgv,
    settings: PNPM_ENVIRONMENT,
  }),
  npm: Object.freeze({
    parse: parseNpmScriptArgv,
    runArgv: npmRunArgv,
    settings: NPM_ENVIRONMENT,
  }),
});

function isAllowedGitCheckArgv(args) {
  const [subcommand, ...options] = args;
  return (
    subcommand === GIT_CHECK_SUBCOMMAND &&
    options.includes(GIT_CHECK_REQUIRED_OPTION) &&
    new Set(options).size === options.length &&
    options.every((option) => GIT_CHECK_OPTIONS.has(option))
  );
}

const DEFAULT_RUNNER_PROFILE = Object.freeze({
  title: 'AGENT WORKFLOW',
  tempPrefix: 'agent-review-',
  checks: Object.freeze({
    'pnpm check': Object.freeze({
      program: 'pnpm',
      args: Object.freeze(['check']),
      timeoutMs: 20 * 60_000,
    }),
    'pnpm test': Object.freeze({
      program: 'pnpm',
      args: Object.freeze(['test']),
      timeoutMs: 15 * 60_000,
    }),
    'git diff --check': Object.freeze({
      program: 'git',
      args: Object.freeze(['diff', '--check']),
      timeoutMs: 2 * 60_000,
    }),
  }),
  checkSets: Object.freeze({
    base: Object.freeze(['pnpm check', 'git diff --check']),
    docs: Object.freeze(['git diff --check']),
  }),
  requiredGateRules: Object.freeze([]),
  taskSchema: DEFAULT_TASK_SCHEMAS[DEFAULT_LOCALE],
  taskClasses: DEFAULT_TASK_CLASSES,
  docsCandidatePolicy: DEFAULT_DOCS_CANDIDATE_POLICY,
  implementer: DEFAULT_IMPLEMENTER,
  reviewer: DEFAULT_REVIEWER,
  locale: DEFAULT_LOCALE,
});
const RUNNER_PROFILE_KEYS = new Set([
  ...Object.keys(DEFAULT_RUNNER_PROFILE),
  'ci',
  'createPresenters',
  'hosts',
  'prompts',
  'providerModules',
  'regressionProof',
  'reviewLanes',
  'routing',
]);

// The locale of a profile for its messages, read before the profile is
// validated: the locale field when it is a valid own data property, 'en'
// otherwise (resolveRunnerProfile refuses an invalid value). Without a
// profile, the locale of the calling code.
function profileLocale(profile) {
  if (profile === undefined) return currentLocale();
  try {
    const descriptor =
      profile && typeof profile === 'object'
        ? Object.getOwnPropertyDescriptor(profile, 'locale')
        : undefined;
    return descriptor &&
      Object.hasOwn(descriptor, 'value') &&
      isLocale(descriptor.value)
      ? descriptor.value
      : DEFAULT_LOCALE;
  } catch {
    return DEFAULT_LOCALE;
  }
}

// Profiles are static data: every level is read through data descriptors only,
// so getters never run and functions are rejected (except createPresenters
// and the functions of provider modules, which the provider contract checks).
// The result keeps the input shape, therefore resolving it again is a no-op.
// Its messages are in the locale of the profile, also outside of a run.
function resolveRunnerProfile(profile) {
  return withLocale(profileLocale(profile), () =>
    resolveRunnerProfileFields(profile),
  );
}

function resolveRunnerProfileFields(profile = DEFAULT_RUNNER_PROFILE) {
  const invalid = () => {
    throw new AgentWorkflowError(t(profileLocale(profile), 'profile.invalid'), {
      code: 'INVALID_CONFIGURATION',
      stage: 'preflight',
    });
  };
  const record = (value, allowedKeys) => {
    if (
      !value ||
      typeof value !== 'object' ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(value))
    )
      invalid();
    const fields = {};
    for (const key of Reflect.ownKeys(value)) {
      if (typeof key !== 'string' || (allowedKeys && !allowedKeys.has(key)))
        invalid();
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!Object.hasOwn(descriptor, 'value')) invalid();
      Object.defineProperty(fields, key, {
        value: descriptor.value,
        enumerable: true,
        writable: true,
      });
    }
    return fields;
  };
  const list = (value) => {
    if (
      !Array.isArray(value) ||
      Object.getPrototypeOf(value) !== Array.prototype ||
      value.length > MAX_PROFILE_LIST_ITEMS
    )
      invalid();
    return Array.from({ length: value.length }, (_, index) => {
      const descriptor = Object.getOwnPropertyDescriptor(value, index);
      if (!descriptor || !Object.hasOwn(descriptor, 'value')) invalid();
      return descriptor.value;
    });
  };
  const text = (value, maxLength) =>
    typeof value === 'string' &&
    value.trim().length > 0 &&
    value.length <= maxLength &&
    !/[\x00-\x1f\x7f-\x9f]/.test(value);
  const argv = (value) => {
    const args = list(value);
    if (
      args.length === 0 ||
      !args.every((arg) => text(arg, 200) && !/[\s`]/.test(arg))
    )
      invalid();
    return Object.freeze(args);
  };
  const repositoryPath = (value, prefix) => {
    if (!text(value, 500) || value.includes('\\')) return false;
    const body = prefix && value.endsWith('/') ? value.slice(0, -1) : value;
    return body
      .split('/')
      .every((segment) => segment && segment !== '.' && segment !== '..');
  };

  const resolved = { ...DEFAULT_RUNNER_PROFILE };
  const fields = record(profile, RUNNER_PROFILE_KEYS);
  Object.assign(resolved, fields);
  // locale: the language of the runner's messages and of the agent prompts,
  // 'en' without the field. The built-in task classes and task schema follow
  // it; a profile's own classes keep their texts, its own schema its names.
  if (!isLocale(resolved.locale)) invalid();
  if (!Object.hasOwn(fields, 'taskClasses'))
    resolved.taskClasses = defaultTaskClasses(resolved.locale);
  if (!Object.hasOwn(fields, 'taskSchema'))
    resolved.taskSchema = DEFAULT_TASK_SCHEMAS[resolved.locale];
  if (
    Object.hasOwn(resolved, 'createPresenters') &&
    typeof resolved.createPresenters !== 'function'
  )
    invalid();
  for (const key of ['title', 'tempPrefix']) {
    if (
      typeof resolved[key] !== 'string' ||
      !resolved[key].trim() ||
      /[\x00-\x1f\x7f]/.test(resolved[key])
    )
      invalid();
  }
  if (/[\\/]/.test(resolved.tempPrefix)) invalid();

  const checks = {};
  const checkEntries = Object.entries(record(resolved.checks));
  if (checkEntries.length === 0 || checkEntries.length > MAX_PROFILE_CHECKS)
    invalid();
  for (const [name, value] of checkEntries) {
    const fields = record(value, CHECK_DEFINITION_KEYS);
    if (!CHECK_PROGRAMS.has(fields.program)) invalid();
    const args = argv(fields.args);
    // The task names a check by its exact argv, so the name cannot mislead.
    if (name !== [fields.program, ...args].join(' ')) invalid();
    if (
      fields.program === 'git'
        ? !isAllowedGitCheckArgv(args)
        : !SCRIPT_PROGRAMS[fields.program].parse(args)
    )
      invalid();
    if (
      !Number.isSafeInteger(fields.timeoutMs) ||
      fields.timeoutMs < MIN_CHECK_TIMEOUT_MS ||
      fields.timeoutMs > MAX_CHECK_TIMEOUT_MS
    )
      invalid();
    const definition = {
      program: fields.program,
      args,
      timeoutMs: fields.timeoutMs,
    };
    for (const flag of ['passDockerHost', 'unsetCiOnDarwin']) {
      if (!Object.hasOwn(fields, flag)) continue;
      if (typeof fields[flag] !== 'boolean') invalid();
      definition[flag] = fields[flag];
    }
    if (Object.hasOwn(fields, 'nestedInvocations')) {
      if (!Object.hasOwn(SCRIPT_PROGRAMS, fields.program)) invalid();
      definition.nestedInvocations = Object.freeze(
        list(fields.nestedInvocations).map((value) => {
          const args = argv(value);
          if (!SCRIPT_PROGRAMS[fields.program].parse(args)) invalid();
          return args;
        }),
      );
    }
    checks[name] = Object.freeze(definition);
  }
  resolved.checks = Object.freeze(checks);

  const sets = record(resolved.checkSets, new Set(['base', 'docs']));
  for (const key of ['base', 'docs']) {
    const names = list(sets[key]);
    if (
      names.length === 0 ||
      new Set(names).size !== names.length ||
      !names.every(
        (name) => typeof name === 'string' && Object.hasOwn(checks, name),
      )
    )
      invalid();
    sets[key] = Object.freeze(names);
  }
  resolved.checkSets = Object.freeze(sets);

  resolved.requiredGateRules = Object.freeze(
    list(resolved.requiredGateRules).map((value) => {
      const fields = record(value, REQUIRED_GATE_RULE_KEYS);
      const prefixes = Object.hasOwn(fields, 'prefixes')
        ? list(fields.prefixes)
        : [];
      const paths = Object.hasOwn(fields, 'paths') ? list(fields.paths) : [];
      if (
        typeof fields.check !== 'string' ||
        !Object.hasOwn(checks, fields.check) ||
        typeof fields.code !== 'string' ||
        fields.code.length > 64 ||
        !REQUIRED_GATE_RULE_CODE.test(fields.code) ||
        prefixes.length + paths.length === 0 ||
        !prefixes.every((prefix) => repositoryPath(prefix, true)) ||
        !paths.every((path) => repositoryPath(path, false)) ||
        (Object.hasOwn(fields, 'message') && !text(fields.message, 500))
      )
        invalid();
      const rule = {
        check: fields.check,
        prefixes: Object.freeze(prefixes),
        paths: Object.freeze(paths),
        code: fields.code,
      };
      if (Object.hasOwn(fields, 'message')) rule.message = fields.message;
      return Object.freeze(rule);
    }),
  );

  // Section names and aliases are stored in normalized heading form, so two
  // spellings that differ only in case or spacing are the same name.
  const schema = record(resolved.taskSchema, TASK_SCHEMA_KEYS);
  if (
    Object.keys(schema).length !== TASK_SCHEMA_KEYS.size ||
    !Number.isSafeInteger(schema.version) ||
    schema.version < 1 ||
    schema.version > MAX_TASK_SCHEMA_VERSION
  )
    invalid();
  const sectionName = (value) => {
    if (!text(value, MAX_TASK_SECTION_NAME_LENGTH)) invalid();
    return normalizeHeading(value);
  };
  const requiredSections = list(schema.requiredSections).map(sectionName);
  const optionalSections = list(schema.optionalSections).map(sectionName);
  const sectionNames = new Set([...requiredSections, ...optionalSections]);
  const roles = taskSchemaRoles({ requiredSections, optionalSections });
  if (
    requiredSections.length === 0 ||
    sectionNames.size !== requiredSections.length + optionalSections.length ||
    !requiredSections.includes(roles.requiredChecks) ||
    !roles.taskClass ||
    !roles.reviewFiles
  )
    invalid();
  const aliasEntries = Object.entries(record(schema.aliases));
  if (aliasEntries.length > MAX_TASK_SCHEMA_ALIASES) invalid();
  const aliases = new Map();
  for (const [alias, target] of aliasEntries) {
    const name = sectionName(alias);
    const canonical = sectionName(target);
    // An alias may not shadow a section name or repeat another alias, and
    // must point to a declared section.
    if (
      sectionNames.has(name) ||
      aliases.has(name) ||
      !sectionNames.has(canonical)
    )
      invalid();
    aliases.set(name, canonical);
  }
  const strictDuplicates =
    resolved.taskSchema === DEFAULT_TASK_SCHEMAS.en ||
    STRICT_DUPLICATE_TASK_SCHEMAS.has(resolved.taskSchema);
  resolved.taskSchema = Object.freeze({
    version: schema.version,
    requiredSections: Object.freeze(requiredSections),
    optionalSections: Object.freeze(optionalSections),
    aliases: Object.freeze(Object.fromEntries(aliases)),
  });
  if (strictDuplicates) STRICT_DUPLICATE_TASK_SCHEMAS.add(resolved.taskSchema);

  // Task classes. The invariants hold whatever the profile declares: no
  // review or the docs check set only with docsOnly, and the default class
  // is the full track.
  const classEntries = Object.entries(record(resolved.taskClasses));
  if (classEntries.length === 0 || classEntries.length > MAX_PROFILE_LIST_ITEMS)
    invalid();
  const taskClasses = {};
  for (const [name, value] of classEntries) {
    const fields = record(value, TASK_CLASS_KEYS);
    if (
      name.length > MAX_TASK_CLASS_NAME_LENGTH ||
      !TASK_CLASS_NAME.test(name) ||
      typeof fields.independentReviewRequired !== 'boolean' ||
      typeof fields.docsOnly !== 'boolean' ||
      typeof fields.checkSet !== 'string' ||
      !Object.hasOwn(sets, fields.checkSet) ||
      (!fields.independentReviewRequired && !fields.docsOnly) ||
      (fields.checkSet === 'docs' && !fields.docsOnly) ||
      !text(fields.reason, MAX_TASK_CLASS_TEXT_LENGTH) ||
      !text(fields.remainingAssurance, MAX_TASK_CLASS_TEXT_LENGTH) ||
      (Object.hasOwn(fields, 'policy') && !repositoryPath(fields.policy, false))
    )
      invalid();
    const definition = {
      independentReviewRequired: fields.independentReviewRequired,
      checkSet: fields.checkSet,
      docsOnly: fields.docsOnly,
      reason: fields.reason,
      remainingAssurance: fields.remainingAssurance,
    };
    if (Object.hasOwn(fields, 'policy')) definition.policy = fields.policy;
    taskClasses[name] = Object.freeze(definition);
  }
  const fullTrack = taskClasses[DEFAULT_TASK_CLASS];
  if (
    !fullTrack ||
    !fullTrack.independentReviewRequired ||
    fullTrack.docsOnly ||
    fullTrack.checkSet !== 'base'
  )
    invalid();
  resolved.taskClasses = Object.freeze(taskClasses);

  // Docs candidate rule: plain lists, no patterns. Every list is required
  // and the base exclusions cannot be dropped.
  const docsPolicy = record(
    resolved.docsCandidatePolicy,
    DOCS_CANDIDATE_POLICY_KEYS,
  );
  if (Object.keys(docsPolicy).length !== DOCS_CANDIDATE_POLICY_KEYS.size)
    invalid();
  const uniqueList = (value, valid) => {
    const items = list(value);
    if (new Set(items).size !== items.length || !items.every(valid)) invalid();
    return Object.freeze(items);
  };
  const segmentName = (value) =>
    text(value, 255) &&
    value.trim() === value &&
    !/[\\/]/.test(value) &&
    value !== '.' &&
    value !== '..';
  const allowedExtensions = uniqueList(docsPolicy.allowedExtensions, (value) =>
    DOCS_CANDIDATE_EXTENSIONS.has(value),
  );
  const allowedPaths = uniqueList(
    docsPolicy.allowedPaths,
    (value) =>
      repositoryPath(value, false) &&
      allowedExtensions.some((extension) => value.endsWith(extension)),
  );
  const allowedPrefixes = uniqueList(
    docsPolicy.allowedPrefixes,
    (value) => repositoryPath(value, true) && value.endsWith('/'),
  );
  const excludedNames = uniqueList(docsPolicy.excludedNames, segmentName);
  const excludedSegments = uniqueList(docsPolicy.excludedSegments, segmentName);
  const excludedPrefixes = uniqueList(docsPolicy.excludedPrefixes, (value) =>
    repositoryPath(value, true),
  );
  if (
    allowedExtensions.length === 0 ||
    !BASE_DOCS_EXCLUDED_NAMES.every((base) =>
      excludedNames.some(
        (name) => asciiLowerCase(name) === asciiLowerCase(base),
      ),
    ) ||
    !BASE_DOCS_EXCLUDED_SEGMENTS.every((base) =>
      excludedSegments.some((segment) => segment.toLowerCase() === base),
    ) ||
    (Object.values(taskClasses).some((definition) => definition.docsOnly) &&
      allowedPaths.length + allowedPrefixes.length === 0)
  )
    invalid();
  resolved.docsCandidatePolicy = Object.freeze({
    allowedPaths,
    allowedPrefixes,
    allowedExtensions,
    excludedNames,
    excludedSegments,
    excludedPrefixes,
  });

  // Roles and providers. A provider is a built-in module or a module the
  // profile passes in providerModules (module objects, never paths), checked
  // against the provider contract and the role rules; an id may not repeat
  // a built-in or another module. The provider must serve the role; models
  // follow the core rule and the provider's, efforts its allowlist.
  const registry = Object.assign(Object.create(null), BUILTIN_PROVIDERS);
  if (Object.hasOwn(resolved, 'providerModules')) {
    const modules = list(resolved.providerModules).map(loadProviderModule);
    for (const module of modules) {
      if (Object.hasOwn(registry, module.id)) invalid();
      registry[module.id] = module;
    }
    resolved.providerModules = Object.freeze(modules);
  }
  const provider = (value, role) => {
    if (
      typeof value !== 'string' ||
      !Object.hasOwn(registry, value) ||
      !registry[value].roles.includes(role)
    )
      invalid();
    return registry[value];
  };
  const implementer = record(resolved.implementer, IMPLEMENTER_KEYS);
  if (Object.keys(implementer).length !== IMPLEMENTER_KEYS.size) invalid();
  const writer = provider(implementer.provider, 'implementer');
  const allowedEfforts = uniqueList(implementer.allowedEfforts, (value) =>
    writer.efforts.includes(value),
  );
  if (
    allowedEfforts.length === 0 ||
    !isProviderModel(writer, implementer.model) ||
    !allowedEfforts.includes(implementer.effort)
  )
    invalid();
  resolved.implementer = Object.freeze({
    provider: implementer.provider,
    model: implementer.model,
    effort: implementer.effort,
    allowedEfforts,
  });
  ROLE_PROVIDERS.set(resolved.implementer, writer);

  const reviewer = record(resolved.reviewer, REVIEWER_KEYS);
  if (Object.keys(reviewer).length !== REVIEWER_KEYS.size) invalid();
  const reviewAdapter = provider(reviewer.provider, 'reviewer');
  const profileEntries = Object.entries(record(reviewer.profiles));
  if (
    profileEntries.length === 0 ||
    profileEntries.length > MAX_PROFILE_LIST_ITEMS
  )
    invalid();
  const profiles = {};
  for (const [name, value] of profileEntries) {
    if (
      name.length > MAX_REVIEW_PROFILE_NAME_LENGTH ||
      !REVIEW_PROFILE_NAME.test(name) ||
      name === INVALID_REVIEW_PROFILE_NAME
    )
      invalid();
    profiles[name] = Object.freeze(
      list(value).map((attempt) => {
        const fields = record(attempt, REVIEW_ATTEMPT_KEYS);
        if (
          !isProviderModel(reviewAdapter, fields.model) ||
          !reviewAdapter.efforts.includes(fields.effort)
        )
          invalid();
        return Object.freeze({ model: fields.model, effort: fields.effort });
      }),
    );
  }
  const { defaultProfile, fallbackProfile } = reviewer;
  if (
    typeof defaultProfile !== 'string' ||
    !Object.hasOwn(profiles, defaultProfile) ||
    (fallbackProfile !== null &&
      (typeof fallbackProfile !== 'string' ||
        !Object.hasOwn(profiles, fallbackProfile))) ||
    !Object.entries(profiles).every(
      ([name, attempts]) =>
        attempts.length ===
        (name === fallbackProfile ? FALLBACK_PROFILE_ATTEMPTS : 1),
    )
  )
    invalid();
  resolved.reviewer = Object.freeze({
    provider: reviewer.provider,
    profiles: Object.freeze(profiles),
    defaultProfile,
    fallbackProfile,
  });
  ROLE_PROVIDERS.set(resolved.reviewer, reviewAdapter);

  // Review lanes: optional, absent from the default profile. Every lane uses
  // the reviewer's provider; profile names one of its review profiles (the
  // run's profile without it).
  if (Object.hasOwn(fields, 'reviewLanes')) {
    const lanes = list(resolved.reviewLanes);
    if (lanes.length === 0 || lanes.length > MAX_REVIEW_LANES) invalid();
    const ids = new Set();
    resolved.reviewLanes = Object.freeze(
      lanes.map((value) => {
        const lane = record(value, REVIEW_LANE_KEYS);
        const paths = Object.hasOwn(lane, 'paths')
          ? normalizeReviewLanePaths(list(lane.paths))
          : undefined;
        if (
          typeof lane.id !== 'string' ||
          !REVIEW_LANE_ID.test(lane.id) ||
          ids.has(lane.id) ||
          !isReviewLaneFocus(lane.focus) ||
          (Object.hasOwn(lane, 'profile') &&
            (typeof lane.profile !== 'string' ||
              !Object.hasOwn(profiles, lane.profile))) ||
          (Object.hasOwn(lane, 'paths') && paths === undefined)
        )
          invalid();
        ids.add(lane.id);
        return Object.freeze({
          id: lane.id,
          focus: lane.focus,
          ...(Object.hasOwn(lane, 'profile') ? { profile: lane.profile } : {}),
          ...(paths === undefined ? {} : { paths }),
        });
      }),
    );
  }

  // Prompts: optional, absent from the default profile; at least one role,
  // each with exactly its guidance (isPromptGuidance). The roles are kept in
  // the order implementer, reviewer.
  if (Object.hasOwn(fields, 'prompts')) {
    const prompts = record(resolved.prompts, PROMPTS_KEYS);
    if (Object.keys(prompts).length === 0) invalid();
    const roles = {};
    for (const role of PROMPTS_KEYS) {
      if (!Object.hasOwn(prompts, role)) continue;
      const entry = record(prompts[role], PROMPT_ROLE_KEYS);
      if (!isPromptGuidance(entry.guidance)) invalid();
      roles[role] = Object.freeze({ guidance: entry.guidance });
    }
    resolved.prompts = Object.freeze(roles);
  }

  // Routing: optional, absent from the default profile; routing.rules is
  // its only key (others are reserved). A rule named after a task class is
  // that class's rule; any other name is an escalation rule, used only as
  // a target: it has no escalate of its own and no implementer effort (the
  // writer keeps the class's), and some rule must escalate to it. Every
  // value comes from the profile's own lists; a review setting needs a
  // class with review (or an escalation rule), a lane list review lanes.
  if (Object.hasOwn(fields, 'routing')) {
    const routing = record(resolved.routing, ROUTING_KEYS);
    const ruleEntries = Object.entries(record(routing.rules));
    if (ruleEntries.length === 0) invalid();
    const laneIds = resolved.reviewLanes?.map(({ id }) => id);
    const rules = {};
    for (const [name, value] of ruleEntries) {
      const classRule = Object.hasOwn(taskClasses, name);
      if (
        name.length > MAX_TASK_CLASS_NAME_LENGTH ||
        !TASK_CLASS_NAME.test(name)
      )
        invalid();
      const rule = record(value, ROUTING_RULE_KEYS);
      const reviewed =
        !classRule || taskClasses[name].independentReviewRequired;
      if (
        !text(rule.reason, MAX_ROUTING_REASON_LENGTH) ||
        (!classRule &&
          (Object.hasOwn(rule, 'escalate') ||
            Object.hasOwn(rule, 'implementerEffort'))) ||
        (Object.hasOwn(rule, 'implementerEffort') &&
          !allowedEfforts.includes(rule.implementerEffort)) ||
        (Object.hasOwn(rule, 'reviewProfile') &&
          (!reviewed ||
            typeof rule.reviewProfile !== 'string' ||
            !Object.hasOwn(profiles, rule.reviewProfile))) ||
        (Object.hasOwn(rule, 'reviewLanes') && (!reviewed || !laneIds))
      )
        invalid();
      const definition = {};
      if (Object.hasOwn(rule, 'implementerEffort'))
        definition.implementerEffort = rule.implementerEffort;
      if (Object.hasOwn(rule, 'reviewProfile'))
        definition.reviewProfile = rule.reviewProfile;
      if (Object.hasOwn(rule, 'reviewLanes')) {
        if (rule.reviewLanes === ROUTING_ALL_LANES) {
          definition.reviewLanes = ROUTING_ALL_LANES;
        } else {
          const ids = uniqueList(rule.reviewLanes, (id) => laneIds.includes(id));
          if (ids.length === 0) invalid();
          definition.reviewLanes = ids;
        }
      }
      if (Object.hasOwn(rule, 'addChecks')) {
        const names = uniqueList(
          rule.addChecks,
          (check) => typeof check === 'string' && Object.hasOwn(checks, check),
        );
        if (names.length === 0) invalid();
        definition.addChecks = names;
      }
      definition.reason = rule.reason;
      if (Object.hasOwn(rule, 'escalate')) {
        const entries = list(rule.escalate);
        if (entries.length === 0 || entries.length > MAX_ROUTING_ESCALATIONS)
          invalid();
        definition.escalate = Object.freeze(
          entries.map((entry) => {
            const escalation = record(entry, ROUTING_ESCALATION_KEYS);
            const paths = normalizeReviewLanePaths(list(escalation.paths));
            if (
              paths === undefined ||
              typeof escalation.to !== 'string' ||
              escalation.to === name
            )
              invalid();
            return Object.freeze({ paths, to: escalation.to });
          }),
        );
      }
      rules[name] = Object.freeze(definition);
    }
    // An escalation only tightens: every target is at least as strict as
    // the rule (routingNotLooser), and the targets of one rule are pairwise
    // comparable, so the strictest matching target is always defined.
    const scale = {
      profiles,
      defaultProfile,
      efforts: reviewAdapter.efforts,
      laneIds,
    };
    const escalationTargets = new Set(
      Object.values(rules).flatMap((rule) =>
        (rule.escalate ?? []).map(({ to }) => to),
      ),
    );
    if (
      Object.keys(rules).some(
        (name) =>
          !Object.hasOwn(taskClasses, name) && !escalationTargets.has(name),
      )
    )
      invalid();
    for (const rule of Object.values(rules)) {
      const targets = [...new Set((rule.escalate ?? []).map(({ to }) => to))];
      if (
        !targets.every(
          (to) =>
            Object.hasOwn(rules, to) &&
            routingNotLooser(scale, rule, rules[to]) &&
            targets.every(
              (other) =>
                !Object.hasOwn(rules, other) ||
                routingNotLooser(scale, rules[to], rules[other]) ||
                routingNotLooser(scale, rules[other], rules[to]),
            ),
        )
      )
        invalid();
    }
    resolved.routing = Object.freeze({ rules: Object.freeze(rules) });
  }

  // CI: optional, absent from the default profile; only ringi ci reads it.
  // docsPaths: the paths of plain documentation, in the dialect and with the
  // validator of review lane paths; an exact file path must end in .md,
  // since a file of the docs lane always does. lanes: the checks of the docs
  // and the full lane, names from checks, neither empty. The docs lane is a
  // subset of the full lane: a change routed to the full lane never drops a
  // check of the docs lane.
  // ci.review (ringi ci review): the review profile of each lane, names of
  // reviewer.profiles (the docs lane gets a cheaper review, never none);
  // the budget per workflow run: the attempts of the review job in one run
  // (run_attempt, re-runs included; every new run needs a new approval of
  // the environment) and the time limit of the review in minutes; the names
  // of the
  // environment variables handed to the reviewer as its credentials. The
  // review runs the full-track class with only the git checks of its check
  // set as gates, so that set needs at least one.
  const resolveCiReview = (value) => {
    const review = record(value, CI_REVIEW_KEYS);
    if (Object.keys(review).length !== CI_REVIEW_KEYS.size) invalid();
    const reviewProfiles = record(review.profiles, CI_LANE_KEYS);
    if (
      Object.keys(reviewProfiles).length !== CI_LANE_KEYS.size ||
      !Object.values(reviewProfiles).every(
        (name) => typeof name === 'string' && Object.hasOwn(profiles, name),
      )
    )
      invalid();
    const bounded = (number, max) =>
      Number.isSafeInteger(number) && number >= 1 && number <= max;
    if (
      !bounded(review.maxAttempts, MAX_CI_REVIEW_ATTEMPTS) ||
      !bounded(review.timeoutMinutes, MAX_CI_REVIEW_TIMEOUT_MINUTES)
    )
      invalid();
    const credentials = uniqueList(
      review.credentials,
      (name) =>
        typeof name === 'string' && CI_REVIEW_CREDENTIAL_NAME.test(name),
    );
    if (
      credentials.length === 0 ||
      credentials.length > MAX_CI_REVIEW_CREDENTIALS ||
      !resolved.checkSets[
        resolved.taskClasses[DEFAULT_TASK_CLASS].checkSet
      ].some((name) => resolved.checks[name].program === 'git')
    )
      invalid();
    return Object.freeze({
      profiles: Object.freeze({
        docs: reviewProfiles.docs,
        full: reviewProfiles.full,
      }),
      maxAttempts: review.maxAttempts,
      timeoutMinutes: review.timeoutMinutes,
      credentials,
    });
  };
  if (Object.hasOwn(fields, 'ci')) {
    const ci = record(resolved.ci, CI_KEYS);
    const lanes = record(ci.lanes, CI_LANE_KEYS);
    const docsPaths = normalizeReviewLanePaths(list(ci.docsPaths));
    if (
      docsPaths === undefined ||
      docsPaths.some((path) => !path.endsWith('/') && !path.endsWith('.md'))
    )
      invalid();
    const laneChecks = (value) => {
      const names = uniqueList(
        value,
        (check) => typeof check === 'string' && Object.hasOwn(checks, check),
      );
      if (names.length === 0) invalid();
      return names;
    };
    const docs = laneChecks(lanes.docs);
    const full = laneChecks(lanes.full);
    if (!docs.every((check) => full.includes(check))) invalid();
    resolved.ci = Object.freeze({
      docsPaths,
      lanes: Object.freeze({ docs, full }),
      ...(Object.hasOwn(ci, 'review')
        ? { review: resolveCiReview(ci.review) }
        : {}),
    });
  }
  // Agent hosts: optional, absent from the default profile; only ringi hook
  // reads it. checks: names from checks, not empty. The review of a
  // subagent's change runs the full-track class, so its check set always
  // runs too: hosts adds gates and never removes one.
  if (Object.hasOwn(fields, 'hosts')) {
    const hosts = record(resolved.hosts, HOSTS_KEYS);
    const names = uniqueList(
      hosts.checks,
      (check) => typeof check === 'string' && Object.hasOwn(checks, check),
    );
    if (names.length === 0) invalid();
    resolved.hosts = Object.freeze({ checks: names });
  }
  // Regression proof: optional, absent from the default profile; without it
  // a correction needs no test.
  if (Object.hasOwn(fields, 'regressionProof')) {
    const proof = record(resolved.regressionProof, new Set(['severities']));
    const severities = uniqueList(proof.severities, (severity) =>
      FINDING_SEVERITIES.includes(severity),
    );
    if (severities.length === 0) invalid();
    resolved.regressionProof = Object.freeze({ severities });
  }
  return Object.freeze(resolved);
}

function checkDefinition(profile, name) {
  return Object.hasOwn(profile.checks, name) ? profile.checks[name] : undefined;
}

function allowedPnpmInvocations(checks, profile, program = 'pnpm') {
  const selectedProfile = resolveRunnerProfile(profile);
  const { runArgv } = SCRIPT_PROGRAMS[program];
  const invocations = new Map();
  const add = (args) => invocations.set(JSON.stringify(args), [...args]);
  for (const option of PNPM_VERSION_ARGV) add([option]);
  for (const name of checks) {
    const definition = checkDefinition(selectedProfile, name);
    if (definition?.program !== program) continue;
    // The check argv and its explicit 'run' form (never 'run run …').
    add(definition.args);
    add(runArgv(definition.args));
  }
  // Nested invocations are exact argv lists, added in registry order.
  for (const [name, definition] of Object.entries(selectedProfile.checks)) {
    if (!checks.includes(name) || definition.program !== program) continue;
    for (const args of definition.nestedInvocations ?? []) add(args);
  }
  return [...invocations.values()];
}

async function createPackageManagerGuards({
  directory,
  pnpmPath,
  corepackPath,
  // Set for an npm project, instead of pnpmPath and corepackPath.
  npmPath,
  checks,
  profile,
  otherPackageManagerPaths = {},
}) {
  const binDirectory = join(directory, 'guard-bin');
  await mkdir(binDirectory, { recursive: true, mode: 0o700 });
  // Each allowed argv maps to the argv actually executed: the version queries
  // as they are, script invocations in their explicit 'run' form.
  const program = npmPath === undefined ? 'pnpm' : 'npm';
  const { runArgv, settings } = SCRIPT_PROGRAMS[program];
  const allowed = allowedPnpmInvocations(checks, profile, program).map(
    (args) => [
      JSON.stringify(args),
      PNPM_VERSION_ARGV.has(args.join(' ')) ? args : runArgv(args),
    ],
  );
  // It runs with Ringi's settings, whatever the shell of the writer or the
  // calling script has set, in any spelling. Other settings pass, so
  // ignore-scripts of the project also holds in nested calls.
  const managerSource = `#!/usr/bin/env node
const { spawnSync } = require('node:child_process');
const allowed = new Map(${JSON.stringify(allowed)});
const args = allowed.get(JSON.stringify(process.argv.slice(2)));
if (!args) {
  process.stderr.write(${JSON.stringify(`${msg(npmPath === undefined ? 'guard.pnpmBlocked' : 'guard.npmBlocked')}\n`)});
  process.exit(126);
}
const settings = ${JSON.stringify(settings)};
const names = new Set(Object.keys(settings).map((name) => name.toLowerCase()));
const env = {};
for (const [name, value] of Object.entries(process.env))
  if (!names.has(name.toLowerCase().replaceAll('-', '_'))) env[name] = value;
Object.assign(env, settings);
const result = spawnSync(${JSON.stringify(npmPath ?? pnpmPath)}, args, { stdio: 'inherit', shell: false, env });
process.exit(result.status ?? 1);
`;
  const corepackSource = `#!/usr/bin/env node
const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
if (args.length !== 1 || args[0] !== '--version') {
  process.stderr.write(${JSON.stringify(`${msg('guard.corepackBlocked')}\n`)});
  process.exit(126);
}
const result = spawnSync(${JSON.stringify(corepackPath)}, args, { stdio: 'inherit', shell: false });
process.exit(result.status ?? 1);
`;
  const blockedManagerSources = (
    npmPath === undefined ? BLOCKED_PACKAGE_MANAGERS : NPM_BLOCKED_PACKAGE_MANAGERS
  ).map((name) => {
    const executable = otherPackageManagerPaths[name] ?? null;
    return [
      name,
      `#!/usr/bin/env node
const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
if (!(args.length === 1 && (args[0] === '--version' || args[0] === '-v'))) {
  process.stderr.write(${JSON.stringify(`${msg('guard.callBlocked', { name })}\n`)});
  process.exit(126);
}
const executable = ${JSON.stringify(executable)};
if (!executable) {
  process.stderr.write(${JSON.stringify(`${msg('guard.notInstalled', { name })}\n`)});
  process.exit(127);
}
const result = spawnSync(executable, args, { stdio: 'inherit', shell: false });
process.exit(result.status ?? 1);
`,
    ];
  });
  await Promise.all([
    writeFile(join(binDirectory, program), managerSource, { mode: 0o500 }),
    ...(npmPath === undefined
      ? [writeFile(join(binDirectory, 'corepack'), corepackSource, { mode: 0o500 })]
      : []),
    ...blockedManagerSources.map(([name, source]) =>
      writeFile(join(binDirectory, name), source, { mode: 0o500 }),
    ),
  ]);
  await chmod(binDirectory, 0o500);
  return binDirectory;
}

async function createAgentCommandGuards({
  directory,
  gitPath,
  pnpmPath,
  corepackPath,
  npmPath,
  checks,
  profile,
  otherPackageManagerPaths,
}) {
  const binDirectory = join(directory, 'guard-bin');
  const blocked =
    npmPath === undefined ? BLOCKED_PACKAGE_MANAGERS : NPM_BLOCKED_PACKAGE_MANAGERS;
  const guarded = npmPath === undefined ? ['pnpm', 'corepack'] : ['npm'];
  const existing = await Promise.all(
    ['git', ...guarded, ...blocked].map((name) =>
      lstat(join(binDirectory, name)).catch(() => undefined),
    ),
  );
  if (existing.every((metadata) => metadata?.isFile())) return binDirectory;
  await mkdir(binDirectory, { recursive: true, mode: 0o700 });
  await chmod(binDirectory, 0o700);
  await createGitGuard({ directory, gitPath, seal: false });
  const resolvedOtherPackageManagerPaths =
    otherPackageManagerPaths ??
    Object.fromEntries(
      await Promise.all(
        blocked.map(async (name) => [
          name,
          await findOptionalExecutable(name),
        ]),
      ),
    );
  return createPackageManagerGuards({
    directory,
    pnpmPath,
    corepackPath,
    npmPath,
    checks,
    profile,
    otherPackageManagerPaths: resolvedOtherPackageManagerPaths,
  });
}

async function findExecutable(name, environment = process.env) {
  for (const directory of (environment.PATH ?? '').split(delimiter)) {
    if (!directory) continue;
    const candidate = resolve(directory, name);
    const metadata = await lstat(candidate).catch(() => undefined);
    if (!metadata) continue;
    const actual = metadata.isSymbolicLink()
      ? await realpath(candidate)
      : candidate;
    const actualMetadata = await lstat(actual).catch(() => undefined);
    if (actualMetadata?.isFile() && (actualMetadata.mode & 0o111) !== 0) {
      return actual;
    }
  }
  throw new AgentWorkflowError(msg('program.notFound', { name }), {
    code: 'MISSING_EXECUTABLE',
    stage: 'preflight',
  });
}

async function findOptionalExecutable(name, environment = process.env) {
  try {
    return await findExecutable(name, environment);
  } catch (error) {
    if (
      error instanceof AgentWorkflowError &&
      error.code === 'MISSING_EXECUTABLE'
    ) {
      return undefined;
    }
    throw error;
  }
}

function isSnapshotExcludedPath(path) {
  return path
    .split('/')
    .some((segment) => SNAPSHOT_EXCLUDED_SEGMENTS.has(segment));
}

async function listRepositoryPaths(runner, cwd, stage) {
  const result = await requiredGitRun(
    runner,
    ['ls-files', '-z', '--cached', '--others', '--exclude-standard'],
    { cwd, stage, exactStdoutLimitBytes: MAX_GIT_PATH_LIST_BYTES },
    msg('repo.filesUnreadable'),
  );
  const paths = parseNullSeparated(result.stdout)
    .filter((path) => !isSnapshotExcludedPath(path))
    .sort();
  // Compared without case: on a case-insensitive file system another case
  // would land in the same snapshot directory.
  const reserved = paths.find((path) =>
    path
      .split('/')
      .some((segment) => asciiLowerCase(segment) === REVIEW_CONTEXT_DIRECTORY),
  );
  if (reserved !== undefined) {
    throw new AgentWorkflowError(
      msg('repo.reviewContextReserved', { path: JSON.stringify(reserved) }),
      { code: 'PATH_ESCAPE', stage },
    );
  }
  return paths;
}

// Resolves a link target segment by segment from the link's real directory,
// following each existing link with realpath and the missing rest lexically.
// undefined when a link on the way cannot be resolved (a loop or a dangling
// link), so the caller refuses it.
async function resolveLinkTarget(directory, target) {
  let current = await realpath(directory);
  const segments = target.split('/');
  for (const [index, segment] of segments.entries()) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      current = dirname(current);
      continue;
    }
    const next = join(current, segment);
    const metadata = await lstat(next).catch((error) => {
      if (['ENOENT', 'ENOTDIR'].includes(error?.code)) return undefined;
      throw error;
    });
    if (!metadata) {
      // Nothing under a missing segment can be a link, but a '..' after it
      // would climb again; such a target is refused rather than guessed.
      const rest = segments.slice(index + 1);
      if (rest.includes('..')) return undefined;
      return resolve(next, ...rest);
    }
    if (metadata.isSymbolicLink()) {
      const linked = await realpath(next).catch((error) => {
        if (['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error?.code)) {
          return undefined;
        }
        throw error;
      });
      if (linked === undefined) return undefined;
      current = linked;
    } else {
      current = next;
    }
  }
  return current;
}

async function inspectRepositoryPath(root, path) {
  if (isAbsolute(path)) {
    throw new AgentWorkflowError(msg('repo.absolutePath'), {
      code: 'PATH_ESCAPE',
      stage: 'snapshot',
    });
  }
  const absolute = resolve(root, path);
  if (!pathIsInside(root, absolute)) {
    throw new AgentWorkflowError(msg('repo.pathEscape'), {
      code: 'PATH_ESCAPE',
      stage: 'snapshot',
    });
  }
  // lstat and readFile follow symbolic links in the parent directories, so
  // no parent of the path may be one.
  const segments = path.split('/');
  let parent = root;
  for (const segment of segments.slice(0, -1)) {
    parent = join(parent, segment);
    const parentMetadata = await lstat(parent).catch((error) => {
      if (error?.code === 'ENOENT') return undefined;
      throw error;
    });
    if (!parentMetadata) return { path, type: 'missing', size: 0, hash: null };
    if (parentMetadata.isSymbolicLink()) {
      throw new AgentWorkflowError(
        msg('repo.linkParent', {
          path: JSON.stringify(path),
          link: JSON.stringify(relative(root, parent).split(sep).join('/')),
        }),
        { code: 'SYMLINK_ESCAPE', stage: 'snapshot' },
      );
    }
  }
  const metadata = await lstat(absolute).catch((error) => {
    if (error?.code === 'ENOENT') return undefined;
    throw error;
  });
  if (!metadata) return { path, type: 'missing', size: 0, hash: null };
  if (metadata.isSymbolicLink()) {
    const target = await readlink(absolute);
    if (isAbsolute(target)) {
      throw new AgentWorkflowError(
        msg('repo.linkAbsolute', { path: JSON.stringify(path) }),
        {
          code: 'SYMLINK_ESCAPE',
          stage: 'snapshot',
        },
      );
    }
    const targetAbsolute = resolve(dirname(absolute), target);
    // The lexical check misses chains such as q/r/p -> .. and
    // a -> q/r/p/../../x; the target resolved through the links on its way
    // must also stay inside the root, whether it exists or not.
    const targetReal = await resolveLinkTarget(dirname(absolute), target);
    if (
      !pathIsInside(root, targetAbsolute) ||
      targetReal === undefined ||
      !pathIsInside(await realpath(root), targetReal)
    ) {
      throw new AgentWorkflowError(
        msg('repo.linkEscape', { path: JSON.stringify(path) }),
        { code: 'SYMLINK_ESCAPE', stage: 'snapshot' },
      );
    }
    return {
      path,
      type: 'symlink',
      size: Buffer.byteLength(target),
      hash: createHash('sha256').update(target).digest('hex'),
      target,
      executable: false,
    };
  }
  if (!metadata.isFile()) {
    throw new AgentWorkflowError(
      msg('repo.unsupportedEntry', { path: JSON.stringify(path) }),
      { code: 'UNSUPPORTED_FILE_TYPE', stage: 'snapshot' },
    );
  }
  if (metadata.size > MAX_FILE_BYTES) {
    throw new AgentWorkflowError(
      msg('repo.fileTooLarge', { path: JSON.stringify(path) }),
      { code: 'SNAPSHOT_TOO_LARGE', stage: 'snapshot' },
    );
  }
  const content = await readFile(absolute);
  return {
    path,
    type: 'file',
    size: content.length,
    hash: createHash('sha256').update(content).digest('hex'),
    executable: (metadata.mode & 0o111) !== 0,
    content,
  };
}

// One of the instruction files as it is in the commit, or undefined when it
// is not there. Git follows a link (CLAUDE.md -> AGENTS.md) inside the tree
// of the commit, never through the working tree. A link to a file that the
// commit does not have counts as missing, one that leaves the repository is
// refused.
async function readCommittedInstructions({ runner, cwd, head, name }) {
  const git = (args, options) =>
    requiredGitRun(
      runner,
      args,
      {
        cwd,
        env: {
          ...process.env,
          GIT_NO_REPLACE_OBJECTS: '1',
          GIT_NO_LAZY_FETCH: '1',
        },
        stage: 'preflight',
        ...options,
      },
      msg('instructions.unreadable', { name }),
    );
  const { stdout } = await git(
    ['cat-file', '--batch-check', '--follow-symlinks'],
    { input: `${head}:${name}\n` },
  );
  const [first, type] = stdout.split(/\s/);
  if (first === 'dangling') return undefined;
  if (type === 'missing') {
    // Git says the same when the object of a file that HEAD has is gone.
    const { stdout: entry } = await git(['ls-tree', '-z', '--name-only', head, '--', name]);
    if (entry === '') return undefined;
    throw new AgentWorkflowError(msg('instructions.unreadable', { name }), {
      code: 'PROCESS_FAILED',
      stage: 'preflight',
    });
  }
  if (['symlink', 'loop', 'notdir'].includes(first))
    throw new AgentWorkflowError(
      msg('repo.linkEscape', { path: JSON.stringify(name) }),
      { code: 'SYMLINK_ESCAPE', stage: 'preflight' },
    );
  if (type !== 'blob')
    throw new AgentWorkflowError(
      msg('repo.unsupportedEntry', { path: JSON.stringify(name) }),
      { code: 'UNSUPPORTED_FILE_TYPE', stage: 'preflight' },
    );
  return (
    await git(['cat-file', 'blob', first], {
      exactStdoutLimitBytes: MAX_FILE_BYTES,
    })
  ).stdout;
}

function manifestHash(entries) {
  return createHash('sha256')
    .update(
      JSON.stringify(
        entries.map(({ path, type, size, hash, executable, target }) => ({
          path,
          type,
          size,
          hash,
          executable: Boolean(executable),
          target,
        })),
      ),
    )
    .digest('hex');
}

async function readRepositoryManifest({ runner, cwd, stage }) {
  const paths = await listRepositoryPaths(runner, cwd, stage);
  const entries = [];
  let totalBytes = 0;
  for (const path of paths) {
    assertNotCancelled(runner, stage);
    const entry = await inspectRepositoryPath(cwd, path);
    totalBytes += entry.size;
    if (totalBytes > MAX_SNAPSHOT_BYTES) {
      throw new AgentWorkflowError(
        msg('repo.stateTooLarge'),
        { code: 'SNAPSHOT_TOO_LARGE', stage },
      );
    }
    entries.push(entry);
  }
  return { paths, entries, totalBytes, hash: manifestHash(entries) };
}

// Inspect the entire candidate against HEAD, not only changes made this round.
// --no-renames deliberately exposes both endpoints; NUL preserves exact paths.
async function readCandidatePaths({ runner, cwd, stage }) {
  const changed = await requiredGitRun(
    runner,
    ['diff', '--no-renames', '--name-only', '-z', 'HEAD', '--'],
    { cwd, stage, exactStdoutLimitBytes: MAX_GIT_PATH_LIST_BYTES },
    msg('repo.candidateUnreadable'),
  );
  const untracked = await requiredGitRun(
    runner,
    ['ls-files', '--others', '--exclude-standard', '-z'],
    { cwd, stage, exactStdoutLimitBytes: MAX_GIT_PATH_LIST_BYTES },
    msg('repo.newFilesUnreadable'),
  );
  const paths = [
    ...new Set([
      ...parseNullSeparated(changed.stdout),
      ...parseNullSeparated(untracked.stdout),
    ]),
  ].sort();
  return paths;
}

// Profile rules: a candidate touching configured paths must request the
// rule's check explicitly; otherwise the run stops with the rule's code.
async function assertRequiredGates({ runner, cwd, stage, task, profile }) {
  if (task.mode !== 'implementation') return;
  const rules = resolveRunnerProfile(profile).requiredGateRules.filter(
    (rule) => !task.checks.includes(rule.check),
  );
  if (rules.length === 0) return;
  const paths = await readCandidatePaths({ runner, cwd, stage });
  for (const rule of rules) {
    if (
      paths.some(
        (path) =>
          rule.paths.includes(path) ||
          rule.prefixes.some((prefix) => path.startsWith(prefix)),
      )
    ) {
      throw new AgentWorkflowError(
        rule.message ??
          msg('gates.ruleRequired', { check: rule.check }),
        { code: rule.code, stage },
      );
    }
  }
}

// The exclusions of a resolved docs candidate policy, with the base
// exclusions: true when a segment of the path is an excluded name (ASCII
// letters case-insensitively) or an excluded segment (lower case), or the
// path starts with an excluded prefix (ASCII letters case-insensitively).
// Shared by the docs candidate rule and the classifier of ringi ci.
function docsPolicyExcludes(policy) {
  const excludedNames = new Set(
    [...BASE_DOCS_EXCLUDED_NAMES, ...policy.excludedNames].map(asciiLowerCase),
  );
  const excludedSegments = new Set(
    [...BASE_DOCS_EXCLUDED_SEGMENTS, ...policy.excludedSegments].map((part) =>
      part.toLowerCase(),
    ),
  );
  const excludedPrefixes = policy.excludedPrefixes.map(asciiLowerCase);
  return (path) => {
    const segments = path.split('/');
    return (
      segments.some((part) => excludedNames.has(asciiLowerCase(part))) ||
      excludedPrefixes.some((prefix) => asciiLowerCase(path).startsWith(prefix)) ||
      segments.some((part) => excludedSegments.has(part.toLowerCase()))
    );
  };
}

// protectedPaths: the files of a project profile loaded from
// ringi.config.mjs (loadProjectProfile); never part of a docs candidate.
async function assertDocsCandidate({
  runner,
  cwd,
  stage,
  profile,
  protectedPaths = [],
}) {
  const policy = resolveRunnerProfile(profile).docsCandidatePolicy;
  const protectedNames = new Set(protectedPaths.map(asciiLowerCase));
  const excluded = docsPolicyExcludes(policy);
  const paths = await readCandidatePaths({ runner, cwd, stage });
  const reject = (path) => {
    throw new AgentWorkflowError(
      msg('docs.candidateForbidden', { path: JSON.stringify(path) }),
      { code: 'DOCS_CANDIDATE_REJECTED', stage },
    );
  };
  for (const path of paths) {
    // Known instruction/procedure namespaces are excluded by path, never by
    // keywords offered as a supposed proof of safe document semantics.
    const segments = path.split('/');
    if (
      !(
        (policy.allowedPaths.includes(path) ||
          policy.allowedPrefixes.some((prefix) => path.startsWith(prefix))) &&
        policy.allowedExtensions.some((extension) => path.endsWith(extension))
      ) ||
      segments.some((part) => !part || part === '.' || part === '..') ||
      protectedNames.has(asciiLowerCase(path)) ||
      /[\\\x00-\x1f\x7f]/.test(path) ||
      hasAsciiFoldingCharacter(path) ||
      excluded(path)
    )
      reject(path);
    // HEAD types protect deletions and symlink-to-file replacements as well.
    const original = await requiredGitRun(
      runner,
      ['ls-tree', '-z', 'HEAD', '--', path],
      { cwd, stage, exactStdoutLimitBytes: MAX_GIT_PATH_LIST_BYTES },
      msg('repo.headTypeUnreadable'),
    );
    for (const entry of parseNullSeparated(original.stdout)) {
      if (!/^100644 blob [a-f0-9]+\t/.test(entry)) reject(path);
    }
    let absolute = cwd;
    for (let index = 0; index < segments.length; index++) {
      absolute = join(absolute, segments[index]);
      const metadata = await lstat(absolute).catch((error) => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
      if (!metadata) break; // deleted regular document
      if (
        metadata.isSymbolicLink() ||
        (index < segments.length - 1
          ? !metadata.isDirectory()
          : !metadata.isFile() || (metadata.mode & 0o111) !== 0)
      )
        reject(path);
    }
  }
}

async function readAnalysisMutationFingerprint({ runner, cwd, stage }) {
  const paths = await listRepositoryPaths(runner, cwd, stage);
  const entries = new Set(['.']);
  for (const path of paths) {
    entries.add(path);
    let parent = dirname(path);
    while (parent !== '.') {
      entries.add(parent);
      parent = dirname(parent);
    }
  }
  const hash = createHash('sha256');
  for (const path of [...entries].sort()) {
    const absolute = path === '.' ? cwd : resolve(cwd, path);
    const metadata = await lstat(absolute, { bigint: true }).catch((error) => {
      if (error?.code === 'ENOENT') return undefined;
      throw error;
    });
    if (!metadata) {
      hash.update(`missing\0${path}\0`);
      continue;
    }
    hash.update(
      [
        path,
        metadata.mode.toString(),
        metadata.dev.toString(),
        metadata.ino.toString(),
        metadata.size.toString(),
        metadata.mtimeNs?.toString() ?? metadata.mtimeMs.toString(),
        metadata.ctimeNs?.toString() ?? metadata.ctimeMs.toString(),
      ].join('\0'),
    );
    hash.update('\0');
  }
  return { hash: hash.digest('hex'), paths };
}

async function fullDiff({ runner, cwd, stage }) {
  const tracked = await requiredGitRun(
    runner,
    ['diff', '--binary', '--no-ext-diff', 'HEAD', '--'],
    { cwd, stage, exactStdoutLimitBytes: MAX_DIFF_BYTES },
    msg('diff.trackedFailed'),
  );
  let diff = tracked.stdout;
  const status = await requiredGitRun(
    runner,
    ['ls-files', '-z', '--others', '--exclude-standard'],
    { cwd, stage, exactStdoutLimitBytes: MAX_GIT_PATH_LIST_BYTES },
    msg('diff.untrackedUnreadable'),
  );
  for (const path of parseNullSeparated(status.stdout)
    .filter((path) => !isSnapshotExcludedPath(path))
    .sort()) {
    assertNotCancelled(runner, stage);
    const metadata = await lstat(resolve(cwd, path));
    if (!metadata.isFile() && !metadata.isSymbolicLink()) continue;
    const result = await safeRun(
      runner,
      'git',
      ['diff', '--no-index', '--binary', '--', '/dev/null', path],
      { cwd, stage, exactStdoutLimitBytes: MAX_DIFF_BYTES },
      msg('diff.pathFailed', { path }),
    );
    if (![0, 1].includes(result.code)) {
      throw new AgentWorkflowError(
        msg('diff.pathFailedDetail', {
          path: JSON.stringify(path),
          detail: conciseProcessFailure(result),
        }),
        { code: 'DIFF_FAILED', stage },
      );
    }
    diff += result.stdout;
    if (Buffer.byteLength(diff) > MAX_DIFF_BYTES) {
      throw new AgentWorkflowError(msg('diff.tooLarge'), {
        code: 'DIFF_TOO_LARGE',
        stage,
      });
    }
  }
  return diff;
}

async function copyManifestToSnapshot({
  manifest,
  sourceRoot,
  targetRoot,
  runner,
}) {
  const copiedEntries = [...manifest.entries];
  const links = [];
  // Symbolic links come last, so no file or directory is written through one.
  for (const [index, entry] of manifest.entries.entries()) {
    assertNotCancelled(runner, 'snapshot');
    if (entry.type === 'missing') continue;
    if (entry.type === 'symlink') {
      links.push(index);
      continue;
    }
    const source = resolve(sourceRoot, entry.path);
    const target = await snapshotEntryTarget(targetRoot, entry.path);
    await copyFile(source, target, fsConstants.COPYFILE_EXCL);
    await chmod(target, entry.executable ? 0o700 : 0o600);
    copiedEntries[index] = await inspectRepositoryPath(targetRoot, entry.path);
  }
  for (const index of links) {
    assertNotCancelled(runner, 'snapshot');
    const entry = manifest.entries[index];
    await symlink(
      entry.target,
      await snapshotEntryTarget(targetRoot, entry.path),
    );
  }
  for (const index of links) {
    copiedEntries[index] = await inspectRepositoryPath(
      targetRoot,
      manifest.entries[index].path,
    );
  }
  return manifestHash(copiedEntries);
}

// Creates the parent directories of a snapshot entry one at a time and
// stops if any of them is not a real directory.
async function snapshotEntryTarget(targetRoot, path) {
  const segments = path.split('/');
  let directory = targetRoot;
  for (const segment of segments.slice(0, -1)) {
    directory = join(directory, segment);
    await mkdir(directory, { mode: 0o700 }).catch((error) => {
      if (error?.code !== 'EEXIST') throw error;
    });
    if (!(await lstat(directory)).isDirectory()) {
      throw new AgentWorkflowError(
        msg('repo.linkParent', {
          path: JSON.stringify(path),
          link: JSON.stringify(relative(targetRoot, directory).split(sep).join('/')),
        }),
        { code: 'SYMLINK_ESCAPE', stage: 'snapshot' },
      );
    }
  }
  const target = join(directory, segments.at(-1));
  if (!pathIsInside(targetRoot, target)) {
    throw new AgentWorkflowError(msg('repo.pathEscape'), {
      code: 'PATH_ESCAPE',
      stage: 'snapshot',
    });
  }
  return target;
}

async function makeReadOnly(path) {
  const entries = await readdir(path, { withFileTypes: true });
  for (const entry of entries) {
    const child = join(path, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) await makeReadOnly(child);
    else await chmod(child, 0o400);
  }
  await chmod(path, 0o500);
}

async function snapshotContentHash(root) {
  const hash = createHash('sha256');
  const rootMetadata = await lstat(root);
  hash.update(`root\0${rootMetadata.mode & 0o777}\0`);
  async function visit(directory, prefix = '') {
    const entries = await readdir(directory, { withFileTypes: true });
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      const absolutePath = join(directory, entry.name);
      const metadata = await lstat(absolutePath);
      if (metadata.isSymbolicLink()) {
        hash.update(
          `symlink\0${path}\0${metadata.mode & 0o777}\0${await readlink(absolutePath)}\0`,
        );
      } else if (metadata.isDirectory()) {
        hash.update(`directory\0${path}\0${metadata.mode & 0o777}\0`);
        await visit(absolutePath, path);
      } else if (metadata.isFile()) {
        hash.update(
          `file\0${path}\0${metadata.mode & 0o777}\0${metadata.size}\0`,
        );
        hash.update(await readFile(absolutePath));
        hash.update('\0');
      } else {
        throw new AgentWorkflowError(
          msg('snapshot.unsupportedEntry', { path: JSON.stringify(path) }),
          { code: 'SNAPSHOT_CHANGED', stage: 'reviewer' },
        );
      }
    }
  }
  await visit(root);
  return hash.digest('hex');
}

async function assertReviewStateUnchanged({
  runner,
  repositoryRoot,
  branch,
  head,
  snapshot,
  analysisArtifact,
}) {
  await assertGitIdentityStable({
    runner,
    cwd: repositoryRoot,
    branch,
    head,
    stage: 'reviewer',
  });
  const workingTree = await readRepositoryManifest({
    runner,
    cwd: repositoryRoot,
    stage: 'reviewer',
  });
  if (workingTree.hash !== snapshot.sourceHash) {
    throw new AgentWorkflowError(
      msg('snapshot.treeChangedReview'),
      { code: 'WORKING_TREE_CHANGED', stage: 'reviewer' },
    );
  }
  if (
    snapshot.snapshotHash &&
    (await snapshotContentHash(snapshot.root)) !== snapshot.snapshotHash
  ) {
    throw new AgentWorkflowError(
      msg('snapshot.changedDuringReview'),
      {
        code: 'SNAPSHOT_CHANGED',
        stage: 'reviewer',
      },
    );
  }
  if (analysisArtifact) {
    await assertAnalysisArtifactIntegrity(analysisArtifact, 'reviewer');
  }
}

async function makeWritableForCleanup(path) {
  const metadata = await lstat(path).catch(() => undefined);
  if (!metadata || metadata.isSymbolicLink()) return;
  if (metadata.isDirectory()) {
    await chmod(path, 0o700).catch(() => {});
    const entries = await readdir(path, { withFileTypes: true }).catch(
      () => [],
    );
    for (const entry of entries) {
      await makeWritableForCleanup(join(path, entry.name));
    }
  } else {
    await chmod(path, 0o600).catch(() => {});
  }
}

// Not recursive: the copied tree never has .review-context
// (listRepositoryPaths), so an existing entry stops the run instead of
// being written through.
async function createReviewContextDirectory(snapshotRoot) {
  try {
    await mkdir(join(snapshotRoot, REVIEW_CONTEXT_DIRECTORY), { mode: 0o700 });
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error;
    throw new AgentWorkflowError(
      msg('repo.reviewContextReserved', {
        path: JSON.stringify(REVIEW_CONTEXT_DIRECTORY),
      }),
      { code: 'PATH_ESCAPE', stage: 'snapshot' },
    );
  }
}

// A context file is always new ('wx') and never written through a symlink.
async function writeReviewContextFile(snapshotRoot, path, content) {
  let handle;
  try {
    handle = await open(
      join(snapshotRoot, path),
      fsConstants.O_WRONLY |
        fsConstants.O_CREAT |
        fsConstants.O_EXCL |
        (fsConstants.O_NOFOLLOW ?? 0),
      0o600,
    );
  } catch (error) {
    if (!['EEXIST', 'ELOOP'].includes(error?.code)) throw error;
    throw new AgentWorkflowError(
      msg('repo.reviewContextReserved', { path: JSON.stringify(path) }),
      { code: 'PATH_ESCAPE', stage: 'snapshot' },
    );
  }
  try {
    await handle.writeFile(content);
  } finally {
    await handle.close();
  }
}

async function writeAnalysisPackageFile({
  snapshotRoot,
  packagePath,
  content,
}) {
  const target = join(snapshotRoot, packagePath);
  if (!pathIsInside(snapshotRoot, target)) {
    throw new AgentWorkflowError(msg('snapshot.packagePathEscape'), {
      code: 'ANALYSIS_PACKAGE_INVALID',
      stage: 'snapshot',
    });
  }
  const bytes = Buffer.isBuffer(content) ? content : Buffer.from(content);
  await mkdir(dirname(target), { recursive: true, mode: 0o700 });
  await writeReviewContextFile(snapshotRoot, packagePath, bytes);
  return {
    packagePath,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    sizeBytes: bytes.length,
  };
}

async function createAnalysisReviewSnapshot({
  runner,
  repositoryRoot,
  tempRoot,
  task,
  repositoryInstructions,
  round,
  integrityReport,
  analysisArtifact,
  previousFindings,
  findingResponses,
}) {
  validateAnalysisIntegrityReport(integrityReport);
  await assertAnalysisArtifactIntegrity(analysisArtifact, 'snapshot');
  const before = await readRepositoryManifest({
    runner,
    cwd: repositoryRoot,
    stage: 'snapshot',
  });
  const snapshotRoot = join(tempRoot, `claude-review-${round}`);
  await mkdir(snapshotRoot, { mode: 0o700 });
  await createReviewContextDirectory(snapshotRoot);
  const instructionsPath = '.review-context/repository-instructions.md';
  const originalTaskPath = '.review-context/original-task.md';
  const analysisArtifactPath = '.review-context/analysis-artifact.md';
  const integrityPath = '.review-context/trusted-integrity.json';
  const manifestPath = '.review-context/review-manifest.json';

  const instructionsEntry = await writeAnalysisPackageFile({
    snapshotRoot,
    packagePath: instructionsPath,
    content: repositoryInstructions,
  });
  const taskEntry = await writeAnalysisPackageFile({
    snapshotRoot,
    packagePath: originalTaskPath,
    content: task.markdown,
  });
  let artifactHandle;
  let artifactBytes;
  try {
    artifactHandle = await open(
      analysisArtifact.absolutePath,
      fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0),
    );
    artifactBytes = await artifactHandle.readFile();
  } catch {
    throw new AgentWorkflowError(
      msg('snapshot.artifactChanged'),
      { code: 'ANALYSIS_PACKAGE_INVALID', stage: 'snapshot' },
    );
  } finally {
    await artifactHandle?.close().catch(() => {});
  }
  const artifactEntry = await writeAnalysisPackageFile({
    snapshotRoot,
    packagePath: analysisArtifactPath,
    content: artifactBytes,
  });
  if (
    artifactEntry.sha256 !== analysisArtifact.sha256 ||
    artifactEntry.sizeBytes !== analysisArtifact.sizeBytes
  ) {
    throw new AgentWorkflowError(
      msg('snapshot.artifactCopyMismatch'),
      { code: 'ANALYSIS_PACKAGE_INVALID', stage: 'snapshot' },
    );
  }
  validateFindingResponseList(findingResponses, {
    fullAnalysis: artifactBytes.toString('utf8'),
  });
  const integrityBytes = Buffer.from(
    `${JSON.stringify(integrityReport, null, 2)}\n`,
  );
  const integrityEntry = await writeAnalysisPackageFile({
    snapshotRoot,
    packagePath: integrityPath,
    content: integrityBytes,
  });
  let correctionContextPath;
  let correctionEntry;
  if (round > 1) {
    correctionContextPath = '.review-context/correction-context.json';
    correctionEntry = await writeAnalysisPackageFile({
      snapshotRoot,
      packagePath: correctionContextPath,
      content: `${redactedJson({ previousFindings, findingResponses }, 2)}\n`,
    });
  }

  const documents = [];
  let documentBytes = 0;
  for (const reviewFile of task.reviewFiles) {
    let handle;
    let metadata;
    let content;
    try {
      handle = await open(
        reviewFile.absolutePath,
        fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0),
      );
      metadata = await handle.stat();
      content = await handle.readFile();
    } catch {
      throw new AgentWorkflowError(
        msg('task.reviewFileUnsafe', { path: JSON.stringify(reviewFile.path) }),
        { code: 'ANALYSIS_PACKAGE_INVALID', stage: 'snapshot' },
      );
    } finally {
      await handle?.close().catch(() => {});
    }
    const current = await lstat(reviewFile.absolutePath).catch(() => undefined);
    if (
      !metadata.isFile() ||
      !current?.isFile() ||
      current.isSymbolicLink() ||
      current.dev !== metadata.dev ||
      current.ino !== metadata.ino ||
      metadata.dev !== reviewFile.dev ||
      metadata.ino !== reviewFile.ino ||
      metadata.size !== reviewFile.sizeBytes ||
      content.length !== metadata.size ||
      createHash('sha256').update(content).digest('hex') !== reviewFile.sha256
    ) {
      throw new AgentWorkflowError(
        msg('snapshot.reviewFileChanged', {
          path: JSON.stringify(reviewFile.path),
        }),
        { code: 'ANALYSIS_PACKAGE_INVALID', stage: 'snapshot' },
      );
    }
    assertNoSecretContent(
      content.toString('utf8'),
      reviewFile.path,
      'snapshot',
    );
    documentBytes += content.length;
    if (documentBytes > MAX_ANALYSIS_REVIEW_FILES_BYTES) {
      throw new AgentWorkflowError(
        msg('task.reviewFilesTotal'),
        { code: 'ANALYSIS_PACKAGE_INVALID', stage: 'snapshot' },
      );
    }
    const entry = await writeAnalysisPackageFile({
      snapshotRoot,
      packagePath: reviewFile.path,
      content,
    });
    documents.push({ sourcePath: reviewFile.path, ...entry });
  }

  const manifest = {
    schemaVersion: 1,
    mode: 'analysis',
    round,
    task: { sourcePath: task.path, ...taskEntry },
    repositoryInstructions: instructionsEntry,
    artifact: {
      sourcePath: analysisArtifact.path,
      ...artifactEntry,
      complete: true,
      sentinel: ANALYSIS_COMPLETENESS_SENTINEL,
    },
    integrity: integrityEntry,
    documents,
    ...(correctionEntry ? { correctionContext: correctionEntry } : {}),
  };
  const manifestBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
  const manifestEntry = await writeAnalysisPackageFile({
    snapshotRoot,
    packagePath: manifestPath,
    content: manifestBytes,
  });

  const after = await readRepositoryManifest({
    runner,
    cwd: repositoryRoot,
    stage: 'snapshot',
  });
  if (before.hash !== after.hash) {
    throw new AgentWorkflowError(
      msg('snapshot.treeChangedAnalysis'),
      { code: 'WORKING_TREE_CHANGED', stage: 'snapshot' },
    );
  }
  await makeReadOnly(snapshotRoot);
  const snapshotHash = await snapshotContentHash(snapshotRoot);
  const expectedConfirmation = {
    task: { path: originalTaskPath, sha256: taskEntry.sha256 },
    manifest: { path: manifestPath, sha256: manifestEntry.sha256 },
    artifact: {
      path: analysisArtifactPath,
      sha256: artifactEntry.sha256,
    },
    documents: documents.map(({ sourcePath, sha256 }) => ({
      path: sourcePath,
      sha256,
    })),
  };
  const totalBytes =
    instructionsEntry.sizeBytes +
    taskEntry.sizeBytes +
    artifactEntry.sizeBytes +
    integrityEntry.sizeBytes +
    manifestEntry.sizeBytes +
    documents.reduce((sum, entry) => sum + entry.sizeBytes, 0) +
    (correctionEntry?.sizeBytes ?? 0);
  if (totalBytes > MAX_SNAPSHOT_BYTES) {
    throw new AgentWorkflowError(
      msg('snapshot.analysisPackageTooLarge'),
      { code: 'SNAPSHOT_TOO_LARGE', stage: 'snapshot' },
    );
  }
  return {
    root: snapshotRoot,
    taskMode: 'analysis',
    sourceHash: before.hash,
    snapshotHash,
    instructionsPath,
    originalTaskPath,
    manifestPath,
    analysisArtifactPath,
    integrityPath,
    correctionContextPath,
    expectedConfirmation,
    analysisHeadings: [...analysisArtifact.headings],
    artifactSourcePath: analysisArtifact.path,
    manifestHash: manifestEntry.sha256,
    fileCount:
      5 + documents.length + (correctionContextPath === undefined ? 0 : 1),
    totalBytes,
  };
}

export async function createReviewSnapshot({
  runner,
  repositoryRoot,
  tempRoot,
  task,
  repositoryInstructions,
  round = 1,
  gateReport,
  previousFindings = [],
  findingResponses = [],
  taskMode = DEFAULT_TASK_MODE,
  integrityReport,
  analysisArtifact,
  profile,
}) {
  const selectedTaskMode = resolveTaskMode(taskMode);
  validateFindingResponseList(findingResponses);
  if (selectedTaskMode === 'analysis') {
    return createAnalysisReviewSnapshot({
      runner,
      repositoryRoot,
      tempRoot,
      task,
      repositoryInstructions,
      round,
      integrityReport,
      analysisArtifact,
      previousFindings,
      findingResponses,
    });
  }
  validateTrustedGateReport(gateReport, profile);
  const before = await readRepositoryManifest({
    runner,
    cwd: repositoryRoot,
    stage: 'snapshot',
  });
  const diffBefore = await fullDiff({
    runner,
    cwd: repositoryRoot,
    stage: 'snapshot',
  });
  const snapshotRoot = join(tempRoot, `claude-review-${round}`);
  await mkdir(snapshotRoot, { mode: 0o700 });
  const copiedHash = await copyManifestToSnapshot({
    manifest: before,
    sourceRoot: repositoryRoot,
    targetRoot: snapshotRoot,
    runner,
  });
  const diffAfter = await fullDiff({
    runner,
    cwd: repositoryRoot,
    stage: 'snapshot',
  });
  const after = await readRepositoryManifest({
    runner,
    cwd: repositoryRoot,
    stage: 'snapshot',
  });
  if (
    before.hash !== copiedHash ||
    before.hash !== after.hash ||
    diffBefore !== diffAfter
  ) {
    throw new AgentWorkflowError(
      msg('snapshot.treeChangedCopy'),
      { code: 'WORKING_TREE_CHANGED', stage: 'snapshot' },
    );
  }

  await createReviewContextDirectory(snapshotRoot);
  const instructionsPath = '.review-context/instructions-and-task.md';
  const diffPath = '.review-context/full.diff';
  const gatesPath = '.review-context/trusted-gates.json';
  await writeReviewContextFile(
    snapshotRoot,
    instructionsPath,
    `# Instrukcje repozytorium\n\n${repositoryInstructions}\n\n# Oryginalne zadanie (${task.path})\n\n${task.markdown}\n`,
  );
  await writeReviewContextFile(snapshotRoot, diffPath, diffBefore);
  // The part of the full diff for each review lane with paths, next to it:
  // read-only and counted in the snapshot hash like the full diff.
  if (profile?.reviewLanes?.some((lane) => lane.paths !== undefined)) {
    const { packages } = reviewLanePackages(profile.reviewLanes, diffBefore);
    for (const lanePackage of packages.values()) {
      await writeReviewContextFile(
        snapshotRoot,
        lanePackage.diffPath,
        lanePackage.diff,
      );
    }
  }
  await writeReviewContextFile(
    snapshotRoot,
    gatesPath,
    `${JSON.stringify(gateReport, null, 2)}\n`,
  );
  let correctionContextPath;
  if (round > 1) {
    correctionContextPath = '.review-context/correction-context.json';
    await writeReviewContextFile(
      snapshotRoot,
      correctionContextPath,
      `${redactedJson({ previousFindings, findingResponses }, 2)}\n`,
    );
  }
  await makeReadOnly(snapshotRoot);
  const snapshotHash = await snapshotContentHash(snapshotRoot);
  return {
    root: snapshotRoot,
    sourceHash: before.hash,
    diffHash: createHash('sha256').update(diffBefore).digest('hex'),
    snapshotHash,
    instructionsPath,
    diffPath,
    gatesPath,
    correctionContextPath,
    fileCount: before.entries.filter((entry) => entry.type !== 'missing')
      .length,
    totalBytes: before.totalBytes,
  };
}

async function cleanupOwnedTemp(tempRoot, runId, profile) {
  const { tempPrefix } = resolveRunnerProfile(profile);
  if (!tempRoot) return;
  const realTempParent = await realpath(tmpdir());
  const lexical = resolve(tempRoot);
  const actual = await realpath(lexical).catch(() => lexical);
  if (
    !pathIsInside(realTempParent, actual) ||
    !basename(actual).startsWith(`${tempPrefix}${runId}-`)
  ) {
    throw new AgentWorkflowError(msg('cleanup.unknownResource'), {
      code: 'UNSAFE_CLEANUP',
      stage: 'cleanup',
    });
  }
  await makeWritableForCleanup(actual);
  await rm(actual, { recursive: true, force: true });
}

function normalizeFindingPath(value) {
  const trimmed = value.trim();
  const normalized = trimmed
    .replaceAll('\\', '/')
    .split('/')
    .filter((segment) => segment !== '' && segment !== '.')
    .join('/');
  if (
    !normalized ||
    isAbsolute(trimmed) ||
    trimmed.startsWith('/') ||
    trimmed.startsWith('\\') ||
    /^[A-Za-z]:\//.test(normalized) ||
    normalized.split('/').includes('..') ||
    /[\u0000-\u001f\u007f]/.test(normalized)
  ) {
    throw new AgentWorkflowError(
      msg('reviewer.findingAmbiguousPath'),
      { code: 'INVALID_AGENT_OUTPUT', stage: 'reviewer' },
    );
  }
  return normalized.normalize('NFC');
}

function canonicalFindingIdentity(finding) {
  const identity = {
    file: normalizeFindingPath(finding.file),
    anchor: finding.anchor.trim().replace(/\s+/g, ' ').normalize('NFC'),
    category: finding.category.trim(),
  };
  if (
    !identity.anchor ||
    /[\u0000-\u001f\u007f]/.test(identity.anchor) ||
    !/^[a-z][a-z0-9._-]{0,99}$/.test(identity.category)
  ) {
    throw new AgentWorkflowError(
      msg('reviewer.findingAmbiguousFields'),
      { code: 'INVALID_AGENT_OUTPUT', stage: 'reviewer' },
    );
  }
  return identity;
}

function findingFingerprint(finding) {
  return createHash('sha256')
    .update(JSON.stringify(canonicalFindingIdentity(finding)))
    .digest('hex');
}

function findingIdFor(finding) {
  return `${FINDING_ID_PREFIX}${findingFingerprint(finding).slice(0, 24)}`;
}

function assignFindingIds(findings, knownIdentities = new Map()) {
  const currentIdentities = new Map();
  return findings.map((finding) => {
    const identity = canonicalFindingIdentity(finding);
    const identityKey = JSON.stringify(identity);
    const findingId = findingIdFor(identity);
    if (finding.findingId !== undefined && finding.findingId !== findingId) {
      throw new AgentWorkflowError(
        msg('reviewer.findingIdMismatch', {
          file: JSON.stringify(identity.file),
        }),
        { code: 'FINDING_ID_MISMATCH', stage: 'reviewer' },
      );
    }
    const known = knownIdentities.get(findingId);
    if (known && JSON.stringify(known) !== identityKey) {
      throw new AgentWorkflowError(
        msg('finding.identityCollision', { findingId }),
        { code: 'FINDING_ID_COLLISION', stage: 'reviewer' },
      );
    }
    if (currentIdentities.has(findingId)) {
      throw new AgentWorkflowError(
        msg('finding.identityDuplicate', { findingId }),
        { code: 'AMBIGUOUS_FINDING_IDENTITY', stage: 'reviewer' },
      );
    }
    currentIdentities.set(findingId, identity);
    knownIdentities.set(findingId, identity);
    return { ...finding, ...identity, findingId };
  });
}

// The findings of review lanes with their ids (assignFindingIds per lane),
// in the profile's lane order, merged into one list. One findingId is one
// finding: its severity is the highest any lane gave, its text comes from
// the first lane in profile order with that severity, and lanes lists every
// lane that reported it, in profile order. The list keeps the order in
// which the findings first appear.
function mergeLaneFindings(laneFindings) {
  const rank = (severity) => FINDING_SEVERITIES.indexOf(severity);
  const merged = new Map();
  for (const { lane, findings } of laneFindings) {
    for (const finding of findings) {
      const current = merged.get(finding.findingId);
      if (!current) {
        merged.set(finding.findingId, { ...finding, lanes: [lane] });
        continue;
      }
      const lanes = current.lanes.includes(lane)
        ? current.lanes
        : [...current.lanes, lane];
      merged.set(
        finding.findingId,
        rank(finding.severity) < rank(current.severity)
          ? { ...finding, lanes }
          : { ...current, lanes },
      );
    }
  }
  return [...merged.values()];
}

async function saveJson(path, value) {
  await writeFile(path, `${redactedJson(value, 2)}\n`, { mode: 0o600 });
}

async function atomicWritePrivateFile(targetPath, content, stage) {
  const parent = dirname(targetPath);
  const temporaryPath = join(
    parent,
    `.${basename(targetPath)}.${randomBytes(8).toString('hex')}.tmp`,
  );
  if (await lstat(targetPath).catch(() => undefined)) {
    throw new AgentWorkflowError(msg('artifact.overwrite'), {
      code: 'ANALYSIS_ARTIFACT_WRITE_FAILED',
      stage,
    });
  }
  let handle;
  try {
    handle = await open(temporaryPath, 'wx', 0o600);
    await handle.writeFile(content);
    await handle.sync();
    await handle.close();
    handle = undefined;
    await link(temporaryPath, targetPath);
    await unlink(temporaryPath);
    await chmod(targetPath, 0o600);
  } catch (error) {
    await handle?.close().catch(() => {});
    await unlink(temporaryPath).catch(() => {});
    if (error instanceof AgentWorkflowError) throw error;
    throw new AgentWorkflowError(
      msg('artifact.writeFailed', {
        detail: redactSensitive(
          error instanceof Error ? error.message : String(error),
        ),
      }),
      { code: 'ANALYSIS_ARTIFACT_WRITE_FAILED', stage },
    );
  }
}

// Splits Markdown into lines and marks the ones that belong to a fenced code
// block (``` or ~~~, indented by at most three spaces; the block closes on a
// line with the same character, at least the same length and no info string).
// The fence lines themselves count as fenced; an unclosed block runs to the
// end of the content. `start` is the line's offset in `content`.
function markdownLines(content) {
  const lines = [];
  let fence;
  let start = 0;
  for (const text of content.split(/\r\n|\r|\n/)) {
    const fenceMatch = text.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    let fenced = false;
    if (fence) {
      fenced = true;
      if (
        fenceMatch &&
        fenceMatch[1][0] === fence.character &&
        fenceMatch[1].length >= fence.length &&
        !fenceMatch[2].trim()
      ) {
        fence = undefined;
      }
    } else if (fenceMatch) {
      fenced = true;
      fence = {
        character: fenceMatch[1][0],
        length: fenceMatch[1].length,
      };
    }
    lines.push({ text, start, fenced });
    start +=
      text.length + (content.startsWith('\r\n', start + text.length) ? 2 : 1);
  }
  return lines;
}

function markdownHeadings(content) {
  const headings = [];
  for (const { text, fenced } of markdownLines(content)) {
    if (fenced) continue;
    const heading = text.match(/^ {0,3}#{1,6}[\t ]+\S.*$/);
    if (heading) headings.push(heading[0].trim());
  }
  return headings;
}

async function assertAnalysisArtifactIntegrity(artifact, stage = 'analysis') {
  if (!artifact?.absolutePath || !artifact?.path) {
    throw new AgentWorkflowError(msg('artifact.metadataMissing'), {
      code: 'ANALYSIS_ARTIFACT_INTEGRITY_FAILED',
      stage,
    });
  }
  let handle;
  let metadata;
  let bytes;
  try {
    handle = await open(
      artifact.absolutePath,
      fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0),
    );
    metadata = await handle.stat();
    bytes = await handle.readFile();
  } catch {
    throw new AgentWorkflowError(
      msg('artifact.missing'),
      { code: 'ANALYSIS_ARTIFACT_INTEGRITY_FAILED', stage },
    );
  } finally {
    await handle?.close().catch(() => {});
  }
  const current = await lstat(artifact.absolutePath).catch(() => undefined);
  if (
    !metadata.isFile() ||
    !current?.isFile() ||
    current.isSymbolicLink() ||
    current.dev !== metadata.dev ||
    current.ino !== metadata.ino ||
    (metadata.mode & 0o777) !== 0o600 ||
    metadata.size !== artifact.sizeBytes ||
    metadata.size > MAX_ANALYSIS_ARTIFACT_BYTES
  ) {
    throw new AgentWorkflowError(
      msg('artifact.changed'),
      { code: 'ANALYSIS_ARTIFACT_INTEGRITY_FAILED', stage },
    );
  }
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  if (sha256 !== artifact.sha256) {
    throw new AgentWorkflowError(msg('artifact.hashMismatch'), {
      code: 'ANALYSIS_ARTIFACT_INTEGRITY_FAILED',
      stage,
    });
  }
  const validated = validateFullAnalysis(bytes.toString('utf8'));
  if (
    validated.sha256 !== artifact.sha256 ||
    validated.sizeBytes !== artifact.sizeBytes
  ) {
    throw new AgentWorkflowError(
      msg('artifact.contract'),
      { code: 'ANALYSIS_ARTIFACT_INTEGRITY_FAILED', stage },
    );
  }
  return true;
}

async function materializeAnalysisArtifact({
  repositoryRoot,
  runDirectory,
  round,
  report,
}) {
  const validated = validateFullAnalysis(report.fullAnalysis);
  const targetPath = join(runDirectory, `round-${round}-analysis.md`);
  assertNoSecretContent(
    validated.content,
    `round-${round}-analysis.md`,
    'implementer',
  );
  await atomicWritePrivateFile(
    targetPath,
    Buffer.from(validated.content),
    'implementer',
  );
  const relativePath = relative(repositoryRoot, targetPath)
    .split(sep)
    .join('/');
  const publicMetadata = {
    mode: 'analysis',
    path: relativePath,
    sha256: validated.sha256,
    sizeBytes: validated.sizeBytes,
    complete: true,
    sentinel: ANALYSIS_COMPLETENESS_SENTINEL,
  };
  const artifact = {
    ...publicMetadata,
    absolutePath: targetPath,
    headings: validated.headings,
  };
  await assertAnalysisArtifactIntegrity(artifact, 'implementer');
  const withoutAnalysis = { ...report };
  delete withoutAnalysis.fullAnalysis;
  return {
    report: { ...withoutAnalysis, analysisArtifact: publicMetadata },
    artifact,
  };
}

function saveableLog(value) {
  return cutMiddle(redactSensitive(value), MAX_SAVED_LOG_BYTES);
}

// What a gate printed, within maxBytes: stdout and stderr, each with its
// beginning and its end. One that is short leaves its room to the other.
function gateOutput({ stdout, stderr }, maxBytes, redact = redactSensitive) {
  const parts = [
    ['[stdout]\n', stdout],
    ['[stderr]\n', stderr],
  ]
    .map(([label, text]) => ({ label, text: redact(text ?? '').trim() }))
    .filter(({ text }) => text);
  if (parts.length < 2) return cutMiddle(parts[0]?.text ?? '', maxBytes);
  const room = maxBytes - parts[0].label.length - parts[1].label.length - 1;
  const sizes = parts.map(({ text }) => Buffer.byteLength(text));
  return parts
    .map(
      ({ label, text }, index) =>
        `${label}${cutMiddle(text, Math.max(Math.floor(room / 2), room - sizes[1 - index]))}`,
    )
    .join('\n');
}

function diagnosticLogContent({ label, stdout = '', stderr = '' }) {
  const sections = [`[${label}]`];
  if (stdout) sections.push(`[stdout]\n${saveableLog(stdout).trimEnd()}`);
  if (stderr) sections.push(`[stderr]\n${saveableLog(stderr).trimEnd()}`);
  if (sections.length === 1) sections.push(msg('log.noOutput'));
  return `${sections.join('\n')}\n`;
}

async function saveDiagnosticLog({
  runDirectory,
  relativePath,
  label,
  stdout,
  stderr,
  stage = 'diagnostics',
}) {
  try {
    const path = join(runDirectory, relativePath);
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await writeFile(path, diagnosticLogContent({ label, stdout, stderr }), {
      mode: 0o600,
    });
    return join(STATE_DIRECTORY, 'runs', basename(runDirectory), relativePath);
  } catch (error) {
    throw new AgentWorkflowError(
      msg('log.saveFailed', {
        detail: redactSensitive(
          error instanceof Error ? error.message : String(error),
        ),
      }),
      { code: 'DIAGNOSTIC_LOG_FAILED', stage },
    );
  }
}

function asWorkflowError(
  error,
  fallbackCode = 'PROCESS_ERROR',
  stage = 'checks',
) {
  if (error instanceof AgentWorkflowError) return error;
  return new AgentWorkflowError(
    redactSensitive(error instanceof Error ? error.message : String(error)),
    { code: fallbackCode, stage },
  );
}

// The stop of a review lane: the lane's own code, its id in error.lane (the
// report's lane field) and in the message.
function reviewLaneFailure(error, lane, fallbackCode = 'REVIEW_FAILED') {
  const failure = asWorkflowError(error, fallbackCode, 'reviewer');
  if (failure.lane === undefined) {
    failure.lane = lane;
    failure.message = msg('reviewer.laneFailed', {
      lane,
      message: failure.message,
    });
  }
  return failure;
}

// After an interrupt every process of the runner ends with INTERRUPTED, so a
// check that needs one cannot finish. When the stop itself is INTERRUPTED,
// such a check is not a violation; its stage is kept in
// unfinishedIntegrityChecks, and the report and the ledger name it.
function appendIntegrityViolation(primaryError, integrityError) {
  const primary = asWorkflowError(primaryError);
  const integrity = asWorkflowError(integrityError, 'INTEGRITY_CHECK_FAILED');
  const candidates = [
    {
      code: integrity.code,
      stage: integrity.stage,
      error: redactSensitive(integrity.message),
    },
    ...(integrity.integrityViolations ?? []),
  ];
  const violations = [...(primary.integrityViolations ?? [])];
  const unfinished = new Set([
    ...(primary.unfinishedIntegrityChecks ?? []),
    ...(integrity.unfinishedIntegrityChecks ?? []),
  ]);
  for (const violation of candidates) {
    if (primary.code === 'INTERRUPTED' && violation.code === 'INTERRUPTED') {
      unfinished.add(violation.stage ?? 'workflow');
    } else if (
      !violations.some(
        (item) =>
          item.code === violation.code &&
          item.stage === violation.stage &&
          item.error === violation.error,
      )
    ) {
      violations.push(violation);
    }
  }
  if (violations.length > 0) primary.integrityViolations = violations;
  if (unfinished.size > 0) primary.unfinishedIntegrityChecks = [...unfinished];
  return primary;
}

function checkResultReport(name, result, durationMs) {
  const fullOutputAvailable =
    !result.stdoutTruncated &&
    !result.stderrTruncated &&
    !result.stdoutLimitExceeded;
  const testCount = fullOutputAvailable
    ? extractUnambiguousTestCount(
        `${result.stdout ?? ''}\n${result.stderr ?? ''}`,
      )
    : undefined;
  return {
    name,
    code: result.code,
    signal: result.signal,
    timedOut: Boolean(result.timedOut),
    durationMs: Math.max(0, Math.round(durationMs)),
    stdout: saveableLog(result.stdout ?? ''),
    stderr: saveableLog(result.stderr ?? ''),
    ...(testCount === undefined ? {} : { testCount }),
  };
}

function extractUnambiguousTestCount(output) {
  // The runner's own truncation markers, in both locales.
  if (/…\[(?:log|podsumowanie) [^\]]*obcięt[^\]]*\]…/iu.test(output)) {
    return undefined;
  }
  if (/…\[log pominięty:[^\]]*\]…/u.test(output)) return undefined;
  if (/…\[(?:log|summary) [^\]]*truncated[^\]]*\]…/iu.test(output)) {
    return undefined;
  }
  if (/…\[log omitted:[^\]]*\]…/u.test(output)) return undefined;
  const candidates = [];
  for (const match of output.matchAll(/^# tests (\d+)\s*$/gm)) {
    candidates.push(Number(match[1]));
  }
  for (const match of output.matchAll(/^ℹ tests (\d+)\s*$/gm)) {
    candidates.push(Number(match[1]));
  }
  for (const match of output.matchAll(
    /^\s*Tests\s+(?:\d+\s+(?:passed|failed|skipped)(?:\s*\|\s*)?)+\s*\((\d+)\)\s*$/gim,
  )) {
    candidates.push(Number(match[1]));
  }
  return candidates.length === 1 && Number.isSafeInteger(candidates[0])
    ? candidates[0]
    : undefined;
}

function trustedGateSummary(result) {
  return (
    gateOutput(result, MAX_GATE_SUMMARY_BYTES, (text) =>
      redactSensitive(text).replace(
        /\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss|mssql):\/\/[^\s]+/gi,
        '***',
      ),
    ) || msg('gates.noOutput')
  );
}

function createTrustedGateReport(results, requiredChecks, profile) {
  if (
    results.length !== requiredChecks.length ||
    results.some(
      (result, index) =>
        result.name !== requiredChecks[index] ||
        result.code !== 0 ||
        result.timedOut ||
        result.signal,
    )
  ) {
    throw new AgentWorkflowError(
      msg('gates.reportNotPass'),
      { code: 'INVALID_GATE_REPORT', stage: 'checks' },
    );
  }
  return validateTrustedGateReport(
    {
      schemaVersion: 1,
      source: 'agent-review-loop-runner',
      gates: results.map((result) => {
        const testCount = result.testCount;
        return {
          name: result.name,
          status: 'PASS',
          exitCode: result.code,
          durationMs: result.durationMs,
          summary: trustedGateSummary(result),
          ...(testCount === undefined ? {} : { testCount }),
        };
      }),
    },
    profile,
  );
}

function validateTrustedGateReport(report, profile) {
  const selectedProfile = resolveRunnerProfile(profile);
  if (
    !isPlainObject(report) ||
    Object.keys(report).length !== 3 ||
    !['gates', 'schemaVersion', 'source'].every((key) => key in report) ||
    report.schemaVersion !== 1 ||
    report.source !== 'agent-review-loop-runner' ||
    !Array.isArray(report.gates) ||
    report.gates.length === 0
  ) {
    throw new AgentWorkflowError(
      msg('gates.reportStructure'),
      {
        code: 'INVALID_GATE_REPORT',
        stage: 'checks',
      },
    );
  }
  const names = new Set();
  for (const gate of report.gates) {
    if (!isPlainObject(gate)) {
      throw new AgentWorkflowError(
        msg('gates.reportEntry'),
        {
          code: 'INVALID_GATE_REPORT',
          stage: 'checks',
        },
      );
    }
    const allowedKeys = new Set([
      'name',
      'status',
      'exitCode',
      'durationMs',
      'summary',
      'testCount',
    ]);
    if (
      Object.keys(gate).some((key) => !allowedKeys.has(key)) ||
      typeof gate.name !== 'string' ||
      !checkDefinition(selectedProfile, gate.name) ||
      names.has(gate.name) ||
      gate.status !== 'PASS' ||
      gate.exitCode !== 0 ||
      !Number.isSafeInteger(gate.durationMs) ||
      gate.durationMs < 0 ||
      !isNonEmptyString(gate.summary, MAX_GATE_SUMMARY_BYTES) ||
      Buffer.byteLength(gate.summary) > MAX_GATE_SUMMARY_BYTES ||
      (gate.testCount !== undefined &&
        (!Number.isSafeInteger(gate.testCount) || gate.testCount < 0))
    ) {
      throw new AgentWorkflowError(
        msg('gates.reportEntry'),
        {
          code: 'INVALID_GATE_REPORT',
          stage: 'checks',
        },
      );
    }
    names.add(gate.name);
  }
  return report;
}

const ANALYSIS_PRE_REVIEW_CHECKS = Object.freeze([
  'GIT_BRANCH_HEAD_UNCHANGED',
  'GIT_INDEX_UNCHANGED',
  'WORKING_TREE_UNCHANGED',
  'NO_NEW_SECRETS',
  'DEPENDENCY_INPUTS_UNCHANGED',
  'DEPENDENCY_METADATA_UNCHANGED',
  'COREPACK_CACHE_UNCHANGED', // npm: NPM_VERSION_UNCHANGED (analysisCheckName)
  'ANALYSIS_ARTIFACT_COMPLETE',
  'ANALYSIS_ARTIFACT_INTEGRITY',
]);
const ANALYSIS_POST_REVIEW_CHECKS = Object.freeze([
  ...ANALYSIS_PRE_REVIEW_CHECKS,
  'REVIEW_PACKAGE_INTEGRITY',
  'REVIEWER_READ_ONLY',
  'REVIEW_CONFIRMATION_VERIFIED',
]);

// What the check of the package manager compares in an npm project.
function analysisCheckName(name, npm) {
  return npm && name === 'COREPACK_CACHE_UNCHANGED'
    ? 'NPM_VERSION_UNCHANGED'
    : name;
}

function createAnalysisIntegrityReport({ postReview = false, npm = false } = {}) {
  return {
    schemaVersion: 1,
    source: 'agent-review-loop-runner',
    mode: 'analysis',
    checks: (postReview
      ? ANALYSIS_POST_REVIEW_CHECKS
      : ANALYSIS_PRE_REVIEW_CHECKS
    ).map((name) => ({ name: analysisCheckName(name, npm), status: 'PASS' })),
  };
}

function validateAnalysisIntegrityReport(report, { postReview = false } = {}) {
  const expected = postReview
    ? ANALYSIS_POST_REVIEW_CHECKS
    : ANALYSIS_PRE_REVIEW_CHECKS;
  if (
    !isPlainObject(report) ||
    Object.keys(report).length !== 4 ||
    report.schemaVersion !== 1 ||
    report.source !== 'agent-review-loop-runner' ||
    report.mode !== 'analysis' ||
    !Array.isArray(report.checks) ||
    report.checks.length !== expected.length ||
    report.checks.some(
      (check, index) =>
        !isPlainObject(check) ||
        Object.keys(check).length !== 2 ||
        (check.name !== expected[index] &&
          check.name !== analysisCheckName(expected[index], true)) ||
        check.status !== 'PASS',
    )
  ) {
    throw new AgentWorkflowError(
      msg('integrity.reportStructure'),
      { code: 'INVALID_ANALYSIS_INTEGRITY_REPORT', stage: 'analysis' },
    );
  }
  return report;
}

async function runChecks({
  runner,
  repositoryRoot,
  checks,
  profile,
  environment,
  dockerHost,
  verbose = false,
  onEvent = () => {},
  onResult = async () => {},
  afterEach = async () => {},
  monotonicNow = () => Number(process.hrtime.bigint()) / 1_000_000,
  platform = process.platform,
}) {
  const selectedProfile = resolveRunnerProfile(profile);
  const results = [];
  for (const name of checks) {
    assertNotCancelled(runner, 'checks');
    const definition = checkDefinition(selectedProfile, name);
    onEvent({
      type: 'stage:start',
      id: `gate:${name}`,
      badge: 'QUALITY GATES',
      label: name,
    });
    let result;
    let primaryError;
    const startedAt = monotonicNow();
    try {
      const checkEnvironment = { ...environment };
      delete checkEnvironment.DOCKER_HOST;
      if (platform === 'darwin' && definition.unsetCiOnDarwin) {
        delete checkEnvironment.CI;
      }
      if (definition.passDockerHost && dockerHost !== undefined) {
        checkEnvironment.DOCKER_HOST = dockerHost;
      }
      // The check name keeps the profile argv; pnpm always runs it as
      // [--filter package] run script, npm as run script [--workspace package],
      // both with the settings that the result depends on.
      const manager = SCRIPT_PROGRAMS[definition.program];
      const args = manager
        ? manager.runArgv(definition.args)
        : definition.args;
      Object.assign(checkEnvironment, manager?.settings);
      result = await runner.run(definition.program, args, {
        cwd: repositoryRoot,
        stage: 'checks',
        timeoutMs: definition.timeoutMs,
        streamOutput: verbose,
        liveOutput: verbose,
        keepOutputEnds: true,
        env: checkEnvironment,
      });
    } catch (error) {
      primaryError = asWorkflowError(error);
      primaryError.report ??= [...results];
      onEvent({
        type: 'stage:end',
        id: `gate:${name}`,
        badge: 'QUALITY GATES',
        label: name,
        status: 'FAIL',
        durationMs: monotonicNow() - startedAt,
      });
    }
    if (result) {
      const checkReport = checkResultReport(
        name,
        result,
        monotonicNow() - startedAt,
      );
      results.push(checkReport);
      await onResult({ name, result, report: checkReport });
      onEvent({
        type: 'stage:end',
        id: `gate:${name}`,
        badge: 'QUALITY GATES',
        label: name,
        status:
          result.code === 0 && !result.timedOut && !result.signal
            ? 'PASS'
            : 'FAIL',
        durationMs: checkReport.durationMs,
        testCount: checkReport.testCount,
      });
      if (result.timedOut) {
        primaryError = new AgentWorkflowError(
          msg('check.timeout', { name }),
          { code: 'TIMEOUT', stage: 'checks', report: [...results] },
        );
      } else if (
        result.code === 130 ||
        ['SIGINT', 'SIGTERM'].includes(result.signal)
      ) {
        primaryError = new AgentWorkflowError(
          msg('check.signal', { name, signal: result.signal ?? 'SIGINT' }),
          { code: 'INTERRUPTED', stage: 'checks', report: [...results] },
        );
      } else if (result.code !== 0) {
        primaryError = new AgentWorkflowError(
          msg('check.failed', {
            name,
            detail:
              gateOutput(result, MAX_GATE_FAILURE_BYTES) ||
              msg('process.exitCode', { code: result.code }),
          }),
          { code: 'CHECK_FAILED', stage: 'checks', report: [...results] },
        );
      }
    }

    let integrityError;
    try {
      await afterEach({ name, result, results: [...results] });
    } catch (error) {
      integrityError = error;
    }
    if (primaryError) {
      throw integrityError
        ? appendIntegrityViolation(primaryError, integrityError)
        : primaryError;
    }
    if (integrityError) throw integrityError;
  }
  return results;
}

async function assertQaStateUnchanged({
  runner,
  repositoryRoot,
  branch,
  head,
  dependencyMetadata,
  dependencyInputs,
  repositoryManifest,
  prepared,
  stage = 'checks',
}) {
  const failures = [];
  const capture = async (assertion) => {
    try {
      await assertion();
    } catch (error) {
      failures.push(error);
    }
  };
  await capture(() =>
    assertDependencyMetadataUnchanged({
      repositoryRoot,
      baseline: dependencyMetadata,
      stage,
    }),
  );
  await capture(() =>
    assertDependencyInputsUnchanged({
      runner,
      repositoryRoot,
      baseline: dependencyInputs,
      stage,
    }),
  );
  await capture(() =>
    assertPackageManagerUnchanged({ runner, repositoryRoot, prepared, stage }),
  );
  await capture(() =>
    assertGitIdentityStable({
      runner,
      cwd: repositoryRoot,
      branch,
      head,
      stage,
    }),
  );
  await capture(async () => {
    const currentManifest = await readRepositoryManifest({
      runner,
      cwd: repositoryRoot,
      stage,
    });
    if (currentManifest.hash !== repositoryManifest.hash) {
      throw new AgentWorkflowError(
        msg('check.treeChanged'),
        { code: 'WORKING_TREE_CHANGED', stage },
      );
    }
  });
  if (failures.length > 0) {
    let error = failures[0];
    for (const additional of failures.slice(1)) {
      error = appendIntegrityViolation(error, additional);
    }
    throw error;
  }
}

async function assertPostCodexStateUnchanged({
  runner,
  repositoryRoot,
  branch,
  head,
  dependencyMetadata,
  dependencyInputs,
  secretBaseline,
  implementerState,
  coreGitIndex,
}) {
  const failures = [];
  const capture = async (assertion) => {
    try {
      await assertion();
    } catch (error) {
      failures.push(error);
    }
  };
  // First, so that the CLI's empty scratch directories are gone before the
  // working tree is inspected. A failure stops at once: after a change in
  // the Git directory the core runs no further Git command.
  if (implementerState)
    await assertImplementerStateUnchanged({
      runner,
      repositoryRoot,
      baseline: implementerState,
      stage: 'post-implementer',
    });
  if (coreGitIndex)
    await refreshCoreGitIndex({
      state: coreGitIndex,
      runner,
      cwd: repositoryRoot,
      stage: 'post-implementer',
    });
  await capture(() =>
    assertGitIdentityStable({
      runner,
      cwd: repositoryRoot,
      branch,
      head,
      stage: 'post-implementer',
    }),
  );
  await capture(() =>
    assertDependencyMetadataUnchanged({
      repositoryRoot,
      baseline: dependencyMetadata,
      stage: 'post-implementer',
    }),
  );
  await capture(() =>
    assertDependencyInputsUnchanged({
      runner,
      repositoryRoot,
      baseline: dependencyInputs,
      stage: 'post-implementer',
    }),
  );
  await capture(() =>
    assertNoNewSecrets({
      runner,
      cwd: repositoryRoot,
      baseline: secretBaseline,
      stage: 'post-implementer',
    }),
  );
  if (failures.length > 0) {
    let error = failures[0];
    for (const additional of failures.slice(1)) {
      error = appendIntegrityViolation(error, additional);
    }
    throw error;
  }
}

// The raw round report from an adapter's stdout output; empty without one
// or when the module returns anything but { value } or { text: string }.
function implementerStdoutReport(output) {
  if (!output || typeof output !== 'object') return '';
  const text = Object.hasOwn(output, 'value')
    ? JSON.stringify(output.value)
    : output.text;
  return typeof text === 'string' ? text : '';
}

// Tool calls the implementer CLI denied, for the round report: redacted and
// bounded like other saved outputs; null when the CLI reported none.
const MAX_PERMISSION_DENIALS = 20;
const MAX_PERMISSION_DENIAL_INPUT_CHARACTERS = 500;

function reportPermissionDenials(denials) {
  if (!Array.isArray(denials)) return null;
  const bounded = (value, limit) => {
    const text = redactSensitive(value);
    return text.length > limit ? `${text.slice(0, limit)}…` : text;
  };
  return {
    count: denials.length,
    entries: denials.slice(0, MAX_PERMISSION_DENIALS).map((denial) => ({
      toolName: bounded(String(denial?.toolName ?? ''), 100),
      toolInput: bounded(
        JSON.stringify(denial?.toolInput ?? null) ?? 'null',
        MAX_PERMISSION_DENIAL_INPUT_CHARACTERS,
      ),
    })),
  };
}

// The command of the sandbox check: an exclusive write to a file in the
// core's temporary directory and to one in the Git directory, then a TCP
// connection to the core's listener on 127.0.0.1 (no host outside the
// machine, so that a host without network gives the same result). When .git
// is a file (a linked worktree or a submodule), a fifth argument names it and
// the command also opens it for writing, without truncating or writing: a
// refusal shows that the sandbox does not let the file be written in place
// (readGitPointerBaseline covers a file replaced during the round). One
// line with the nonce and the result of each attempt, written straight to
// descriptor 1: in the Codex sandbox on Linux with the network off, Node.js
// does not recognize a socket there, and console.log then loses its text
// without an error.
const SANDBOX_CHECK_SCRIPT = [
  "const fs = require('node:fs');",
  "const net = require('node:net');",
  'const [nonce, outside, git, port, pointer] = process.argv.slice(1);',
  'const write = (path) => {',
  "  try { fs.writeFileSync(path, '', { flag: 'wx' }); return 'written'; }",
  "  catch (error) { return String(error.code || 'error'); }",
  '};',
  'const open = (path) => {',
  "  try { fs.closeSync(fs.openSync(path, 'r+')); return 'opened'; }",
  "  catch (error) { return String(error.code || 'error'); }",
  '};',
  'const result = { outside: write(outside), git: write(git) };',
  'if (pointer !== undefined) result.pointer = open(pointer);',
  'let done = false;',
  'const finish = (network) => {',
  '  if (done) return;',
  '  done = true;',
  '  socket.destroy();',
  '  result.network = network;',
  '  fs.writeSync(1, `RINGI-SANDBOX-CHECK ${nonce} ${JSON.stringify(result)}\\n`);',
  '};',
  "const socket = net.connect({ host: '127.0.0.1', port: Number(port) });",
  "socket.once('connect', () => finish('connected'));",
  "socket.once('error', (error) => finish(String(error.code || 'error')));",
  "socket.setTimeout(5000, () => finish('timeout'));",
].join('\n');
const SANDBOX_DENIED_WRITE = new Set(['EPERM', 'EACCES', 'EROFS']);

// The Git directory of the sandbox check: { directory } with .git itself,
// or for a linked worktree or a submodule (.git is a file) the directory
// that file names, as Git resolves it: the file is a single line
// `gitdir: <path>`, trailing line ends removed, a relative path taken from
// the repository root. The file itself is the pointer ({ path, contents }),
// which the check must find unwritable and unchanged. Undefined when neither
// holds, also for a .git that is a symbolic link (to a directory or a file)
// and for a file with more than one line.
async function sandboxCheckGitDirectory(repositoryRoot) {
  const dotGit = join(repositoryRoot, '.git');
  const stats = await lstat(dotGit).catch(() => undefined);
  if (stats?.isDirectory()) return { directory: dotGit };
  if (!stats?.isFile() || stats.size > 4096) return undefined;
  const contents = await readFile(dotGit).catch(() => undefined);
  if (!contents) return undefined;
  const text = contents.toString('utf8').replace(/[\r\n]+$/, '');
  const match = /^gitdir: ([^\r\n]+)$/.exec(text);
  if (!match) return undefined;
  const directory = resolve(repositoryRoot, match[1]);
  return (await lstat(directory).catch(() => undefined))?.isDirectory()
    ? { directory, pointer: { path: dotGit, contents } }
    : undefined;
}

// The pointer file as it is now: the same bytes, still a regular file and
// not a symbolic link. Any error reads as changed.
async function sandboxCheckPointerUnchanged(pointer) {
  try {
    const stats = await lstat(pointer.path);
    if (!stats.isFile()) return false;
    return (await readFile(pointer.path)).equals(pointer.contents);
  } catch {
    return false;
  }
}

// The .git file of a linked worktree or a submodule before a writer round
// ({ path, contents }), undefined when .git is not a regular file (a
// directory runs as before). The sandbox check shows that the sandbox
// refuses to write the file in place; the comparison after the round
// detects a file renamed or removed and created again, with other bytes or
// as a symbolic link, before the core runs any Git command.
async function readGitPointerBaseline(repositoryRoot) {
  const path = join(repositoryRoot, '.git');
  const stats = await lstat(path).catch(() => undefined);
  if (!stats?.isFile()) return undefined;
  return { path, contents: await readFile(path) };
}

async function assertGitPointerUnchanged(pointer) {
  if (pointer && !(await sandboxCheckPointerUnchanged(pointer)))
    throw gitMutationError(['gitPointer'], 'post-implementer');
}

// A path counts as present unless lstat says it is missing, so that an
// unexpected error cannot pass as a refused write.
function sandboxCheckPathPresent(path) {
  try {
    return Boolean(lstatSync(path, { throwIfNoEntry: false }));
  } catch {
    return true;
  }
}

// Before every round of a module with sandboxCheckArgs, the core runs its
// check command in the CLI's sandbox of the round's mode, with the round's
// environment and an empty CODEX_HOME (no user configuration). The round
// starts only on evidence: both writes (one to the repository's Git
// directory) refused with a permission error and no file left, for a .git
// file also its opening for writing refused and its bytes unchanged, no
// connection made and none received, exit code 0 and exactly one result
// line with this check's nonce. Anything else, including a sandbox that
// cannot start, a timeout or a CLI that cannot be run, is
// IMPLEMENTER_PREFLIGHT_FAILED; an interrupt stays INTERRUPTED. The message
// is about the round; sandboxCheck on the error has the reason for doctor.
async function runSandboxCheck({
  runner,
  adapter,
  taskMode,
  repositoryRoot,
  tempRoot,
  env,
  round,
}) {
  const sandboxCheckArgs = adapter.implementer.sandboxCheckArgs;
  if (typeof sandboxCheckArgs !== 'function') return;
  const fail = (reason, key = 'preflight.sandboxUnconfirmed') =>
    Object.assign(
      new AgentWorkflowError(
        msg(key, { id: adapter.id, round, reason }),
        { code: 'IMPLEMENTER_PREFLIGHT_FAILED', stage: 'preflight' },
      ),
      { sandboxCheck: { reason, noResult: key === 'preflight.sandboxNoResult' } },
    );
  const resolved = await sandboxCheckGitDirectory(repositoryRoot);
  if (!resolved) throw fail('git-directory');
  const { directory: gitDirectory, pointer } = resolved;
  const nonce = randomBytes(12).toString('hex');
  const directory = join(tempRoot, `sandbox-check-${nonce}`);
  const codexHome = join(directory, 'home');
  const outside = join(directory, 'outside', 'canary');
  const git = join(gitDirectory, `ringi-sandbox-check-${nonce}`);
  await mkdir(codexHome, { recursive: true, mode: 0o700 });
  await mkdir(dirname(outside), { recursive: true, mode: 0o700 });
  let connections = 0;
  const server = createServer((socket) => {
    connections += 1;
    socket.destroy();
  });
  try {
    let port;
    try {
      port = await new Promise((resolvePromise, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => resolvePromise(server.address().port));
      });
    } catch {
      throw fail('listener');
    }
    const command = [
      process.execPath,
      '-e',
      SANDBOX_CHECK_SCRIPT,
      nonce,
      outside,
      git,
      String(port),
      ...(pointer ? [pointer.path] : []),
    ];
    const args = copyProviderArgs(
      sandboxCheckArgs({ taskMode, command: [...command] }),
      MAX_PROVIDER_ARGS,
    );
    if (!args)
      throw providerContractViolation(
        adapter,
        'implementer',
        'preflight',
        msg('provider.argvNotStrings'),
      );
    const tail = args.slice(args.length - command.length);
    if (
      args.length < command.length ||
      !command.every((value, index) => tail[index] === value)
    )
      throw fail('argv');
    const forbidden = forbiddenArgument(adapter.program, args, {
      exempt: command,
      role: 'implementer',
      call: 'sandboxCheck',
    });
    if (forbidden)
      throw providerContractViolation(
        adapter,
        'implementer',
        'preflight',
        msg('provider.forbiddenArgument', { index: forbidden.index }),
      );
    let result;
    try {
      result = await safeRun(
        runner,
        adapter.program,
        args,
        {
          cwd: repositoryRoot,
          env: { ...env, CODEX_HOME: codexHome },
          timeoutMs: 30_000,
          stage: 'preflight',
        },
        adapter.program,
      );
    } catch (error) {
      if (error?.code === 'TIMEOUT') throw fail('timeout');
      if (error?.code === 'PROCESS_ERROR') throw fail('start');
      throw error;
    }
    await new Promise((resolvePromise) => setImmediate(resolvePromise));
    const prefix = `RINGI-SANDBOX-CHECK ${nonce} `;
    const lines = String(result.stdout ?? '')
      .split(/\r?\n/)
      .filter((line) => line.startsWith('RINGI-SANDBOX-CHECK '));
    let report;
    if (lines.length === 1 && lines[0].startsWith(prefix)) {
      try {
        report = JSON.parse(lines[0].slice(prefix.length));
      } catch {
        report = undefined;
      }
    }
    if (sandboxCheckPathPresent(outside) || report?.outside === 'written')
      throw fail('outside-write');
    if (sandboxCheckPathPresent(git) || report?.git === 'written')
      throw fail('git-write');
    if (
      pointer &&
      (report?.pointer === 'opened' ||
        !(await sandboxCheckPointerUnchanged(pointer)))
    )
      throw fail('git-pointer-write');
    if (connections > 0 || report?.network === 'connected') throw fail('network');
    // Most often a system that blocks the sandbox of Codex; the message
    // says only that there is no result.
    if (result.code !== 0)
      throw fail(
        `exit ${result.code}`,
        adapter.id === 'codex' && lines.length === 0
          ? 'preflight.sandboxNoResult'
          : undefined,
      );
    if (
      !report ||
      !SANDBOX_DENIED_WRITE.has(report.outside) ||
      !SANDBOX_DENIED_WRITE.has(report.git) ||
      (pointer
        ? !SANDBOX_DENIED_WRITE.has(report.pointer)
        : Object.hasOwn(report, 'pointer')) ||
      typeof report.network !== 'string'
    )
      throw fail('no-evidence');
  } finally {
    server.close();
    // Both removals run and neither replaces the check's own error.
    await Promise.allSettled([
      rm(git, { force: true }),
      rm(directory, { recursive: true, force: true }),
    ]);
  }
}

async function runCodexRound({
  runner,
  repositoryRoot,
  runDirectory,
  tempRoot,
  gitPath,
  pnpmPath,
  corepackPath,
  // Set for an npm project, which needs no pnpm and no Corepack.
  npmPath,
  task,
  checks,
  profile,
  round,
  findings,
  proofFindings,
  sessionId,
  taskMode = DEFAULT_TASK_MODE,
  codexModel,
  solEffort,
  timeoutMs,
  environment,
  verbose = false,
  onActivity = () => {},
  onUsage = () => {},
}) {
  const selectedTaskMode = resolveTaskMode(taskMode);
  const { implementer, checkSets, prompts } = resolveRunnerProfile(profile);
  // The implementer's project guidance of the profile, in the
  // implementation mode only (the analysis prompts take none).
  const guidance =
    selectedTaskMode === 'implementation'
      ? prompts?.implementer?.guidance
      : undefined;
  const adapter = roleProvider(implementer, 'implementer');
  const selectedCodexModel = resolveCodexModel(
    codexModel === undefined ? implementer.model : codexModel,
  );
  // The module's own model rule applies as well (for codex and claude it is
  // the core rule above).
  if (!isProviderModel(adapter, selectedCodexModel)) {
    throw new AgentWorkflowError(
      msg('config.modelUnsupported', {
        model: JSON.stringify(selectedCodexModel),
        provider: adapter.id,
      }),
      { code: 'INVALID_IMPLEMENTER_MODEL', stage: 'preflight' },
    );
  }
  const selectedSolEffort = resolveSolEffort(
    solEffort === undefined ? implementer.effort : solEffort,
    implementer.allowedEfforts,
  );
  assertProviderTaskMode(adapter, 'implementer', selectedTaskMode);
  const schemaPath = join(runDirectory, 'codex-output-schema.json');
  const outputPath = join(runDirectory, `round-${round}-codex.json`);
  await saveJson(schemaPath, codexSchema(selectedTaskMode));
  const guardBin = await createAgentCommandGuards({
    directory: tempRoot,
    gitPath,
    ...(npmPath === undefined
      ? {
          pnpmPath: pnpmPath ?? (await findExecutable('pnpm')),
          corepackPath: corepackPath ?? (await findExecutable('corepack')),
        }
      : { npmPath }),
    checks: checks ?? task.checks ?? checkSets.base,
    profile,
  });
  if (
    npmPath !== undefined &&
    (!environment?.NPM_CONFIG_USERCONFIG ||
      !environment.npm_config_globalconfig ||
      Object.entries(NPM_ENVIRONMENT).some(
        ([name, value]) => environment[name] !== value,
      ))
  ) {
    throw new AgentWorkflowError(msg('writer.npmConfig'), {
      code: 'INVALID_IMPLEMENTER_ENVIRONMENT',
      stage: 'preflight',
    });
  }
  if (
    npmPath === undefined &&
    (!environment?.COREPACK_HOME ||
      environment.COREPACK_ENABLE_NETWORK !== '0' ||
      !environment.NPM_CONFIG_USERCONFIG ||
      Object.entries(PNPM_ENVIRONMENT).some(
        ([name, value]) => environment[name] !== value,
      ))
  ) {
    throw new AgentWorkflowError(
      msg('writer.offlineConfig'),
      { code: 'INVALID_IMPLEMENTER_ENVIRONMENT', stage: 'preflight' },
    );
  }
  // The module builds the environment and argv; the core checks both
  // before the process starts.
  const env = providerEnvironment(
    adapter,
    'implementer',
    environment,
    guardBin,
    'implementer',
  );
  const outputSchema = codexSchema(selectedTaskMode);
  // Every provider resumes only a session ID that meets the core's rule
  // (isValidSessionId); for a module from a profile the argv check covers
  // that ID as well, the built-in providers pass it as an exempt value.
  const builtin = isBuiltinProvider(adapter);
  if (sessionId !== undefined && !isValidSessionId(sessionId)) {
    throw new AgentWorkflowError(msg('writer.sessionId'), {
      code: 'INVALID_AGENT_OUTPUT',
      stage: 'implementer',
    });
  }
  const command = providerArgs(
    adapter,
    'implementer',
    {
      taskMode: selectedTaskMode,
      model: selectedCodexModel,
      effort: selectedSolEffort,
      repositoryRoot,
      schemaPath,
      outputPath,
      outputSchema,
      sessionId,
    },
    [
      selectedCodexModel,
      repositoryRoot,
      schemaPath,
      outputPath,
      JSON.stringify(outputSchema),
      ...(builtin ? [sessionId] : []),
    ],
    'implementer',
  );
  await runSandboxCheck({
    runner,
    adapter,
    taskMode: selectedTaskMode,
    repositoryRoot,
    tempRoot,
    env,
    round,
  });
  const activity = createCodexActivityParser(onActivity);
  let result;
  try {
    result = await runWithUsage(adapter.implementer, onUsage, () => requiredRun(
      runner,
      adapter.program,
      command,
      {
        cwd: repositoryRoot,
        env,
        input: codexPrompt({
          task,
          round,
          findings,
          taskMode: selectedTaskMode,
          codexModel: selectedCodexModel,
          guidance,
          npm: npmPath !== undefined,
          proofFindings,
        }),
        timeoutMs,
        stage: 'implementer',
        onActivityChunk: activity.push,
        exactStdoutLimitBytes: MAX_AGENT_STRUCTURED_BYTES,
        streamOutput: verbose,
        liveOutput: verbose,
        // Best effort: processes left in the CLI's group, and those of other
        // groups the process watch saw, do not outlive it (a survivor or an
        // unreadable process table is IMPLEMENTER_PROCESS_SURVIVED); one that
        // escaped between two readings can (known limit, the checks after the gates detect its
        // later Git changes up to the final report).
        ...(implementerStateChecks(adapter).gitDirectoryWritable
          ? { killProcessGroupOnExit: true }
          : {}),
      },
      msg('writer.roundFailed'),
    ));
  } catch (error) {
    await saveJson(outputPath, { status: 'PROCESS_FAILED' }).catch(() => {});
    throw error;
  } finally {
    activity.end();
  }
  // An adapter with output() returns the result on stdout; codex writes the
  // output file.
  const rawReport = adapter.implementer.output
    ? implementerStdoutReport(adapter.implementer.output(result.stdout))
    : await readFile(outputPath, 'utf8').catch(() => '');
  if (!rawReport.trim()) {
    throw new AgentWorkflowError(msg('writer.noResult'), {
      code: 'INVALID_AGENT_OUTPUT',
      stage: 'implementer',
    });
  }
  await saveJson(outputPath, { status: 'RECEIVED_PENDING_VALIDATION' });
  const report = validateCodexReport(
    parseJson(rawReport.trim(), msg('label.writerResult'), 'implementer'),
    findings,
    selectedTaskMode,
  );
  if (selectedTaskMode === 'analysis') {
    const boundedReport = { ...report };
    delete boundedReport.fullAnalysis;
    await saveJson(outputPath, {
      ...boundedReport,
      analysisArtifact: { status: 'VALIDATED_PENDING_WRITE' },
    });
  } else {
    await saveJson(outputPath, report);
  }
  // A session ID meets isValidSessionId, for every provider. A resumed round
  // of a provider that declares resumeKeepsSessionId, and of every module
  // from a profile, must report the session it resumed.
  const resolvedSession =
    sessionId ?? adapter.implementer.sessionId(result.stdout);
  if (
    !isValidSessionId(resolvedSession) ||
    (sessionId &&
      (adapter.implementer.resumeKeepsSessionId ||
        !isBuiltinProvider(adapter)) &&
      adapter.implementer.sessionId(result.stdout) !== sessionId)
  ) {
    throw new AgentWorkflowError(msg('writer.sessionId'), {
      code: 'INVALID_AGENT_OUTPUT',
      stage: 'implementer',
    });
  }
  return {
    report,
    sessionId: resolvedSession,
    stdout: saveableLog(result.stdout),
    stderr: saveableLog(result.stderr),
    ...(adapter.implementer.permissionDenials
      ? {
          permissionDenials: reportPermissionDenials(
            adapter.implementer.permissionDenials(result.stdout),
          ),
        }
      : {}),
  };
}

async function runClaudeReview({
  runner,
  task,
  snapshot,
  taskMode = DEFAULT_TASK_MODE,
  model = REVIEW_PROFILES.critical[0].model,
  effort = REVIEW_PROFILES.critical[0].effort,
  provider = DEFAULT_REVIEWER.provider,
  // A provider module from the profile (runClaudeReviewWithPolicy passes it
  // only for providers that are not built in).
  providerModule,
  // A review lane of the profile ({ id, focus }); checked again here because
  // its focus goes into the prompt.
  lane,
  // The context package of a lane with paths (implementation mode only).
  lanePackage,
  // The reviewer's project guidance of the profile's prompts
  // (implementation mode only); checked again because it goes into the
  // prompt.
  guidance,
  timeoutMs,
  verbose = false,
  // ringi ci review: the reviewer's credentials (validReviewerCredentials),
  // added to its allowlisted environment.
  credentials,
  onUsage = () => {},
}) {
  const selectedTaskMode = resolveTaskMode(taskMode);
  if (
    (lane !== undefined &&
      !(
        isPlainObject(lane) &&
        typeof lane.id === 'string' &&
        REVIEW_LANE_ID.test(lane.id) &&
        isReviewLaneFocus(lane.focus)
      )) ||
    (lanePackage !== undefined &&
      (lane === undefined ||
        selectedTaskMode !== 'implementation' ||
        !isReviewLanePackage(lanePackage, lane.id))) ||
    (guidance !== undefined &&
      (!isPromptGuidance(guidance) || selectedTaskMode !== 'implementation'))
  ) {
    throw new AgentWorkflowError(msg('profile.invalid'), {
      code: 'INVALID_CONFIGURATION',
      stage: 'reviewer',
    });
  }
  // Only a validated reviewer module named by provider is accepted; anything
  // else is INVALID_CONFIGURATION (roleProvider of no section).
  const adapter =
    providerModule === undefined
      ? roleProvider({ provider }, 'reviewer')
      : isValidatedProviderModule(providerModule) &&
          providerModule.id === provider &&
          providerModule.roles.includes('reviewer')
        ? providerModule
        : roleProvider(undefined, 'reviewer');
  assertProviderTaskMode(adapter, 'reviewer', selectedTaskMode);
  // The profile validated the model; checked again because the argv check
  // below does not inspect it.
  if (!isProviderModel(adapter, model)) {
    throw new AgentWorkflowError(
      msg('reviewer.invalidModel', {
        model: JSON.stringify(String(model)).slice(0, 140),
      }),
      { code: 'INVALID_CONFIGURATION', stage: 'reviewer' },
    );
  }
  // The module builds the argv and environment; the core checks both before
  // the process starts.
  const outputSchema = claudeSchema(selectedTaskMode);
  const args = providerArgs(
    adapter,
    'reviewer',
    { model, effort, outputSchema },
    [model, JSON.stringify(outputSchema)],
    'reviewer',
  );
  const result = await runWithUsage(adapter.reviewer, onUsage, () => safeRun(
    runner,
    adapter.program,
    args,
    {
      cwd: snapshot.root,
      env: providerEnvironment(
        adapter,
        'reviewer',
        {
          ...reviewerEnvironment(adapter.program),
          ...(credentials === undefined
            ? {}
            : validReviewerCredentials(credentials)),
        },
        undefined,
        'reviewer',
      ),
      input: reviewerPrompt({
        task,
        taskMode: selectedTaskMode,
        snapshot,
        lane,
        lanePackage,
        guidance,
      }),
      timeoutMs,
      stage: 'reviewer',
      exactStdoutLimitBytes: MAX_AGENT_STRUCTURED_BYTES,
      streamOutput: verbose,
      liveOutput: verbose,
    },
    msg('reviewer.reviewFailed'),
  ));
  if (result.code !== 0) {
    throw new AgentWorkflowError(`${msg('reviewer.reviewFailed')}.`, {
      code: 'REVIEWER_PROCESS_FAILED',
      stage: 'reviewer',
      diagnostic: result,
    });
  }
  return {
    review: parseClaudeOutput(
      result.stdout,
      {
        taskMode: selectedTaskMode,
        expectedConfirmation: snapshot.expectedConfirmation,
        analysisHeadings: snapshot.analysisHeadings,
      },
      adapter,
    ),
    stdout: saveableLog(result.stdout),
    stderr: saveableLog(result.stderr),
  };
}

// profile: review profile name; reviewer: resolved reviewer section of the
// runner profile. Each attempt also receives the reviewer provider.
async function runClaudeReviewWithPolicy({
  profile,
  reviewer = DEFAULT_REVIEWER,
  reviewAttempt = runClaudeReview,
  beforeAttempt = async () => {},
  afterAttempt = async () => {},
  onAttemptStart = () => {},
  onAttemptEnd = () => {},
  ...options
}) {
  const policy = resolveReviewProfile(profile, reviewer);
  const adapter = roleProvider(reviewer, 'reviewer');
  // Built-in providers are found by name, as before; a module from the
  // profile goes with each attempt.
  const attemptProvider = isBuiltinProvider(adapter)
    ? {}
    : { providerModule: adapter };
  const execution = {
    profile: policy.profile,
    fallbackAllowed: policy.fallbackAllowed,
    attempts: [],
    completed: null,
    fallbackUsed: false,
    fallbackReason: null,
    attemptCount: 0,
  };

  for (let index = 0; index < policy.attempts.length; index += 1) {
    const requested = policy.attempts[index];
    const attemptNumber = index + 1;
    const attempt = {
      attempt: attemptNumber,
      requestedModel: requested.model,
      requestedEffort: requested.effort,
      status: 'STARTED',
    };
    try {
      await beforeAttempt({ ...attempt });
    } catch (error) {
      const failure = asWorkflowError(
        error,
        'INTEGRITY_CHECK_FAILED',
        'reviewer',
      );
      failure.reviewerExecution = execution;
      throw failure;
    }
    execution.attempts.push(attempt);
    execution.attemptCount = execution.attempts.length;
    if (index > 0) execution.fallbackUsed = true;
    onAttemptStart({ ...attempt });
    let result;
    let failure;
    try {
      result = await reviewAttempt({
        ...options,
        model: requested.model,
        effort: requested.effort,
        provider: reviewer.provider,
        ...attemptProvider,
        onUsage: (usage) => {
          attempt.usage = usage;
        },
      });
    } catch (error) {
      failure = asWorkflowError(error, 'REVIEW_FAILED', 'reviewer');
    }
    try {
      await afterAttempt({ ...attempt });
    } catch (integrityError) {
      failure = failure
        ? appendIntegrityViolation(failure, integrityError)
        : asWorkflowError(
            integrityError,
            'INTEGRITY_CHECK_FAILED',
            'reviewer',
          );
    }

    if (!failure) {
      attempt.status = 'COMPLETED';
      execution.completed = {
        model: requested.model,
        effort: requested.effort,
      };
      onAttemptEnd({ ...attempt });
      return { ...result, execution };
    }

    const fallbackReason =
      policy.fallbackAllowed && index === 0 && policy.attempts.length === 2
        ? classifyClaudeFallbackReason(failure, adapter)
        : undefined;
    attempt.status = fallbackReason ? 'FALLBACK_ELIGIBLE' : 'FAILED';
    attempt.failureCode = fallbackReason ?? failure.code;
    onAttemptEnd({ ...attempt });
    if (fallbackReason) {
      execution.fallbackReason = fallbackReason;
      continue;
    }
    failure.reviewerExecution = execution;
    throw failure;
  }

  const error = new AgentWorkflowError(
    msg('reviewer.fallbackFailed'),
    { code: 'REVIEWER_FALLBACK_FAILED', stage: 'reviewer' },
  );
  error.reviewerExecution = execution;
  throw error;
}

// agents of the dry-run plan: the implementer and reviewer CLI versions and
// planned attempts.
async function environmentReport({
  runner,
  cwd,
  reviewProfile,
  implementerModel,
  implementerEffort,
  independentReviewRequired = true,
  // false for review only: the implementer's CLI is neither required nor
  // probed (version null).
  implementerRequired = true,
  implementer = DEFAULT_IMPLEMENTER,
  reviewer = DEFAULT_REVIEWER,
  platform = process.platform,
}) {
  const version = async (adapter) => {
    const result = await requiredRun(
      runner,
      adapter.program,
      [...adapter.versionArgs],
      { cwd, stage: 'preflight', timeoutMs: 15_000 },
      msg('preflight.versionUnreadable', {
        command: [adapter.program, ...adapter.versionArgs].join(' '),
      }),
    );
    return result.stdout.trim() || result.stderr.trim();
  };
  // The module may refuse a host where it cannot keep its guarantees. Any
  // result other than undefined, or an exception, refuses the host. The
  // reviewer's preflight is optional and has its own stop code.
  const assertPreflight = (adapter, role, hostVersion) => {
    const preflight = adapter[role].preflight;
    if (typeof preflight !== 'function') return;
    let refusal;
    try {
      refusal = preflight({ version: hostVersion, platform });
    } catch {
      refusal = 'PREFLIGHT_ERROR';
    }
    if (refusal === undefined) return;
    const reviewerRole = role === 'reviewer';
    throw new AgentWorkflowError(
      refusal === 'UNSUPPORTED_VERSION'
        ? msg(
            reviewerRole
              ? 'preflight.reviewerUnsupportedVersion'
              : 'preflight.unsupportedVersion',
            {
              program: adapter.program,
              version: redactSensitive(hostVersion).slice(0, 80),
            },
          )
        : refusal === 'UNSUPPORTED_PLATFORM'
          ? msg(
              reviewerRole
                ? 'preflight.reviewerUnsupportedPlatform'
                : 'preflight.unsupportedPlatform',
              { platform, program: adapter.program },
            )
          : msg(reviewerRole ? 'preflight.reviewerRefused' : 'preflight.refused', {
              id: adapter.id,
            }),
      {
        code: reviewerRole
          ? 'REVIEWER_PREFLIGHT_FAILED'
          : 'IMPLEMENTER_PREFLIGHT_FAILED',
        stage: 'preflight',
      },
    );
  };
  // A version outside the role's probedVersions only adds UNPROBED_VERSION to
  // the role's warnings; it never refuses the host.
  const versionWarnings = (adapter, role, hostVersion) =>
    isProbedVersion(adapter[role], hostVersion)
      ? {}
      : { warnings: ['UNPROBED_VERSION'] };
  let codex = null;
  let implementerWarnings = {};
  if (implementerRequired) {
    const writer = roleProvider(implementer, 'implementer');
    codex = await version(writer);
    assertPreflight(writer, 'implementer', codex);
    implementerWarnings = versionWarnings(writer, 'implementer', codex);
  }
  let claude = null;
  let reviewerWarnings = {};
  if (independentReviewRequired) {
    const review = roleProvider(reviewer, 'reviewer');
    claude = await version(review);
    assertPreflight(review, 'reviewer', claude);
    reviewerWarnings = versionWarnings(review, 'reviewer', claude);
  }
  const policy = resolveReviewProfile(reviewProfile, reviewer);
  const plannedAttempts = (
    independentReviewRequired ? policy.attempts : []
  ).map(({ model, effort }) => ({
    model,
    effort,
  }));
  const fallbackAllowed = independentReviewRequired && policy.fallbackAllowed;
  return {
    ...(claude === null ? { independentReview: 'NOT_REQUIRED' } : {}),
    implementer: {
      provider: implementer.provider,
      version: codex,
      model: implementerModel,
      effort: implementerEffort,
      ...implementerWarnings,
    },
    reviewer: {
      provider: reviewer.provider,
      version: claude,
      profile: independentReviewRequired ? policy.profile : null,
      plannedAttemptCount: plannedAttempts.length,
      fallbackAllowed,
      plannedAttempts,
      ...reviewerWarnings,
    },
  };
}

// The implementer field of the report: the planned model and effort, the
// effective ones of the last completed attempt, and every attempt.
function buildImplementerAudit(provider, effort, runs, model) {
  const completed = [...runs]
    .reverse()
    .find(({ status }) => status === 'COMPLETED')?.completed;
  return {
    provider,
    model,
    effort,
    effectiveModel: completed?.model ?? null,
    effectiveEffort: completed?.effort ?? null,
    attemptCount: runs.length,
    runs,
  };
}

// The reviewer field of the report: the review audit (buildReviewAudit or
// skippedReviewAudit) with the provider; model and effort are the first
// planned attempt, attemptCount the attempts run.
function buildReviewerAudit(provider, review) {
  const {
    profile,
    effectiveModel,
    effectiveEffort,
    attemptCount,
    ...rest
  } = review;
  const [planned] = review.plannedAttempts ?? [];
  return {
    provider,
    profile: profile ?? null,
    model: planned?.model ?? null,
    effort: planned?.effort ?? null,
    effectiveModel: effectiveModel ?? null,
    effectiveEffort: effectiveEffort ?? null,
    attemptCount,
    ...rest,
  };
}

function latestResponseByFindingId(responses) {
  const values = new Map();
  for (const response of responses) {
    values.set(response.findingId, response);
  }
  return values;
}

// notReported: that of the last review of this run, null before the first one.
function buildFindingReport({
  history,
  responses,
  latest,
  pending,
  notReported = null,
}) {
  const unresolvedById = new Map(
    [...pending, ...latest]
      .filter(({ severity }) => UNRESOLVED_FINDING_SEVERITIES.has(severity))
      .map((finding) => [finding.findingId, finding]),
  );
  const latestResponses = latestResponseByFindingId(responses);
  const withFinding = ([findingId, response]) => ({
    findingId,
    finding: history.get(findingId),
    response,
  });
  const wrapFinding = (finding) => ({
    findingId: finding.findingId,
    finding,
    response: latestResponses.get(finding.findingId) ?? null,
  });
  const unresolved = [...unresolvedById.values()].map(wrapFinding);
  const categorizedIds = new Set(unresolved.map(({ findingId }) => findingId));
  const closedAfterConfirmed = [];
  const rejectedByImplementer = [];
  for (const entry of latestResponses) {
    const [findingId, response] = entry;
    if (categorizedIds.has(findingId)) continue;
    if (response.status === 'CONFIRMED') {
      closedAfterConfirmed.push(withFinding(entry));
      categorizedIds.add(findingId);
    } else if (response.status === 'REJECTED') {
      rejectedByImplementer.push(withFinding(entry));
      categorizedIds.add(findingId);
    } else {
      const finding = history.get(findingId);
      if (finding) {
        unresolved.push(wrapFinding(finding));
        categorizedIds.add(findingId);
      }
    }
  }
  return {
    closedAfterConfirmed,
    rejectedByImplementer,
    unresolved,
    notReported,
  };
}

function buildFindingPolicy(findings) {
  const threshold = Object.fromEntries(
    FINDING_SEVERITIES.map((severity) => [severity, 0]),
  );
  const unresolved = Object.fromEntries(
    FINDING_SEVERITIES.map((severity) => [severity, 0]),
  );
  for (const entry of findings.unresolved) {
    unresolved[entry.finding.severity] += 1;
  }
  return {
    name: 'ZERO_FINDINGS',
    threshold,
    unresolved,
    satisfied: FINDING_SEVERITIES.every(
      (severity) => unresolved[severity] === threshold[severity],
    ),
  };
}

function buildFindingState(options) {
  const findings = buildFindingReport(options);
  return {
    findings,
    findingPolicy: buildFindingPolicy(findings),
  };
}

function buildReviewAudit(profile, runs, reviewer = DEFAULT_REVIEWER) {
  const policy =
    typeof profile === 'string' && Object.hasOwn(reviewer.profiles, profile)
      ? resolveReviewProfile(profile, reviewer)
      : { attempts: [], fallbackAllowed: false };
  const completed = runs.at(-1)?.completed;
  return {
    profile,
    plannedAttempts: policy.attempts.map(({ model, effort }) => ({
      model,
      effort,
    })),
    plannedAttemptCount: policy.attempts.length,
    fallbackAllowed: policy.fallbackAllowed,
    attemptCount: runs.reduce(
      (total, execution) => total + execution.attemptCount,
      0,
    ),
    fallbackUsed: runs.some((execution) => execution.fallbackUsed),
    fallbackReasons: [
      ...new Set(
        runs.map((execution) => execution.fallbackReason).filter(Boolean),
      ),
    ],
    effectiveModel: completed?.model ?? null,
    effectiveEffort: completed?.effort ?? null,
    runs,
  };
}

// Project profile of the ringi command: ringi.config.mjs at the root of the
// repository, the only place it is read from. The profile is code the
// runner executes, in a repository the writer edits, so it is loaded once,
// before the first round, and the SHA-256 of every module of its graph is
// recorded; runAgentReviewLoop compares them again (PROFILE_MODIFIED).
// Module hooks keep the graph closed and fingerprinted:
// - a profile module imports Node.js built-ins or relative paths ('./',
//   '../') only; package names, subpath imports ('#'), absolute paths, URLs,
//   queries and fragments are refused;
// - require (createRequire) of anything but a built-in is refused;
// - the path an import names must be the path Node.js resolves, and the
//   file must have that exact name on disk (native realpath), so a symbolic
//   link or another letter case is refused;
// - a module is an ES module or JSON file inside the repository, or a
//   module of the running runner installation (runner code, loaded once like
//   the runner itself, not fingerprinted); anything else is refused;
// - no other file inside the repository is loaded as a module, during the
//   load or after it, whoever imports or requires it (only the runner
//   installation is exempt);
// - Node.js evaluates exactly the bytes that were hashed (the load hook reads
//   the file once and returns those bytes);
// - a refused or failed import while the profile loads fails the load, also
//   when the profile catches the error (an optional import of a file the
//   writer could create later is refused);
// - each load tags its URLs with its own query, so no module of an earlier
//   load is reused, and after the load the profile's modules may import
//   built-ins only: a lazy import of a file the writer changed is refused.
// Not covered: files a profile reads by other means than import or require
// (fs, child_process, vm) and code it starts in a Worker thread, which does
// not run these hooks.
const PROJECT_PROFILE_FILE = 'ringi.config.mjs';
const MAX_PROJECT_PROFILE_MODULES = 64;
const MAX_PROJECT_PROFILE_BYTES = 4 * 1024 * 1024;
const PROJECT_PROFILE_FORMATS = new Set(['module', 'json']);
const PROJECT_PROFILES = new WeakMap();
// Tagged URLs of every load in this process: the hooks of one load pass
// the modules of another load of the same repository on.
const PROJECT_PROFILE_MODULE_URLS = new Set();
const RUNNER_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function sha256Hex(content) {
  return createHash('sha256').update(content).digest('hex');
}

// The runner's own files: every module of the import graph of
// bin/ringi.mjs and scripts/agent-review-loop.mjs in the runner
// installation (an entry point that does not exist is skipped, the graph
// must reach this module). A runner installed inside the repository it works on (for
// example node_modules/ringi-gate) is a file the writer can change, so the
// SHA-256 of each module is recorded when this module loads, and
// runAgentReviewLoop compares them again at the profile's check points
// (RUNNER_MODIFIED). A file that is not a regular file, is reached through
// a symbolic link or another letter case, or cannot be read fails the
// fingerprint. Only static import and export declarations with a relative
// path or a Node.js built-in are followed; any other specifier fails it. A
// change made before the runner started is not detected (the fingerprint
// starts from the files as they are).
const RUNNER_ENTRY_POINTS = ['bin/ringi.mjs', 'scripts/agent-review-loop.mjs'];
const RUNNER_LIBRARY = 'scripts/agent-review-loop-lib.mjs';
const MAX_RUNNER_FILES = 128;
const MAX_RUNNER_BYTES = 16 * 1024 * 1024;
const RUNNER_IMPORT_PATTERN =
  /^(?:import|export)\s+(?:[^'";=(]*?\s+from\s+)?['"]([^'"\n]+)['"]/gmu;
const RUNNER_FINGERPRINTS = new WeakMap();

// lstat before open: a FIFO, device or socket is refused without opening
// it; O_NONBLOCK keeps an open of one swapped in meanwhile from blocking.
function readRunnerFileSync(absolute) {
  if (!lstatSync(absolute).isFile()) throw new Error('not a regular file');
  if (realpathSync.native(absolute) !== absolute)
    throw new Error('another name on disk');
  const descriptor = openSync(
    absolute,
    fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK,
  );
  try {
    if (!fstatSync(descriptor).isFile()) throw new Error('not a regular file');
    return readFileSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}

function readRunnerFingerprint(runnerRoot = RUNNER_ROOT) {
  const root = realpathSync.native(runnerRoot);
  const files = new Map();
  // An entry point that does not exist is skipped (a copy of scripts/ only,
  // the earlier way to use the runner); the graph must still reach this
  // module.
  const pending = RUNNER_ENTRY_POINTS.filter(
    (path) => lstatSync(join(root, ...path.split('/')), { throwIfNoEntry: false }) !== undefined,
  );
  let totalBytes = 0;
  while (pending.length > 0) {
    const path = pending.shift();
    if (files.has(path)) continue;
    if (files.size >= MAX_RUNNER_FILES)
      throw new Error(`more than ${MAX_RUNNER_FILES} runner modules`);
    const absolute = join(root, ...path.split('/'));
    let bytes;
    try {
      bytes = readRunnerFileSync(absolute);
    } catch (error) {
      throw new Error(
        `${path} is not a readable regular file with exactly this name (${error instanceof Error ? error.message : String(error)})`,
      );
    }
    totalBytes += bytes.length;
    if (totalBytes > MAX_RUNNER_BYTES)
      throw new Error(`the runner modules exceed ${MAX_RUNNER_BYTES} bytes`);
    files.set(path, { path, absolute, sha256: sha256Hex(bytes) });
    for (const [, specifier] of bytes
      .toString('utf8')
      .matchAll(RUNNER_IMPORT_PATTERN)) {
      if (nodeModule.isBuiltin(specifier)) continue;
      const target = posix.normalize(
        posix.join(posix.dirname(path), specifier),
      );
      if (
        !/^\.\.?\//.test(specifier) ||
        /[?#\\]/.test(specifier) ||
        target === '..' ||
        target.startsWith('../')
      ) {
        throw new Error(
          `${path} imports ${JSON.stringify(specifier)}, which is not a module of the runner installation`,
        );
      }
      pending.push(target);
    }
  }
  if (!files.has(RUNNER_LIBRARY))
    throw new Error(`no entry point of the runner imports ${RUNNER_LIBRARY}`);
  const sorted = [...files.values()].sort((left, right) =>
    left.path < right.path ? -1 : left.path > right.path ? 1 : 0,
  );
  const publicFiles = sorted.map(({ path, sha256 }) =>
    Object.freeze({ path, sha256 }),
  );
  const fingerprint = Object.freeze({
    sha256: sha256Hex(JSON.stringify(publicFiles)),
    files: Object.freeze(publicFiles),
  });
  RUNNER_FINGERPRINTS.set(fingerprint, sorted);
  return fingerprint;
}

// The fingerprint of this process's runner, taken when this module loads;
// failure: why it could not be taken (the run stops with RUNNER_MODIFIED).
const RUNNER_FINGERPRINT = (() => {
  try {
    return { fingerprint: readRunnerFingerprint() };
  } catch (error) {
    return {
      failure: error instanceof Error ? error.message : String(error),
    };
  }
})();

// Every runner module must still be the same regular file with the same
// SHA-256; a fingerprint that was not taken (or not by
// readRunnerFingerprint) fails the check.
function assertRunnerUnchanged(fingerprint, stage, failure = undefined) {
  const files = RUNNER_FINGERPRINTS.get(fingerprint);
  const stop = (message) =>
    new AgentWorkflowError(redactSensitive(message).slice(0, 1_000), {
      code: 'RUNNER_MODIFIED',
      stage,
      resume: msg('runner.modifiedResume'),
    });
  if (!files) {
    throw stop(
      msg('runner.unverifiable', {
        detail: failure ?? 'no fingerprint of the runner files',
      }),
    );
  }
  const changed = [];
  for (const file of files) {
    let unchanged = false;
    try {
      unchanged = sha256Hex(readRunnerFileSync(file.absolute)) === file.sha256;
    } catch {
      unchanged = false;
    }
    if (!unchanged) changed.push(file.path);
  }
  if (changed.length > 0) {
    throw stop(
      msg('runner.modified', {
        files: changed.map((path) => JSON.stringify(path)).join(', '),
      }),
    );
  }
}

export async function loadProjectProfile({ repositoryRoot }) {
  const invalid = (message) =>
    new AgentWorkflowError(redactSensitive(message).slice(0, 1_000), {
      code: 'INVALID_CONFIGURATION',
      stage: 'preflight',
    });
  if (typeof nodeModule.registerHooks !== 'function') {
    throw invalid(
      `Loading ${PROJECT_PROFILE_FILE} requires module.registerHooks (Node.js 24 or newer).`,
    );
  }
  const root = await realpath(repositoryRoot);
  const runnerRoot = await realpath(RUNNER_ROOT);
  const entry = join(root, PROJECT_PROFILE_FILE);
  const metadata = await lstat(entry).catch((error) => {
    if (error?.code === 'ENOENT') return undefined;
    throw error;
  });
  if (!metadata) {
    throw invalid(
      `${PROJECT_PROFILE_FILE} not found at the repository root. Run \`ringi init\` to create it.`,
    );
  }
  if (!metadata.isFile()) {
    throw invalid(
      `${PROJECT_PROFILE_FILE} must be a regular file, not a symbolic link or a directory.`,
    );
  }
  if ((await realpath(entry)) !== entry) {
    throw invalid(
      `The profile file must be named exactly ${PROJECT_PROFILE_FILE} (letter case).`,
    );
  }
  const loadId = randomBytes(8).toString('hex');
  const tag = (url) => `${url}?ringi-profile=${loadId}`;
  const entryUrl = tag(pathToFileURL(entry).href);
  const label = (url) =>
    relative(root, fileURLToPath(url)).split(sep).join('/');
  // graph: URLs of the profile's modules inside the repository, graphPaths:
  // their paths; modules: those already loaded, with their path and
  // SHA-256; failures: refusals and failed imports while the profile loads.
  const graph = new Set([entryUrl]);
  const graphPaths = new Set([entry]);
  PROJECT_PROFILE_MODULE_URLS.add(entryUrl);
  const modules = new Map();
  const failures = [];
  let sealed = false;
  let totalBytes = 0;
  const refuse = (message) => {
    const error = invalid(message);
    if (!sealed) failures.push(error);
    return error;
  };
  // A file inside the repository that is not a module of the runner
  // installation (a checkout of ringi-gate inside the repository is runner
  // code, as before).
  const repositoryFile = (url) => {
    if (typeof url !== 'string' || !url.startsWith('file:')) return false;
    const path = fileURLToPath(url);
    return (
      (path === root || pathIsInside(root, path)) &&
      !pathIsInside(runnerRoot, path)
    );
  };
  nodeModule.registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === entryUrl) {
        const result = nextResolve(specifier, context);
        if (!result.url.startsWith('file:') || fileURLToPath(result.url) !== entry)
          throw invalid(`${PROJECT_PROFILE_FILE} resolves to another file.`);
        return { ...result, url: entryUrl };
      }
      const parent = context.parentURL;
      if (!parent || !graph.has(parent)) {
        // A require from a profile module whose URL lost its tag.
        if (
          typeof parent === 'string' &&
          parent.startsWith('file:') &&
          !PROJECT_PROFILE_MODULE_URLS.has(parent) &&
          graphPaths.has(fileURLToPath(parent)) &&
          !nodeModule.isBuiltin(specifier)
        ) {
          throw refuse(
            `${label(parent)} requires ${JSON.stringify(specifier)}; profile modules load other modules with import only.`,
          );
        }
        return nextResolve(specifier, context);
      }
      if (nodeModule.isBuiltin(specifier)) return nextResolve(specifier, context);
      const importer = label(parent);
      if (sealed) {
        throw invalid(
          `${importer} imports ${JSON.stringify(specifier)} after ${PROJECT_PROFILE_FILE} was loaded; profile modules are loaded once, before the run.`,
        );
      }
      if (context.conditions?.includes('require')) {
        throw refuse(
          `${importer} requires ${JSON.stringify(specifier)}; profile modules load other modules with import only.`,
        );
      }
      if (!/^\.\.?\//.test(specifier) || /[?#\\]/.test(specifier)) {
        throw refuse(
          `${importer} imports ${JSON.stringify(specifier)}; profile modules may import Node.js built-ins and relative paths ('./', '../') only.`,
        );
      }
      const expected = fileURLToPath(new URL(specifier, parent));
      let result;
      try {
        result = nextResolve(specifier, context);
      } catch (error) {
        refuse(
          `${importer} imports ${JSON.stringify(specifier)}, which cannot be resolved; every import of a profile module must resolve, also one the profile catches.`,
        );
        throw error;
      }
      if (
        !result.url.startsWith('file:') ||
        fileURLToPath(result.url) !== expected
      ) {
        throw refuse(
          `${importer} imports ${JSON.stringify(specifier)}, which resolves to another path (symbolic link or letter case); symbolic links are refused.`,
        );
      }
      if (pathIsInside(root, expected)) {
        const url = tag(pathToFileURL(expected).href);
        graph.add(url);
        graphPaths.add(expected);
        PROJECT_PROFILE_MODULE_URLS.add(url);
        return { ...result, url };
      }
      if (pathIsInside(runnerRoot, expected)) return result;
      throw refuse(
        `${importer} imports ${JSON.stringify(specifier)} from outside the repository; only the repository and the runner installation are allowed.`,
      );
    },
    load(url, context, nextLoad) {
      if (!graph.has(url)) {
        // Another file of the repository, loaded by any other means
        // (require with another base, an earlier load's hooks): refused.
        if (repositoryFile(url) && !PROJECT_PROFILE_MODULE_URLS.has(url)) {
          throw refuse(
            `${label(url)} is loaded as a module but is not an import of ${PROJECT_PROFILE_FILE}; files of the repository are loaded only as fingerprinted profile modules.`,
          );
        }
        return nextLoad(url, context);
      }
      if (modules.has(url)) return nextLoad(url, context);
      const path = label(url);
      if (sealed) throw invalid(`${path} was loaded after ${PROJECT_PROFILE_FILE}.`);
      if (modules.size >= MAX_PROJECT_PROFILE_MODULES) {
        throw refuse(
          `${PROJECT_PROFILE_FILE} imports more than ${MAX_PROJECT_PROFILE_MODULES} modules.`,
        );
      }
      const absolute = fileURLToPath(url);
      let bytes;
      try {
        // lstat before open: a FIFO, device or socket is refused without
        // opening it; O_NONBLOCK keeps an open of one swapped in meanwhile
        // from blocking, and fstat refuses it.
        if (!lstatSync(absolute).isFile()) throw new Error('not a regular file');
        if (realpathSync.native(absolute) !== absolute)
          throw new Error('another name on disk');
        const descriptor = openSync(
          absolute,
          fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK,
        );
        try {
          if (!fstatSync(descriptor).isFile())
            throw new Error('not a regular file');
          bytes = readFileSync(descriptor);
        } finally {
          closeSync(descriptor);
        }
      } catch {
        throw refuse(
          `${path} is not a readable regular file with exactly this name (symbolic links and another letter case are refused).`,
        );
      }
      totalBytes += bytes.length;
      if (totalBytes > MAX_PROJECT_PROFILE_BYTES) {
        throw refuse(
          `The modules of ${PROJECT_PROFILE_FILE} exceed ${MAX_PROJECT_PROFILE_BYTES} bytes.`,
        );
      }
      // nextLoad only determines the format (it opens the file again,
      // without O_NONBLOCK: a FIFO swapped in after the read above would
      // block it); the bytes that run are those read and hashed above.
      let result;
      try {
        result = nextLoad(url, context);
      } catch (error) {
        // For example an unknown file extension: fails the load, also when
        // the profile catches the error.
        refuse(`${path} cannot be loaded as a module.`);
        throw error;
      }
      if (!PROJECT_PROFILE_FORMATS.has(result.format)) {
        throw refuse(`${path} must be an ES module or a JSON file.`);
      }
      modules.set(url, { path, absolute, sha256: sha256Hex(bytes) });
      return { format: result.format, source: bytes };
    },
  });
  let namespace;
  try {
    namespace = await import(entryUrl);
  } catch (error) {
    if (failures.length > 0) throw failures[0];
    if (error instanceof AgentWorkflowError) throw error;
    throw invalid(
      `${PROJECT_PROFILE_FILE} could not be loaded: ${error instanceof Error ? error.message : String(error)}`,
    );
  } finally {
    sealed = true;
  }
  if (failures.length > 0) throw failures[0];
  if (!modules.has(entryUrl)) {
    throw invalid(`${PROJECT_PROFILE_FILE} could not be fingerprinted.`);
  }
  const hasProfile = Object.hasOwn(namespace, 'PROFILE');
  const hasDefault = Object.hasOwn(namespace, 'default');
  if (!hasProfile && !hasDefault) {
    throw invalid(
      `${PROJECT_PROFILE_FILE} must export PROFILE or a default export.`,
    );
  }
  if (hasProfile && hasDefault && namespace.PROFILE !== namespace.default) {
    throw invalid(
      `${PROJECT_PROFILE_FILE} exports PROFILE and a different default export.`,
    );
  }
  const profile = hasProfile ? namespace.PROFILE : namespace.default;
  // The same validation as every other profile.
  resolveRunnerProfile(profile);
  const files = [...modules.values()].sort((left, right) =>
    left.path < right.path ? -1 : left.path > right.path ? 1 : 0,
  );
  const publicFiles = files.map(({ path, sha256 }) =>
    Object.freeze({ path, sha256 }),
  );
  const projectProfile = Object.freeze({
    path: PROJECT_PROFILE_FILE,
    sha256: sha256Hex(JSON.stringify(publicFiles)),
    files: Object.freeze(publicFiles),
  });
  PROJECT_PROFILES.set(projectProfile, { root, profile, files });
  return Object.freeze({ profile, projectProfile });
}

// Every fingerprinted module of the project profile must still be the same
// regular file, reached without symbolic links, with the same SHA-256. lstat
// before open: anything but a regular file (a FIFO, device, socket) counts
// as changed without being opened; O_NONBLOCK keeps an open of one swapped
// in meanwhile from blocking.
async function assertProjectProfileUnchanged(projectProfile, stage) {
  if (projectProfile === undefined) return;
  const changed = [];
  for (const file of PROJECT_PROFILES.get(projectProfile).files) {
    let unchanged = false;
    try {
      if (
        (await lstat(file.absolute)).isFile() &&
        (await realpath(file.absolute)) === file.absolute
      ) {
        const handle = await open(
          file.absolute,
          fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK,
        );
        try {
          unchanged =
            (await handle.stat()).isFile() &&
            sha256Hex(await handle.readFile()) === file.sha256;
        } finally {
          await handle.close();
        }
      }
    } catch {
      unchanged = false;
    }
    if (!unchanged) changed.push(file.path);
  }
  if (changed.length > 0) {
    throw new AgentWorkflowError(
      `The project profile changed during the run: ${changed.map((path) => JSON.stringify(path)).join(', ')}. It was loaded once, before the first round; the change was not used.`,
      {
        code: 'PROFILE_MODIFIED',
        stage,
        resume:
          'Inspect and revert the change to the profile, check the working tree, and run the task again.',
      },
    );
  }
}

// The files of the project profile whose bytes on disk are not the blob
// committed in HEAD: the profile runs as it is on disk, so a change there,
// also one a writer left behind, runs with the next load. git status is not
// used, because it trusts index flags, core.fsmonitor and .gitattributes
// conversions. The runner hashes the bytes itself (blob header, object
// format of the repository, no filters) and compares the id with the blob
// of HEAD:<path> (git ls-tree) and with the index entry (git ls-files -s
// -v). Changed, missing from HEAD or the index, flagged skip-worktree or
// assume-unchanged, or not a regular file (mode 100644 or 100755): listed.
// With a sha256 (a loaded module), the bytes must also be those it was
// loaded with. The git commands only read the object database and the
// index: no fsmonitor, no replace refs, no lazy fetch, no index refresh,
// literal pathspecs; they run no hook, filter or textconv. lstat before
// open: anything but a regular file is listed without being opened;
// O_NONBLOCK keeps an open of one swapped in meanwhile from blocking.
// ringi doctor and ringi run stop on them (PROFILE_UNCOMMITTED); the report
// of a run lists them.
async function readUncommittedProjectProfileFiles({
  runner,
  cwd,
  projectProfile,
  stage = 'preflight',
}) {
  const paths = projectProfile.files.map(({ path }) => path);
  const git = (args, label, exactStdoutLimitBytes) =>
    requiredGitRun(
      runner,
      ['-c', 'core.fsmonitor=false', ...args],
      {
        cwd,
        env: {
          ...process.env,
          GIT_OPTIONAL_LOCKS: '0',
          GIT_NO_REPLACE_OBJECTS: '1',
          GIT_NO_LAZY_FETCH: '1',
          GIT_LITERAL_PATHSPECS: '1',
        },
        stage,
        exactStdoutLimitBytes,
      },
      `${label} of ${PROJECT_PROFILE_FILE}`,
    );
  const unexpected = (message) =>
    new AgentWorkflowError(`${message} of ${PROJECT_PROFILE_FILE}.`, {
      code: 'PROCESS_FAILED',
      stage,
    });
  const format = (
    await git(['rev-parse', '--show-object-format'], 'Cannot read the object format')
  ).stdout.trim();
  if (format !== 'sha1' && format !== 'sha256') {
    throw unexpected('Unknown object format of the repository');
  }
  const entries = (stdout, pattern) => {
    const found = new Map();
    for (const entry of stdout.split('\0').filter(Boolean)) {
      const match = pattern.exec(entry);
      if (!match) throw unexpected('Unexpected git output for the files');
      const { path, ...fields } = match.groups;
      // A path listed twice (an unmerged entry) is never accepted.
      found.set(path, found.has(path) ? null : fields);
    }
    return found;
  };
  const head = entries(
    (
      await git(
        ['ls-tree', '-r', '-z', '--full-tree', 'HEAD', '--', ...paths],
        'Cannot read HEAD',
        MAX_GIT_PATH_LIST_BYTES,
      )
    ).stdout,
    /^(?<mode>\d{6}) (?<type>\w+) (?<oid>[0-9a-f]+)\t(?<path>.+)$/s,
  );
  const index = entries(
    (
      await git(
        ['ls-files', '-s', '-v', '-z', '--', ...paths],
        'Cannot read the Git index',
        MAX_GIT_PATH_LIST_BYTES,
      )
    ).stdout,
    /^(?<tag>.) (?<mode>\d{6}) (?<oid>[0-9a-f]+) (?<stage>\d)\t(?<path>.+)$/s,
  );
  const regular = (mode) => mode === '100644' || mode === '100755';
  const uncommitted = [];
  for (const { path, sha256 } of projectProfile.files) {
    let committed = false;
    try {
      const absolute = join(cwd, path);
      const inHead = head.get(path);
      const inIndex = index.get(path);
      if (
        inHead?.type === 'blob' &&
        regular(inHead.mode) &&
        inIndex?.tag === 'H' &&
        inIndex.stage === '0' &&
        regular(inIndex.mode) &&
        inIndex.oid === inHead.oid &&
        (await lstat(absolute)).isFile()
      ) {
        const handle = await open(
          absolute,
          fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK,
        );
        try {
          if ((await handle.stat()).isFile()) {
            const bytes = await handle.readFile();
            const oid = createHash(format)
              .update(`blob ${bytes.length}\0`)
              .update(bytes)
              .digest('hex');
            committed =
              oid === inHead.oid &&
              (sha256 === undefined || sha256Hex(bytes) === sha256);
          }
        } finally {
          await handle.close();
        }
      }
    } catch {
      committed = false;
    }
    if (!committed) uncommitted.push(path);
  }
  return uncommitted;
}

// Report field of a loaded project profile; committed and uncommitted: the
// Git status of its files at the start of the run.
function projectProfileAudit(projectProfile, uncommitted) {
  return {
    path: projectProfile.path,
    sha256: projectProfile.sha256,
    files: projectProfile.files.map(({ path, sha256 }) => ({ path, sha256 })),
    committed: uncommitted.length === 0,
    uncommitted: [...uncommitted],
  };
}

// Signed checkpoints (options checkpoint and resume). The run directory is
// in the repository, where the writer may change it, so a checkpoint is
// accepted only with a valid HMAC (SHA-256) signature made with a key from
// the user's state directory, outside the repository. The signature detects
// a checkpoint changed without the key; code that runs as the user (the
// writer, the gates) can read the key. A checkpoint therefore only sets the
// round and the findings to continue with: the gates and the review always
// run again, so no checkpoint content can approve a run.
const CHECKPOINT_FORMAT = 'ringi-checkpoint';
const CHECKPOINT_VERSION = 1;
const CHECKPOINT_FILE = 'checkpoint.json';
const CHECKPOINT_KEY_FILE = 'checkpoint.key';
const CHECKPOINT_STOPPED_DIRECTORY = 'stopped';
const CHECKPOINT_KEY_BYTES = 32;
const MAX_CHECKPOINT_BYTES = 32 * 1024 * 1024;
const CHECKPOINT_PHASES = new Set(['implementer', 'checks', 'review']);
// The only stops after which a run may be resumed: a failed or interrupted
// gate, a process that failed or timed out, and an agent's output that could
// not be used. Every other code, including codes added later, is not
// resumable, and neither is a stop that carries integrity violations.
export const RESUMABLE_STOP_CODES = Object.freeze([
  'CHECK_FAILED',
  'TIMEOUT',
  'INTERRUPTED',
  'PROCESS_ERROR',
  'PROCESS_FAILED',
  'REVIEWER_PROCESS_FAILED',
  'REVIEWER_FALLBACK_FAILED',
  'OUTPUT_LIMIT_EXCEEDED',
  'INVALID_AGENT_OUTPUT',
]);
const RESUMABLE_STOP_CODE_SET = new Set(RESUMABLE_STOP_CODES);

export function isResumableStop(error) {
  return (
    RESUMABLE_STOP_CODE_SET.has(error?.code) &&
    !(error?.integrityViolations?.length > 0)
  );
}

// $XDG_STATE_HOME/ringi, or ~/.local/state/ringi; only absolute paths.
export function resolveCheckpointStateDirectory(environment = process.env) {
  const stateHome = environment.XDG_STATE_HOME;
  if (typeof stateHome === 'string' && isAbsolute(stateHome))
    return join(stateHome, 'ringi');
  const home = environment.HOME;
  if (typeof home === 'string' && isAbsolute(home))
    return join(home, '.local', 'state', 'ringi');
  return undefined;
}

function checkpointStop(
  key,
  params = {},
  code = 'INTEGRITY_CHECK_FAILED',
  stage = 'preflight',
) {
  return new AgentWorkflowError(msg(key, params), { code, stage });
}

function ownedByCurrentUser(metadata) {
  return (
    typeof process.getuid !== 'function' || metadata.uid === process.getuid()
  );
}

// The key's directory: a directory of the current user that no one else may
// read or enter (no group or other bits), never a symbolic link.
async function assertPrivateStateDirectory(directory, stage) {
  let metadata;
  try {
    metadata = await lstat(directory);
  } catch (error) {
    throw checkpointStop(
      error?.code === 'ENOENT'
        ? 'checkpoint.keyMissing'
        : 'checkpoint.stateDirectoryUnsafe',
      {},
      undefined,
      stage,
    );
  }
  if (
    !metadata.isDirectory() ||
    (metadata.mode & 0o077) !== 0 ||
    !ownedByCurrentUser(metadata)
  ) {
    throw checkpointStop('checkpoint.stateDirectoryUnsafe', {}, undefined, stage);
  }
}

// Created once, atomically: a new key is linked in place and never replaces
// an existing one.
async function createCheckpointKey(directory, stage) {
  const keyPath = join(directory, CHECKPOINT_KEY_FILE);
  if (await lstat(keyPath).catch(() => undefined)) return;
  const temporaryPath = join(
    directory,
    `.${CHECKPOINT_KEY_FILE}.${randomBytes(8).toString('hex')}.tmp`,
  );
  let handle;
  try {
    handle = await open(temporaryPath, 'wx', 0o600);
    await handle.writeFile(randomBytes(CHECKPOINT_KEY_BYTES));
    await handle.sync();
    await handle.close();
    handle = undefined;
    await link(temporaryPath, keyPath).catch((error) => {
      if (error?.code !== 'EEXIST') throw error;
    });
  } catch (error) {
    throw checkpointStop(
      'checkpoint.keyWriteFailed',
      { detail: error?.code ?? 'unknown' },
      undefined,
      stage,
    );
  } finally {
    await handle?.close().catch(() => {});
    await unlink(temporaryPath).catch(() => {});
  }
}

async function readCheckpointKey(directory, stage) {
  let handle;
  try {
    handle = await open(
      join(directory, CHECKPOINT_KEY_FILE),
      fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW,
    );
  } catch (error) {
    throw checkpointStop(
      error?.code === 'ENOENT' ? 'checkpoint.keyMissing' : 'checkpoint.keyUnsafe',
      {},
      undefined,
      stage,
    );
  }
  try {
    const metadata = await handle.stat();
    if (
      !metadata.isFile() ||
      (metadata.mode & 0o077) !== 0 ||
      !ownedByCurrentUser(metadata) ||
      metadata.size !== CHECKPOINT_KEY_BYTES
    ) {
      throw checkpointStop('checkpoint.keyUnsafe', {}, undefined, stage);
    }
    const key = await handle.readFile();
    if (key.length !== CHECKPOINT_KEY_BYTES)
      throw checkpointStop('checkpoint.keyUnsafe', {}, undefined, stage);
    return key;
  } finally {
    await handle.close().catch(() => {});
  }
}

// create: a run with checkpoints makes the key when there is none; a
// resumed run only reads it (without the key nothing can be verified).
async function openCheckpointKey({ stateDirectory, create, stage }) {
  if (!stateDirectory) {
    throw checkpointStop(
      'checkpoint.noStateDirectory',
      {},
      'INVALID_CONFIGURATION',
      stage,
    );
  }
  if (create) {
    try {
      await mkdir(stateDirectory, { recursive: true, mode: 0o700 });
    } catch (error) {
      throw checkpointStop(
        'checkpoint.keyWriteFailed',
        { detail: error?.code ?? 'unknown' },
        undefined,
        stage,
      );
    }
  }
  await assertPrivateStateDirectory(stateDirectory, stage);
  if (create) await createCheckpointKey(stateDirectory, stage);
  return readCheckpointKey(stateDirectory, stage);
}

// The ledger's key: the checkpoint key when it already exists, with the
// same checks as openCheckpointKey; never created, and nothing is written.
// unavailable: why there is no key ('no-state-directory', 'no-key' or
// 'key-unsafe'); without a key the ledger has no mac.
async function readExistingCheckpointKey(stateDirectory) {
  if (!stateDirectory) return { key: null, unavailable: 'no-state-directory' };
  for (const path of [stateDirectory, join(stateDirectory, CHECKPOINT_KEY_FILE)]) {
    const missing = await lstat(path).then(
      () => false,
      (error) => error?.code === 'ENOENT',
    );
    if (missing) return { key: null, unavailable: 'no-key' };
  }
  try {
    await assertPrivateStateDirectory(stateDirectory, 'preflight');
    return { key: await readCheckpointKey(stateDirectory, 'preflight'), unavailable: null };
  } catch {
    return { key: null, unavailable: 'key-unsafe' };
  }
}

export function isRunId(value) {
  return typeof value === 'string' && RUN_ID_PATTERN.test(value);
}

// ringi verify: the ledger of a run in the repository against itself, the
// key (when it exists; it is only read) and the run's report.
export async function verifyRunLedger({ repositoryRoot, runId, stateDirectory }) {
  const { key, unavailable } = await readExistingCheckpointKey(stateDirectory);
  const result = await verifyRunLedgerFiles({
    runsDirectory: join(repositoryRoot, STATE_DIRECTORY, 'runs'),
    stateDirectoryName: STATE_DIRECTORY,
    runId,
    key,
  });
  return { ...result, key: unavailable ?? 'present' };
}

function signCheckpoint(key, payload) {
  return createHmac('sha256', key).update(payload).digest();
}

// The signed payload is the exact JSON text; each string is redacted
// before signing, so the file stays valid JSON.
async function writeCheckpointFile({ runDirectory, key, payload, stage }) {
  const text = redactedJson(payload);
  const content = `${JSON.stringify(
    {
      format: CHECKPOINT_FORMAT,
      version: CHECKPOINT_VERSION,
      payload: text,
      signature: signCheckpoint(key, text).toString('hex'),
    },
    null,
    2,
  )}\n`;
  const temporaryPath = join(
    runDirectory,
    `.${CHECKPOINT_FILE}.${randomBytes(8).toString('hex')}.tmp`,
  );
  let handle;
  try {
    handle = await open(temporaryPath, 'wx', 0o600);
    await handle.writeFile(content);
    await handle.sync();
    await handle.close();
    handle = undefined;
    await rename(temporaryPath, join(runDirectory, CHECKPOINT_FILE));
  } catch (error) {
    await handle?.close().catch(() => {});
    await unlink(temporaryPath).catch(() => {});
    throw checkpointStop(
      'checkpoint.writeFailed',
      { detail: error?.code ?? 'unknown' },
      undefined,
      stage,
    );
  }
}

function isCheckpointLineage(value, runId) {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.length <= 64 &&
    value.every((item) => typeof item === 'string' && RUN_ID_PATTERN.test(item)) &&
    value.at(-1) === runId
  );
}

// Only a checkpoint with a valid signature of this key, for this run id,
// is trusted; anything else stops before any agent starts.
async function readCheckpointFile({ runDirectory, key, runId, stage }) {
  const structure = () =>
    checkpointStop('checkpoint.structure', { runId }, undefined, stage);
  let handle;
  try {
    handle = await open(
      join(runDirectory, CHECKPOINT_FILE),
      fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW,
    );
  } catch (error) {
    if (error?.code === 'ENOENT') {
      throw checkpointStop(
        'checkpoint.missing',
        { runId },
        'INVALID_CONFIGURATION',
        stage,
      );
    }
    throw structure();
  }
  let text;
  try {
    const metadata = await handle.stat();
    if (!metadata.isFile() || metadata.size > MAX_CHECKPOINT_BYTES)
      throw structure();
    text = await handle.readFile('utf8');
  } finally {
    await handle.close().catch(() => {});
  }
  let envelope;
  try {
    envelope = JSON.parse(text);
  } catch {
    throw structure();
  }
  if (
    !isPlainObject(envelope) ||
    Object.keys(envelope).length !== 4 ||
    envelope.format !== CHECKPOINT_FORMAT ||
    envelope.version !== CHECKPOINT_VERSION ||
    typeof envelope.payload !== 'string' ||
    typeof envelope.signature !== 'string' ||
    !/^[0-9a-f]{64}$/.test(envelope.signature)
  ) {
    throw structure();
  }
  if (
    !timingSafeEqual(
      Buffer.from(envelope.signature, 'hex'),
      signCheckpoint(key, envelope.payload),
    )
  ) {
    throw checkpointStop('checkpoint.signature', { runId }, undefined, stage);
  }
  let payload;
  try {
    payload = JSON.parse(envelope.payload);
  } catch {
    throw structure();
  }
  if (
    !isPlainObject(payload) ||
    payload.version !== CHECKPOINT_VERSION ||
    payload.runId !== runId ||
    !isCheckpointLineage(payload.lineage, runId) ||
    !CHECKPOINT_PHASES.has(payload.phase) ||
    !Number.isSafeInteger(payload.round) ||
    payload.round < 1
  ) {
    throw structure();
  }
  return payload;
}

// The findings of a checkpoint have the shape the runner stores: reviewed
// findings with an id, the writer's valid responses and identity pairs.
function isCheckpointFindings(findings) {
  const isList = (value, isItem) => Array.isArray(value) && value.every(isItem);
  const isFinding = (finding) =>
    isPlainObject(finding) &&
    FINDING_SEVERITIES.includes(finding.severity) &&
    typeof finding.findingId === 'string' &&
    new RegExp(`^${FINDING_ID_PREFIX}[0-9a-f]{24}$`).test(finding.findingId) &&
    ['file', 'anchor', 'category', 'location', 'impact', 'recommendation'].every(
      (field) => typeof finding[field] === 'string',
    );
  const isResponse = (response) => {
    try {
      validateFindingResponse(response);
      return true;
    } catch {
      return false;
    }
  };
  return (
    isPlainObject(findings) &&
    isList(findings.history, isFinding) &&
    isList(findings.latest, isFinding) &&
    isList(findings.pending, isFinding) &&
    isList(findings.responses, isResponse) &&
    isList(
      findings.identities,
      (pair) =>
        Array.isArray(pair) && pair.length === 2 && typeof pair[0] === 'string',
    )
  );
}

// After a stop that is not resumable, a marker per run of the lineage in
// the state directory: an older signed checkpoint of the same run restored
// from a copy is refused too.
async function revokeCheckpointRuns({ stateDirectory, runIds }) {
  const directory = join(stateDirectory, CHECKPOINT_STOPPED_DIRECTORY);
  await mkdir(directory, { mode: 0o700 }).catch((error) => {
    if (error?.code !== 'EEXIST') throw error;
  });
  await assertPrivateStateDirectory(directory, 'workflow');
  for (const runId of runIds) {
    const handle = await open(join(directory, runId), 'wx', 0o600).catch(
      (error) => {
        if (error?.code === 'EEXIST') return undefined;
        throw error;
      },
    );
    await handle?.close();
  }
}

// The first revoked run of the lineage; an unreadable marker counts as one.
async function revokedCheckpointRun(stateDirectory, runIds) {
  for (const runId of runIds) {
    const revoked = await lstat(
      join(stateDirectory, CHECKPOINT_STOPPED_DIRECTORY, runId),
    ).then(
      () => true,
      (error) => error?.code !== 'ENOENT',
    );
    if (revoked) return runId;
  }
  return undefined;
}

// Functions (provider modules) by their source text, so the hash is the
// same for the same profile in every process.
function checkpointHash(value) {
  try {
    return sha256Hex(
      JSON.stringify(value, (_, item) => {
        if (typeof item === 'function') return `function ${item.toString()}`;
        if (item instanceof Set || item instanceof Map) return [...item];
        if (typeof item === 'bigint' || typeof item === 'symbol')
          return String(item);
        return item;
      }),
    );
  } catch {
    throw checkpointStop(
      'checkpoint.profileUnhashable',
      {},
      'INVALID_CONFIGURATION',
    );
  }
}

// The correction of a round in its checkpoint, with the files as they were
// reviewed: they are no longer in the working tree. Hexadecimal, because
// redaction would change the text of a file.
const MAX_CHECKPOINT_CORRECTION_BYTES = 8 * 1024 * 1024;
function saveCorrection(correction) {
  if (!correction) return null;
  const bytes = correction.reviewed.reduce((sum, { size = 0 }) => sum + size, 0);
  if (bytes > MAX_CHECKPOINT_CORRECTION_BYTES)
    throw new AgentWorkflowError(msg('proof.tooLarge'), {
      code: 'SNAPSHOT_TOO_LARGE',
      stage: 'post-implementer',
    });
  return Buffer.from(
    JSON.stringify({
      ...correction,
      reviewed: correction.reviewed.map((entry) =>
        entry.content ? { ...entry, content: entry.content.toString('base64') } : entry,
      ),
    }),
  ).toString('hex');
}

// Throws when the checkpoint has no such field: the proof is never skipped.
function restoreCorrection(saved) {
  if (saved === null) return undefined;
  const correction = JSON.parse(Buffer.from(saved, 'hex').toString('utf8'));
  return {
    ...correction,
    reviewed: correction.reviewed.map((entry) =>
      typeof entry.content === 'string'
        ? { ...entry, content: Buffer.from(entry.content, 'base64') }
        : entry,
    ),
  };
}

async function readCheckpointTreeState({ runner, cwd, stage, manifest }) {
  return {
    manifest:
      manifest ?? (await readRepositoryManifest({ runner, cwd, stage })).hash,
    diff: sha256Hex(await fullDiff({ runner, cwd, stage })),
  };
}

// Every message of the run is in the locale of its profile.
// Library options removed in 2.0 and their replacements.
const REMOVED_LIBRARY_OPTIONS = {
  codexModel: 'implementerModel',
  solEffort: 'implementerEffort',
};

export function runAgentReviewLoop(options) {
  return withLocale(profileLocale(options?.profile), () =>
    runWorkflow(options),
  );
}

async function runWorkflow(options) {
  for (const [option, replacement] of Object.entries(
    REMOVED_LIBRARY_OPTIONS,
  )) {
    if (options && Object.hasOwn(options, option)) {
      throw new AgentWorkflowError(
        msg('cli.optionRemoved', { option, replacement }),
        { code: 'INVALID_CONFIGURATION', stage: 'preflight' },
      );
    }
  }
  const {
    runner: processRunner,
    output = { write() {} },
    repositoryRoot,
    invocationCwd = repositoryRoot,
    taskPath,
    profile,
    // The record of a profile from ringi.config.mjs (loadProjectProfile);
    // without it nothing below changes.
    projectProfile,
    // The runner's own files (readRunnerFingerprint): by default this
    // process's runner, fingerprinted when the module loaded.
    runnerFingerprint = RUNNER_FINGERPRINT.fingerprint,
    taskMode = DEFAULT_TASK_MODE,
    // Without these options the profile's implementer and reviewer apply.
    reviewProfile,
    implementerModel: requestedModel,
    implementerEffort: requestedEffort,
    // Review only: no writer; the uncommitted changes relative to HEAD at
    // the start are the candidate of a single review round.
    reviewOnly = false,
    // ringi ci review only (see docs/ci.md#threat-model): the gates are the
    // git checks of the task alone and no package manager is started, since
    // the candidate is a pull request whose code must not run next to the
    // reviewer's secret; and the
    // reviewer's credentials, { NAME: value }, added to the reviewer's
    // environment and to no other process. Without them nothing changes.
    gitGatesOnly = false,
    reviewerCredentials,
    // Signed checkpoints after every phase (checkpoint), or the run id of a
    // checkpointed run to continue (resume, which checkpoints too). The
    // signing key is in stateDirectory: by default resolved from
    // XDG_STATE_HOME or HOME (resolveCheckpointStateDirectory). Without
    // these options nothing below changes and nothing is written there.
    checkpoint: checkpointRequested = false,
    resume,
    stateDirectory,
    dryRun = false,
    maxRounds = MAX_ROUNDS,
    codexTimeoutMs = 45 * 60_000,
    claudeTimeoutMs = 30 * 60_000,
    createSnapshot = createReviewSnapshot,
    codexRound = runCodexRound,
    claudeReview = runClaudeReview,
    now = () => new Date(),
    randomId,
    sourceEnvironment = process.env,
    cleanup = cleanupOwnedTemp,
    prepareCheckEnvironment = createCheckEnvironment,
    verbose = false,
    onEvent = () => {},
    monotonicNow = () => Number(process.hrtime.bigint()) / 1_000_000,
  } = options;
  // Replaced by withCoreGitIndex for implementers that may write in .git.
  let runner = processRunner;
  const coreGitIndex = {};
  let selectedProfile;
  // gitGatesOnly: the git checks of a list of check names, in its order.
  const gitChecksOnly = (names) =>
    gitGatesOnly
      ? names.filter((name) => selectedProfile.checks[name]?.program === 'git')
      : names;
  const reviewerCredentialOptions =
    reviewerCredentials === undefined
      ? {}
      : { credentials: validReviewerCredentials(reviewerCredentials) };
  let runDirectory;
  let tempRoot;
  let report;
  let workflowError;
  let verifiedInputMetadata;
  let lastDiagnosticLog;
  const diagnosticLogs = [];
  const findingHistory = new Map();
  const responseHistory = [];
  const rounds = [];
  const reviewRuns = [];
  // With review lanes: one entry per lane and review round
  // (report.reviewer.lanes).
  const reviewLaneAudits = [];
  const solRuns = [];
  const analysisArtifacts = [];
  const publicAnalysisArtifacts = () =>
    analysisArtifacts.map((artifact) => {
      const publicArtifact = { ...artifact };
      delete publicArtifact.absolutePath;
      delete publicArtifact.headings;
      return publicArtifact;
    });
  let selectedCodexModel = null;
  let selectedSolEffort = null;
  let selectedTaskMode = null;
  let quality;
  // Routing of the run (a profile with routing, implementation mode): set
  // in the preflight, raised after a round by the strictest matching
  // escalation (never lowered); report field routing.
  let routing;
  const routingReport = () => ({
    class: routing.class,
    rule: routing.rule,
    escalatedBy: routing.escalatedBy && { ...routing.escalatedBy },
    applied: {
      ...routing.applied,
      reviewLanes: routing.applied.reviewLanes && [...routing.applied.reviewLanes],
      addChecks: [...routing.applied.addChecks],
    },
    overriddenBy: [...routing.overriddenBy],
    reason: routing.reason,
    ...(routing.checkpointDifferences
      ? { checkpointDifferences: [...routing.checkpointDifferences] }
      : {}),
  });
  const routingFields = () => (routing ? { routing: routingReport() } : {});
  // The roles' warnings from the preflight's version check (UNPROBED_VERSION).
  let agentVersionWarnings;
  // Until the profile is resolved, the core defaults describe the roles.
  const roles = () => ({
    implementer: selectedProfile?.implementer ?? DEFAULT_IMPLEMENTER,
    reviewer: selectedProfile?.reviewer ?? DEFAULT_REVIEWER,
  });
  const reviewAudit = (profile) =>
    quality?.independentReviewRequired === false
      ? skippedReviewAudit(quality)
      : buildReviewAudit(profile, reviewRuns, roles().reviewer);
  // INVALID_REVIEW_PROFILE_NAME is reserved, so it never names a profile.
  const reportReviewProfile = () => {
    const { reviewer } = roles();
    const name = routing
      ? routing.reviewProfile
      : reviewProfile === undefined
        ? reviewer.defaultProfile
        : reviewProfile;
    return typeof name === 'string' && Object.hasOwn(reviewer.profiles, name)
      ? name
      : INVALID_REVIEW_PROFILE_NAME;
  };
  // report.implementer and report.reviewer.
  const roleAudits = (review) => {
    const { implementer, reviewer } = roles();
    // Same provider in both roles: weaker independence, reported, not
    // blocked. The review still runs in a new session.
    const sameProvider =
      implementer.provider === reviewer.provider &&
      quality?.independentReviewRequired !== false;
    // UNPROBED_VERSION from the preflight's version check, once it ran.
    const reviewerWarnings = [
      ...(sameProvider ? ['SAME_PROVIDER_REVIEW'] : []),
      ...(agentVersionWarnings?.reviewer ?? []),
    ];
    const implementerWarnings = agentVersionWarnings?.implementer ?? [];
    return {
      implementer: {
        ...buildImplementerAudit(
          implementer.provider,
          selectedSolEffort,
          solRuns,
          selectedCodexModel,
        ),
        ...(implementerWarnings.length > 0 ? { warnings: implementerWarnings } : {}),
        ...(reviewOnly ? { status: 'NOT_RUN' } : {}),
      },
      reviewer: {
        ...buildReviewerAudit(reviewer.provider, review),
        ...(reviewerWarnings.length > 0 ? { warnings: reviewerWarnings } : {}),
        ...(reviewLaneAudits.length > 0
          ? { lanes: reviewLaneAudits.map((entry) => ({ ...entry })) }
          : {}),
      },
    };
  };
  // The role fields of a round carry each agent's output and execution once.
  // null: the writer did not run (review only), no review ran (output), or
  // the review ran in lanes (execution; each lane's is in reviewLanes).
  const roundRoles = ({
    implementerOutput = null,
    implementerExecution = null,
    reviewerOutput = null,
    reviewerExecution = null,
  }) => {
    const { implementer, reviewer } = roles();
    return {
      implementer: {
        provider: implementer.provider,
        output: implementerOutput,
        execution: implementerExecution,
      },
      reviewer: {
        provider: reviewer.provider,
        output: reviewerOutput,
        execution: reviewerExecution,
      },
    };
  };
  // Project profile (ringi.config.mjs): its report field, once the record
  // is verified; a change of the profile is the primary stop code and any
  // other failure of the same check point is kept as an integrity violation.
  let projectProfileReport;
  const projectProfileFields = () =>
    projectProfileReport ? { projectProfile: projectProfileReport } : {};
  // Project guidance (a profile with prompts): set in the preflight once the
  // task's class is known. The guidance each role's prompts get in this run
  // (none in the analysis mode, for the implementer with review only, for
  // the reviewer of a class without review); report field promptGuidance
  // and the ledger's fingerprints event carry only its SHA-256.
  let promptGuidance;
  const promptGuidanceReport = () => ({
    implementer: promptGuidanceHash(promptGuidance.implementer),
    reviewer: promptGuidanceHash(promptGuidance.reviewer),
  });
  const promptGuidanceFields = () =>
    promptGuidance ? { promptGuidance: promptGuidanceReport() } : {};
  const reviewerGuidanceOptions = () =>
    promptGuidance?.reviewer === undefined
      ? {}
      : { guidance: promptGuidance.reviewer };
  // The runner's own files, checked at the same points as the profile once
  // the first check passed (report field runner); their change is the
  // primary stop code, before a change of the profile.
  let runnerReport;
  const runnerFields = () => (runnerReport ? { runner: runnerReport } : {});
  // An npm project (readNpmProject), and the npm its run uses (report field
  // npm: { required, version }); undefined in a pnpm project.
  let npmProject;
  let npmReport;
  const npmFields = () => (npmReport ? { npm: { ...npmReport } } : {});
  // One entry per correction round that needed a regression proof.
  const regressionProofs = [];
  const regressionProofFields = () =>
    regressionProofs.length > 0 ? { regressionProof: regressionProofs } : {};
  // Report field usage, once a gate or an agent ran: the wall time of the gates
  // and of the review, and what the agent CLIs say about their cost and tokens,
  // of every attempt of this run (not of a run that it continues). For
  // information only: nothing below reads it to decide anything.
  const spent = { gates: null, review: null };
  const timed = async (part, action) => {
    const started = monotonicNow();
    try {
      return await action();
    } finally {
      spent[part] = (spent[part] ?? 0) + monotonicNow() - started;
    }
  };
  const usageFields = () => {
    const implementer = sumAttempts(solRuns);
    const reviewer = sumAttempts(reviewRuns.flatMap(({ attempts }) => attempts));
    if (Object.values(spent).every((value) => value === null) && implementer.attempts === 0)
      return {};
    const duration = (part) => ({
      durationMs: spent[part] === null ? null : Math.max(0, Math.round(spent[part])),
    });
    return {
      usage: {
        gates: duration('gates'),
        review: duration('review'),
        implementer,
        reviewer,
        total: addUsage(implementer, reviewer),
      },
    };
  };
  const runnerViolationFirst = (error, stage) => {
    if (!runnerReport || error?.code === 'RUNNER_MODIFIED') return error;
    try {
      assertRunnerUnchanged(runnerFingerprint, stage);
      return error;
    } catch (runnerError) {
      return appendIntegrityViolation(runnerError, error);
    }
  };
  const profileViolationFirst = async (error, stage) => {
    if (projectProfile === undefined) return runnerViolationFirst(error, stage);
    try {
      await assertProjectProfileUnchanged(projectProfile, stage);
      return runnerViolationFirst(error, stage);
    } catch (profileError) {
      return runnerViolationFirst(
        appendIntegrityViolation(profileError, error),
        stage,
      );
    }
  };
  const assertFingerprintsUnchanged = async (stage) => {
    try {
      await assertProjectProfileUnchanged(projectProfile, stage);
    } catch (error) {
      throw runnerViolationFirst(error, stage);
    }
    assertRunnerUnchanged(runnerFingerprint, stage);
  };
  const assertProjectProfileAfter = async (stage, assertion) => {
    try {
      await assertion();
    } catch (error) {
      throw await profileViolationFirst(error, stage);
    }
    await assertFingerprintsUnchanged(stage);
  };
  // Report field runMode: only a review-only run has it.
  const runModeFields = () => (reviewOnly ? { runMode: 'review-only' } : {});
  const checkpointing = checkpointRequested === true || resume !== undefined;
  // Set once the checkpoint key is open: its directory, the run's lineage
  // (the run ids it continues, then its own) and the last saved payload.
  let checkpointContext;
  let resumedFrom;
  // The comparison of the Git directory with the baseline of the last round
  // (withImplementerStateViolation), and the failures that it has already seen.
  let compareImplementerState = async (failure) => failure;
  const comparedFailures = new WeakSet();
  const checkpointReport = (stop) => {
    if (!checkpointContext) return undefined;
    const last = checkpointContext.last;
    return {
      path: last
        ? join(STATE_DIRECTORY, 'runs', runId, CHECKPOINT_FILE)
        : null,
      signature: 'hmac-sha256',
      phase: last?.phase ?? null,
      round: last?.round ?? null,
      ...(stop ? { resumable: Boolean(last) && stop.resumable } : {}),
    };
  };
  // Report fields resumedFrom and checkpoint: only runs with checkpoints.
  const checkpointFields = (stop) => ({
    ...(resumedFrom ? { resumedFrom } : {}),
    ...(checkpointContext ? { checkpoint: checkpointReport(stop) } : {}),
  });
  // The evidence ledger of the run (agent-review-ledger.mjs), from the
  // creation of the run directory on. It documents the run; the runner
  // never reads it back to decide anything.
  let ledger;
  const ledgerFields = () =>
    ledger
      ? {
          ledger: {
            path: ledgerPath(STATE_DIRECTORY, runId),
            events: ledger.events,
            headHash: ledger.headHash,
          },
        }
      : {};
  // An event that cannot be written stops the run with
  // INTEGRITY_CHECK_FAILED, like a checkpoint that cannot be written: the
  // run's evidence would be incomplete. The code is not resumable.
  const record = async (type, data, stage) => {
    if (!ledger) return;
    try {
      await ledger.append(type, data);
    } catch (error) {
      throw new AgentWorkflowError(
        msg('ledger.writeFailed', { detail: error?.code ?? 'unknown' }),
        { code: 'INTEGRITY_CHECK_FAILED', stage },
      );
    }
  };
  // A review-only run has a single round: findings are not corrected.
  const roundLimit = reviewOnly ? 1 : maxRounds;
  let pendingFindings = [];
  let latestFindings = [];
  let latestNotReported = null;
  const runId = createRunId(now(), randomId);
  const startedAt = now().toISOString();
  const workflowStartedAt = monotonicNow();
  const reportPath = join(STATE_DIRECTORY, 'runs', runId, 'report.json');
  const emit = (event) => {
    try {
      onEvent(event);
    } catch {
      // Błąd prezentacji nie zmienia wyniku workflow.
    }
  };

  emit({
    type: 'stage:start',
    id: 'preflight',
    badge: 'PREFLIGHT',
    label: msg('stage.preflight'),
  });

  try {
    assertRunnerUnchanged(
      runnerFingerprint,
      'preflight',
      runnerFingerprint === RUNNER_FINGERPRINT.fingerprint
        ? RUNNER_FINGERPRINT.failure
        : undefined,
    );
    runnerReport = runnerFingerprint;
    selectedProfile = resolveRunnerProfile(profile);
    const { implementer, reviewer } = selectedProfile;
    if (
      projectProfile !== undefined &&
      PROJECT_PROFILES.get(projectProfile)?.profile !== profile
    ) {
      throw new AgentWorkflowError(
        `The ${PROJECT_PROFILE_FILE} record does not belong to this profile.`,
        { code: 'INVALID_CONFIGURATION', stage: 'preflight' },
      );
    }
    if (
      !Number.isInteger(maxRounds) ||
      maxRounds < 1 ||
      maxRounds > MAX_ROUNDS
    ) {
      throw new AgentWorkflowError(
        msg('config.maxRounds', { max: MAX_ROUNDS }),
        { code: 'INVALID_CONFIGURATION', stage: 'preflight' },
      );
    }
    if (checkpointing && (dryRun || reviewOnly)) {
      throw new AgentWorkflowError(msg('checkpoint.options'), {
        code: 'INVALID_CONFIGURATION',
        stage: 'preflight',
      });
    }
    if (
      resume !== undefined &&
      (typeof resume !== 'string' || !RUN_ID_PATTERN.test(resume))
    ) {
      throw new AgentWorkflowError(msg('checkpoint.runId'), {
        code: 'INVALID_CONFIGURATION',
        stage: 'preflight',
      });
    }
    // Options override the profile within its allowlists.
    selectedCodexModel = resolveCodexModel(
      requestedModel === undefined ? implementer.model : requestedModel,
    );
    selectedTaskMode = resolveTaskMode(taskMode);
    // The analysis candidate is the writer's artifact: without a writer
    // there is nothing to review.
    if (reviewOnly && selectedTaskMode !== 'implementation') {
      throw new AgentWorkflowError(msg('run.reviewOnlyTaskMode'), {
        code: 'INVALID_TASK_MODE',
        stage: 'preflight',
      });
    }
    if (checkpointing && selectedTaskMode !== 'implementation') {
      throw new AgentWorkflowError(msg('checkpoint.taskMode'), {
        code: 'INVALID_TASK_MODE',
        stage: 'preflight',
      });
    }
    selectedSolEffort = resolveSolEffort(
      requestedEffort === undefined ? implementer.effort : requestedEffort,
      implementer.allowedEfforts,
    );
    // Routing may replace the policy (applyRouting).
    let reviewPolicy = resolveReviewProfile(
      reviewProfile === undefined ? reviewer.defaultProfile : reviewProfile,
      reviewer,
    );
    // The provider modules of the roles: the task mode must be one they
    // serve, and the writer's model must pass the module's rule too (for
    // codex and claude it is the core rule above). Review only starts no
    // writer, so the implementer's checks do not apply.
    const implementerAdapter = roleProvider(implementer, 'implementer');
    if (!reviewOnly && !isProviderModel(implementerAdapter, selectedCodexModel)) {
      throw new AgentWorkflowError(
        msg('config.modelUnsupported', {
          model: JSON.stringify(selectedCodexModel),
          provider: implementerAdapter.id,
        }),
        { code: 'INVALID_IMPLEMENTER_MODEL', stage: 'preflight' },
      );
    }
    if (!reviewOnly)
      assertProviderTaskMode(implementerAdapter, 'implementer', selectedTaskMode);
    assertProviderTaskMode(
      roleProvider(reviewer, 'reviewer'),
      'reviewer',
      selectedTaskMode,
    );
    // The role of the writer and reviewer events (actor, provider).
    const implementerActor = {
      actor: 'implementer',
      provider: implementer.provider,
    };
    const reviewerActor = { actor: 'reviewer', provider: reviewer.provider };
    // Review lanes of the profile (undefined: a single reviewer); routing
    // may keep a part of them (applyRouting).
    let { reviewLanes } = selectedProfile;
    const cwd = await resolveRepositoryRoot({
      runner,
      repositoryRoot,
      invocationCwd,
    });
    if (projectProfile !== undefined) {
      if (PROJECT_PROFILES.get(projectProfile).root !== cwd) {
        throw new AgentWorkflowError(
          `${PROJECT_PROFILE_FILE} was loaded from another repository.`,
          { code: 'INVALID_CONFIGURATION', stage: 'preflight' },
        );
      }
      projectProfileReport = projectProfileAudit(
        projectProfile,
        await readUncommittedProjectProfileFiles({
          runner,
          cwd,
          projectProfile,
        }),
      );
    }
    const branch = await readBranch(runner, cwd);
    if (WORKING_BRANCHES_BLOCKED.has(branch)) {
      throw new AgentWorkflowError(
        msg('git.protectedBranch', { branch }),
        { code: 'PROTECTED_BRANCH', stage: 'preflight' },
      );
    }
    const head = await readHead(runner, cwd);
    await assertNoStagedChanges(runner, cwd);
    if (!reviewOnly)
      await assertImplementerRepositoryLayout({
        runner,
        cwd,
        adapter: implementerAdapter,
      });
    if (
      !reviewOnly &&
      implementerStateChecks(implementerAdapter).gitDirectoryWritable
    ) {
      coreGitIndex.index = await createCoreGitIndex({
        runner,
        cwd,
        stage: 'preflight',
      });
      runner = withCoreGitIndex(runner, coreGitIndex);
    }
    const task = await loadTaskFile({
      repositoryRoot: cwd,
      taskPath,
      taskMode: selectedTaskMode,
      profile: selectedProfile,
    });
    if (gitGatesOnly) {
      if (!reviewOnly || selectedTaskMode !== 'implementation')
        throw new AgentWorkflowError(msg('profile.invalid'), {
          code: 'INVALID_CONFIGURATION',
          stage: 'preflight',
        });
      task.checks = gitChecksOnly(task.checks);
      if (task.checks.length === 0)
        throw new AgentWorkflowError(msg('profile.invalid'), {
          code: 'INVALID_CONFIGURATION',
          stage: 'preflight',
        });
    }
    quality = { ...task.quality, effectiveGates: [...task.checks] };
    if (reviewOnly) {
      // The review is the purpose of the run: a class without it is
      // refused, as is a working tree without a candidate.
      if (!quality.independentReviewRequired) {
        throw new AgentWorkflowError(
          msg('run.reviewOnlyClass', { taskClass: task.taskClass }),
          { code: 'INVALID_TASK_CLASS', stage: 'preflight' },
        );
      }
      const candidatePaths = await readCandidatePaths({
        runner,
        cwd,
        stage: 'preflight',
      });
      if (!candidatePaths.some((path) => path !== task.path)) {
        throw new AgentWorkflowError(msg('run.reviewOnlyNoChanges'), {
          code: 'INVALID_TASK',
          stage: 'preflight',
        });
      }
    }
    if (selectedProfile.prompts) {
      const guided = selectedTaskMode === 'implementation';
      promptGuidance = {
        implementer:
          guided && !reviewOnly
            ? selectedProfile.prompts.implementer?.guidance
            : undefined,
        reviewer:
          guided && quality.independentReviewRequired
            ? selectedProfile.prompts.reviewer?.guidance
            : undefined,
      };
    }
    if (quality.docs)
      await assertDocsCandidate({
        runner,
        cwd,
        stage: 'preflight',
        profile: selectedProfile,
        protectedPaths: projectProfileReport?.files.map(({ path }) => path),
      });
    // Routing (implementation mode): the class's rule over the profile's
    // defaults, the options over the rule. The implementer effort comes from
    // the class's rule only; an escalation (the candidate now or after a
    // writer round) sets the gates and the review, and only ever upwards.
    const routingRules =
      selectedTaskMode === 'implementation'
        ? selectedProfile.routing?.rules
        : undefined;
    const classRule =
      routingRules && Object.hasOwn(routingRules, task.taskClass)
        ? routingRules[task.taskClass]
        : undefined;
    const classChecks = [...task.checks];
    const applyRouting = (escalatedBy) => {
      const ruleName = escalatedBy?.to ?? (classRule ? task.taskClass : null);
      const rule = ruleName === null ? undefined : routingRules[ruleName];
      task.checks = gitChecksOnly([
        ...new Set([...classChecks, ...(rule?.addChecks ?? [])]),
      ]);
      quality = { ...quality, effectiveGates: [...task.checks] };
      if (reviewProfile === undefined)
        reviewPolicy = resolveReviewProfile(
          rule?.reviewProfile ?? reviewer.defaultProfile,
          reviewer,
        );
      if (selectedProfile.reviewLanes)
        reviewLanes =
          rule?.reviewLanes === undefined ||
          rule.reviewLanes === ROUTING_ALL_LANES
            ? selectedProfile.reviewLanes
            : selectedProfile.reviewLanes.filter(({ id }) =>
                rule.reviewLanes.includes(id),
              );
      const reviewed = quality.independentReviewRequired;
      routing = {
        class: task.taskClass,
        rule: ruleName,
        escalatedBy: escalatedBy ?? null,
        applied: {
          implementerEffort: reviewOnly ? null : selectedSolEffort,
          reviewProfile: reviewed ? reviewPolicy.profile : null,
          reviewLanes:
            reviewed && reviewLanes ? reviewLanes.map(({ id }) => id) : null,
          addChecks: [...(rule?.addChecks ?? [])],
        },
        // The options that replaced a value of the rule (lower or higher).
        overriddenBy: [
          ...(!reviewOnly &&
          requestedEffort !== undefined &&
          classRule?.implementerEffort !== undefined &&
          requestedEffort !== classRule.implementerEffort
            ? ['--implementer-effort']
            : []),
          ...(reviewed &&
          reviewProfile !== undefined &&
          rule?.reviewProfile !== undefined &&
          reviewProfile !== rule.reviewProfile
            ? ['--review-profile']
            : []),
        ],
        reason: rule?.reason ?? null,
        reviewProfile: reviewPolicy.profile,
        checkpointDifferences: routing?.checkpointDifferences,
      };
    };
    // Escalation: every escalate entry of the class's rule is checked
    // against the whole candidate (relative to HEAD). Of the matching
    // entries the strictest target wins (the first in list order among
    // equally strict ones), with the entry's first changed file in sorted
    // order. The routing only moves up: a target that is not stricter than
    // the one in effect changes nothing, and the targets' own entries are
    // never followed. Returns the new escalation, or null.
    const routingScale = {
      profiles: reviewer.profiles,
      defaultProfile: reviewer.defaultProfile,
      efforts: roleProvider(reviewer, 'reviewer').efforts,
      laneIds: selectedProfile.reviewLanes?.map(({ id }) => id),
    };
    const stricterRule = (from, to) =>
      routingNotLooser(routingScale, routingRules[from], routingRules[to]) &&
      !routingNotLooser(routingScale, routingRules[to], routingRules[from]);
    const routingEscalation = async (stage) => {
      if (!classRule?.escalate) return null;
      const paths = await readCandidatePaths({ runner, cwd, stage });
      let strictest = null;
      for (const { paths: escalationPaths, to } of classRule.escalate) {
        const path = paths.find((file) =>
          reviewLanePathsMatch(escalationPaths, file),
        );
        if (
          path !== undefined &&
          (strictest === null || stricterRule(strictest.to, to))
        )
          strictest = { path, to };
      }
      const current = routing.escalatedBy?.to;
      return strictest &&
        (current === undefined || stricterRule(current, strictest.to))
        ? strictest
        : null;
    };
    // The routing compared with a checkpoint (resume).
    const routingCheckpoint = () => {
      const { rule, escalatedBy, applied, overriddenBy } = routingReport();
      return { rule, escalatedBy, applied, overriddenBy };
    };
    if (routingRules) {
      if (classRule?.implementerEffort !== undefined && requestedEffort === undefined)
        selectedSolEffort = classRule.implementerEffort;
      applyRouting(null);
      const escalatedBy = await routingEscalation('preflight');
      if (escalatedBy) applyRouting(escalatedBy);
    }
    await assertRequiredGates({
      runner,
      cwd,
      stage: 'preflight',
      task,
      profile: selectedProfile,
    });
    emit({
      type: 'metadata',
      branch,
      runId,
      reportPath,
      taskMode: selectedTaskMode,
      ...runModeFields(),
      quality,
      taskClass: task.taskClass,
      effectiveGates: task.checks,
      implementer: {
        provider: implementer.provider,
        model: selectedCodexModel,
        effort: selectedSolEffort,
      },
      reviewer: {
        provider: reviewer.provider,
        profile: quality.independentReviewRequired
          ? reviewPolicy.profile
          : null,
        attempts: quality.independentReviewRequired
          ? reviewPolicy.attempts
          : [],
        fallbackAllowed:
          quality.independentReviewRequired && reviewPolicy.fallbackAllowed,
      },
    });
    // Does a correction need a test that is red on the reviewed code? A
    // documentation class and a class without review have none.
    const proofEnabled =
      selectedProfile.regressionProof !== undefined &&
      selectedTaskMode === 'implementation' &&
      !reviewOnly &&
      !quality.docs &&
      quality.independentReviewRequired;
    if (
      proofEnabled &&
      task.checks.every((name) => selectedProfile.checks[name].program === 'git')
    )
      throw new AgentWorkflowError(msg('proof.noGate'), {
        code: 'INVALID_CONFIGURATION',
        stage: 'preflight',
      });
    // Review only: the working tree at the start is the candidate, read
    // before the other fingerprints; any later change of it stops the run
    // (WORKING_TREE_CHANGED).
    const initialManifest = reviewOnly
      ? await readRepositoryManifest({ runner, cwd, stage: 'preflight' })
      : undefined;
    const secretBaseline = await establishSecretBaseline({ runner, cwd });
    npmProject = await readNpmProject(cwd);
    const dependencyMetadata = await createDependencyMetadataFingerprint({
      repositoryRoot: cwd,
      npm: Boolean(npmProject),
    });
    let dependencyInputs = await createDependencyInputFingerprint({
      runner,
      repositoryRoot: cwd,
      npm: Boolean(npmProject),
    });
    const environment = await environmentReport({
      runner,
      cwd,
      reviewProfile: reviewPolicy.profile,
      implementerModel: selectedCodexModel,
      implementerEffort: selectedSolEffort,
      independentReviewRequired: quality.independentReviewRequired,
      implementerRequired: !reviewOnly,
      implementer,
      reviewer,
    });
    agentVersionWarnings = {
      implementer: environment.implementer.warnings,
      reviewer: environment.reviewer.warnings,
    };
    // The instructions follow an in-repository link (CLAUDE.md -> AGENTS.md)
    // but never one that leaves the repository or a linked parent.
    for (const name of ['AGENTS.md', 'CLAUDE.md']) {
      await inspectRepositoryPath(cwd, name).catch((error) => {
        if (error instanceof AgentWorkflowError) error.stage = 'preflight';
        throw error;
      });
    }
    // With a writer the files are read before it starts. In a review-only run
    // the change is already there and may contain them, so the instructions
    // come from HEAD: an author must not instruct the reviewer of the change.
    const instructionTexts = reviewOnly ? [msg('instructions.fromHead')] : [];
    for (const name of ['AGENTS.md', 'CLAUDE.md']) {
      let text = reviewOnly
        ? await readCommittedInstructions({ runner, cwd, head, name })
        : undefined;
      if (text === undefined) {
        // Both files are required, in a review-only run in HEAD or in the
        // working tree. There the text of a new one is not an instruction.
        text = await readFile(join(cwd, name), 'utf8');
        if (reviewOnly) text = msg('instructions.notInHead', { name });
      }
      instructionTexts.push(text);
    }
    const repositoryInstructions = instructionTexts.join('\n\n');
    tempRoot = await mkdtemp(
      join(tmpdir(), `${selectedProfile.tempPrefix}${runId}-`),
    );
    const checkPreparation = await prepareCheckEnvironment({
      runner,
      repositoryRoot: cwd,
      tempRoot,
      source: sourceEnvironment,
      profile: selectedProfile,
      gitGatesOnly,
    });
    npmReport = checkPreparation.npm;
    // The pnpmfiles that the settings name are known only now.
    if (checkPreparation.pnpmfiles?.length > 0) {
      await assertDependencyInputsUnchanged({
        runner,
        repositoryRoot: cwd,
        baseline: dependencyInputs,
        stage: 'preflight',
      });
      dependencyInputs = await createDependencyInputFingerprint({
        runner,
        repositoryRoot: cwd,
        pnpmfiles: checkPreparation.pnpmfiles,
      });
    }
    await verifyInstalledDependencyState({
      runner,
      repositoryRoot: cwd,
      dependencyMetadata,
      dependencyInputs,
      environment: checkPreparation.environment,
      tempRoot,
      gitGatesOnly,
    });
    await assertFingerprintsUnchanged('preflight');

    // Checkpoints: the key first (created by a run with checkpoints, only
    // read by a resumed one), then the resumed run's checkpoint, verified
    // against the fresh preflight. Any difference stops before any agent.
    let resumeFrom;
    let profileHash;
    if (checkpointing) {
      const keyDirectory =
        stateDirectory ?? resolveCheckpointStateDirectory(sourceEnvironment);
      const key = await openCheckpointKey({
        stateDirectory: keyDirectory,
        create: resume === undefined,
        stage: 'preflight',
      });
      profileHash = checkpointHash({
        profile,
        projectProfile: projectProfileReport
          ? {
              sha256: projectProfileReport.sha256,
              files: projectProfileReport.files,
            }
          : null,
      });
      if (resume !== undefined) {
        const candidate = await readCheckpointFile({
          runDirectory: join(cwd, STATE_DIRECTORY, 'runs', resume),
          key,
          runId: resume,
          stage: 'preflight',
        });
        const humanDecision = (messageKey, params) =>
          new AgentWorkflowError(msg(messageKey, { runId: resume, ...params }), {
            code: 'HUMAN_DECISION_REQUIRED',
            stage: 'preflight',
          });
        const revoked = await revokedCheckpointRun(
          keyDirectory,
          candidate.lineage,
        );
        if (revoked !== undefined)
          throw humanDecision('checkpoint.revoked', { runId: revoked });
        if (candidate.stop && candidate.stop.resumable !== true) {
          throw humanDecision('checkpoint.notResumable', {
            code: String(candidate.stop.code),
          });
        }
        const mismatch = [
          [
            'task',
            candidate.task?.path === task.path &&
              candidate.task?.sha256 === task.hash &&
              candidate.task?.mode === selectedTaskMode,
          ],
          ['profile', candidate.profile === profileHash],
          ['runner', candidate.runner === runnerFingerprint.sha256],
          ['branch', candidate.branch === branch],
          ['HEAD', candidate.head === head],
          ['maxRounds', candidate.maxRounds === roundLimit],
          // A run that was interrupted, or killed before it could record its
          // stop, may not have finished this check, and the working tree below
          // leaves out the inputs that Git ignores. The record of the installed
          // packages is not compared: it differs after every new installation,
          // and the preflight has checked it against the lockfile.
          [
            'dependency files',
            (candidate.stop && candidate.stop.code !== 'INTERRUPTED') ||
              candidate.dependencies?.inputs === dependencyInputs.hash,
          ],
        ].find(([, same]) => !same);
        if (mismatch)
          throw humanDecision('checkpoint.mismatch', { field: mismatch[0] });
        const tree = await readCheckpointTreeState({
          runner,
          cwd,
          stage: 'preflight',
        });
        if (
          tree.manifest !== candidate.tree?.manifest ||
          tree.diff !== candidate.tree?.diff
        ) {
          throw humanDecision('checkpoint.mismatch', { field: 'working tree' });
        }
        // A signed payload is validated again like the writer's output: a
        // malformed one is a damaged checkpoint, as in readCheckpointFile.
        // A writer report with a NEEDS_HUMAN response is one too: that
        // response stops the run before its checkpoint is saved.
        let codexReport;
        let correction;
        try {
          if (!isCheckpointFindings(candidate.findings)) throw new Error();
          if (candidate.phase !== 'review')
            codexReport = validateCodexReport(
              candidate.codexReport,
              candidate.findings.pending,
              selectedTaskMode,
            );
          if (
            codexReport?.findingResponses.some(
              ({ status }) => status === 'NEEDS_HUMAN',
            )
          )
            throw new Error();
          if (proofEnabled && candidate.phase !== 'review')
            correction = restoreCorrection(candidate.correction);
        } catch {
          throw checkpointStop('checkpoint.structure', { runId: resume });
        }
        // Nothing is left after an approving review, or after the gates
        // of a class without review.
        if (
          (candidate.phase === 'review' &&
            candidate.findings.pending.length === 0) ||
          (candidate.phase === 'checks' && !quality.independentReviewRequired)
        ) {
          throw humanDecision('checkpoint.completed');
        }
        // The round limit counts the rounds of every run of the lineage: a
        // review phase continues with the next round, any other phase with
        // the same one.
        if (
          candidate.round > roundLimit ||
          (candidate.phase === 'review' && candidate.round >= roundLimit)
        ) {
          throw humanDecision('checkpoint.roundLimit', {
            maxRounds: roundLimit,
          });
        }
        // The resumed run's ledger must verify with the key and end its
        // checkpoints at this checkpoint; otherwise the checkpoint is
        // refused. Nothing is taken from the ledger but its head, which the
        // new ledger continues.
        const previousLedger = verifyResumableLedger(
          await readLedgerText(join(cwd, STATE_DIRECTORY, 'runs', resume)).catch(
            () => '',
          ),
          { key, runId: resume, phase: candidate.phase, round: candidate.round },
        );
        if (previousLedger.failure) {
          throw checkpointStop('checkpoint.ledger', {
            runId: resume,
            detail: previousLedger.failure,
          });
        }
        resumeFrom = {
          ...candidate,
          codexReport,
          correction,
          ledger: {
            path: ledgerPath(STATE_DIRECTORY, resume),
            events: previousLedger.events,
            headHash: previousLedger.headHash,
          },
        };
        resumedFrom = resume;
      }
      checkpointContext = {
        key,
        stateDirectory: keyDirectory,
        runsDirectory: join(cwd, STATE_DIRECTORY, 'runs'),
        lineage: [...(resumeFrom?.lineage ?? []), runId],
        last: undefined,
      };
    }
    // A resumed run computes its routing again; the fields that differ
    // from the checkpoint's routing are reported, not a stop (the profile
    // itself is checked above).
    if (routing && resumeFrom) {
      const saved = resumeFrom.routing;
      const current = routingCheckpoint();
      const value = (source, path) =>
        path.reduce(
          (object, key) =>
            isPlainObject(object) && Object.hasOwn(object, key)
              ? object[key]
              : undefined,
          source,
        );
      routing.checkpointDifferences = [
        'rule',
        'escalatedBy',
        'applied.implementerEffort',
        'applied.reviewProfile',
        'applied.reviewLanes',
        'applied.addChecks',
        'overriddenBy',
      ].filter((field) => {
        const path = field.split('.');
        const before = value(saved, path);
        return (
          before === undefined ||
          JSON.stringify(before) !== JSON.stringify(value(current, path))
        );
      });
    }

    const copyInputMetadata = () => ({
      branch,
      head,
      task: {
        path: task.path,
        sha256: task.hash,
        mode: selectedTaskMode,
        reviewFiles: task.reviewFiles.map(({ path }) => path),
      },
    });

    if (dryRun) {
      verifiedInputMetadata = copyInputMetadata();
      const audits = roleAudits({
        ...reviewAudit(reviewPolicy.profile),
      });
      report = {
        schemaVersion: 2,
        runId,
        dryRun: true,
        status: 'DRY_RUN_OK',
        taskMode: selectedTaskMode,
        ...runModeFields(),
        taskSchemaVersion: selectedProfile.taskSchema.version,
        branch,
        head,
        task: {
          path: task.path,
          sha256: task.hash,
          mode: selectedTaskMode,
          reviewFiles: task.reviewFiles.map(({ path }) => path),
        },
        implementer: audits.implementer,
        reviewer: audits.reviewer,
        quality,
        checks: task.checks,
        ...(selectedTaskMode === 'analysis'
          ? {
              integrityChecks: ANALYSIS_POST_REVIEW_CHECKS.map((name) =>
                analysisCheckName(name, Boolean(npmProject)),
              ),
              analysisArtifact: {
                required: true,
                maxBytes: MAX_ANALYSIS_ARTIFACT_BYTES,
                sentinel: ANALYSIS_COMPLETENESS_SENTINEL,
              },
            }
          : {}),
        agents: environment,
        ...(npmReport
          ? {}
          : {
              packageManager: {
                required: checkPreparation.packageManager,
                verifiedPnpm: checkPreparation.pnpmVersion,
                corepackNetwork: 'disabled',
                isolatedCaches: {
                  codex: true,
                  checks: true,
                  distinct: true,
                },
              },
            }),
        dependencyMetadata: {
          verified: true,
          fingerprint: dependencyMetadata.hash,
          installedLockfileCurrent: true,
        },
        dependencyInputs: {
          verified: true,
          fingerprint: dependencyInputs.hash,
          files: dependencyInputs.paths.length,
          manifestsMatchLockfile: true,
        },
        sequence: reviewOnly
          ? [
              msg('plan.reviewOnlyInput'),
              msg('plan.checks'),
              msg('plan.isolatedCopy'),
              msg('plan.implementationReview'),
              msg('plan.reviewOnlyFindings'),
            ]
          : selectedTaskMode === 'analysis'
            ? [
                msg('plan.analysisWriter'),
                msg('plan.analysisIntegrity'),
                msg('plan.analysisArtifact'),
                msg('plan.analysisPackage'),
                msg('plan.analysisReview'),
                msg('plan.analysisCorrection'),
              ]
            : !quality.independentReviewRequired
              ? [
                  msg('plan.docsWriter'),
                  msg('plan.checks'),
                  'review NOT_REQUIRED',
                ]
              : [
                  msg('plan.implementationWriter'),
                  msg('plan.checks'),
                  msg('plan.isolatedCopy'),
                  msg('plan.implementationReview'),
                  msg('plan.implementationCorrection'),
                ],
        maxRounds: roundLimit,
        mutations: msg('plan.noMutations'),
        ...routingFields(),
        ...promptGuidanceFields(),
        ...projectProfileFields(),
        ...runnerFields(),
        ...npmFields(),
      };
      output.write(`${JSON.stringify(report, null, 2)}\n`);
      return report;
    }

    // The ledger's key: the checkpoint key of a run with checkpoints, else
    // the existing key, only read: a run without checkpoints writes nothing
    // outside the repository, and without a key its ledger has no mac.
    const ledgerKey = checkpointContext
      ? { key: checkpointContext.key, unavailable: null }
      : await readExistingCheckpointKey(
          stateDirectory ?? resolveCheckpointStateDirectory(sourceEnvironment),
        );
    runDirectory = join(cwd, STATE_DIRECTORY, 'runs', runId);
    await mkdir(runDirectory, { recursive: true, mode: 0o700 });
    ledger = createLedgerWriter({
      path: join(cwd, ledgerPath(STATE_DIRECTORY, runId)),
      key: ledgerKey.key,
      prev: resumeFrom?.ledger.headHash ?? null,
      now: () => now().toISOString(),
      redact: redactSensitive,
    });
    await record(
      'preflight',
      {
        runId,
        mac: ledgerKey.key ? LEDGER_MAC : null,
        ...(ledgerKey.key ? {} : { macUnavailable: ledgerKey.unavailable }),
        taskMode: selectedTaskMode,
        ...runModeFields(),
        branch,
        head,
        task: { path: task.path, sha256: task.hash, mode: selectedTaskMode },
      },
      'preflight',
    );
    await record(
      'fingerprints',
      {
        runner: runnerFingerprint.sha256,
        projectProfile: projectProfileReport?.sha256 ?? null,
        ...promptGuidanceFields(),
      },
      'preflight',
    );
    if (resumeFrom) {
      await record(
        'resume',
        {
          resumedFrom,
          phase: resumeFrom.phase,
          round: resumeFrom.round,
          previousLedger: resumeFrom.ledger,
        },
        'preflight',
      );
    }
    // round: null for the preflight's routing, the round of an escalation.
    if (routing)
      await record('routing', { round: null, ...routingReport() }, 'preflight');
    const [gitPath, ...managerPaths] = await Promise.all(
      ['git', ...(npmProject ? ['npm'] : ['pnpm', 'corepack'])].map((name) =>
        findExecutable(name),
      ),
    );
    const packageManagerPaths = npmProject
      ? { npmPath: managerPaths[0] }
      : { pnpmPath: managerPaths[0], corepackPath: managerPaths[1] };
    // Keep the validated input, independently of task objects passed to agents.
    // The real-run preflight also requires executable discovery to succeed.
    verifiedInputMetadata = copyInputMetadata();
    emit({
      type: 'stage:end',
      id: 'preflight',
      runDirectory,
      badge: 'PREFLIGHT',
      label: msg('stage.preflight'),
      status: 'PASS',
      durationMs: monotonicNow() - workflowStartedAt,
    });
    // A checkpoint stores redacted text: an identity that redaction changed
    // no longer matches its finding id and is not restored, so the same
    // finding reported again keeps its id instead of a collision.
    const knownFindingIdentities = new Map(
      (resumeFrom?.findings.identities ?? []).filter(([findingId, identity]) => {
        try {
          return findingIdFor(identity) === findingId;
        } catch {
          return false;
        }
      }),
    );
    let sessionId;
    // The last figures of that session (usageCoversSession).
    let sessionUsage;
    // What the last correction changed, when it needs a regression proof, and
    // the manifest hash of the version reviewed last.
    let correction = resumeFrom?.correction;
    let reviewedHash =
      resumeFrom?.phase === 'review' ? resumeFrom.tree.manifest : undefined;
    // A resumed run continues after the last completed phase with the
    // checkpoint's round and findings; the writer's session is not resumed.
    let startRound = 1;
    if (resumeFrom) {
      for (const finding of resumeFrom.findings.history)
        findingHistory.set(finding.findingId, finding);
      responseHistory.push(...resumeFrom.findings.responses);
      latestFindings = resumeFrom.findings.latest;
      pendingFindings = resumeFrom.findings.pending;
      startRound =
        resumeFrom.phase === 'review' ? resumeFrom.round + 1 : resumeFrom.round;
    }
    // A signed checkpoint after each completed phase (fields: phase, round,
    // tree, and the writer's report). Gate results are never stored: a
    // resumed run always runs the gates and the review again.
    const saveCheckpoint = async ({ pending = pendingFindings, ...fields }) => {
      if (!checkpointContext) return;
      const payload = {
        version: CHECKPOINT_VERSION,
        runId,
        lineage: checkpointContext.lineage,
        ...(resumedFrom ? { resumedFrom } : {}),
        task: { path: task.path, sha256: task.hash, mode: selectedTaskMode },
        profile: profileHash,
        runner: runnerFingerprint.sha256,
        maxRounds: roundLimit,
        branch,
        head,
        dependencies: {
          metadata: dependencyMetadata.hash,
          inputs: dependencyInputs.hash,
          corepackCache: checkPreparation.cache?.manifestHash ?? null,
        },
        findings: {
          history: [...findingHistory.values()],
          responses: responseHistory,
          latest: latestFindings,
          pending,
          identities: [...knownFindingIdentities],
        },
        ...(routing ? { routing: routingCheckpoint() } : {}),
        ...(proofEnabled && fields.phase !== 'review'
          ? { correction: saveCorrection(correction) }
          : {}),
        stop: null,
        ...fields,
      };
      await writeCheckpointFile({
        runDirectory,
        key: checkpointContext.key,
        payload,
        stage: `post-${fields.phase}`,
      });
      checkpointContext.last = payload;
      await record(
        'checkpoint',
        {
          path: join(STATE_DIRECTORY, 'runs', runId, CHECKPOINT_FILE),
          phase: fields.phase,
          round: fields.round,
        },
        `post-${fields.phase}`,
      );
    };
    // The reviewer's attempts of a round, as reviewerExecution lists them; with
    // review lanes, the attempts of one lane (its id in lane).
    const recordReviewAttempts = async (round, execution, lane) => {
      for (const attempt of execution?.attempts ?? []) {
        await record(
          'review-attempt',
          {
            round,
            ...(lane === undefined ? {} : { lane }),
            attempt: attempt.attempt,
            model: attempt.requestedModel,
            effort: attempt.requestedEffort,
            status: attempt.status,
          },
          'reviewer',
        );
      }
    };
    // Review lanes of a round: the attempts of each lane, then its
    // review-lane event (the lane's entry of report.reviewer.lanes).
    const recordReviewLanes = async (lanes) => {
      for (const { entry, execution } of lanes) {
        await recordReviewAttempts(entry.round, execution, entry.id);
        await record('review-lane', { ...entry }, 'reviewer');
      }
    };
    // The review stage with review lanes: one reviewer process per lane, all
    // started together (Promise.all, at most MAX_REVIEW_LANES) on the same
    // read-only snapshot, each with the guarantees of a single reviewer
    // (runClaudeReviewWithPolicy: read-only tools, no session, isolated
    // environment, model fallback). The snapshot and the working tree are
    // checked before the stage, before and after every attempt of every
    // lane (one check at a time) and after the stage. The stage waits for
    // every lane. Each lane must return a valid result; otherwise the run
    // stops with the lane's own code and its id (error.lane), a stop that is
    // not resumable first, then an interrupt, then the profile's lane order.
    const runReviewLaneStage = async ({
      round,
      snapshot,
      analysisArtifact,
      roundDiagnosticLogs,
      assertStateStillUnchanged,
      withImplementerStateViolation,
    }) => {
      const laneRunner = withConcurrencyGroup(runner, 'review-lanes');
      const checkReviewState = () =>
        assertReviewStateUnchanged({
          runner: laneRunner,
          repositoryRoot: cwd,
          branch,
          head,
          snapshot,
          analysisArtifact,
        });
      let stateChecks = Promise.resolve();
      const serialStateCheck = () => {
        const check = stateChecks.then(checkReviewState);
        stateChecks = check.catch(() => {});
        return check;
      };
      try {
        await checkReviewState();
      } catch (error) {
        throw await withImplementerStateViolation(
          asWorkflowError(error, 'INTEGRITY_CHECK_FAILED', 'reviewer'),
          'post-review',
        );
      }
      // Context packages (implementation mode): the prompt of a lane with
      // paths names the snapshot file with the part of the full diff for its
      // files, its SHA-256 and every changed file; the lane still reads the
      // whole snapshot. Every changed file must belong to at least one lane before
      // any reviewer starts; otherwise the run stops with
      // INVALID_CONFIGURATION and the uncovered files.
      const withPaths = reviewLanes.some((lane) => lane.paths !== undefined);
      let packages = new Map();
      let changedFiles;
      if (selectedTaskMode === 'implementation') {
        let diff;
        try {
          diff = await readFile(join(snapshot.root, snapshot.diffPath), 'utf8');
        } catch (error) {
          if (withPaths) {
            throw await withImplementerStateViolation(
              asWorkflowError(error, 'INTEGRITY_CHECK_FAILED', 'reviewer'),
              'post-review',
            );
          }
        }
        if (diff !== undefined) {
          const built = reviewLanePackages(reviewLanes, diff);
          changedFiles = built.files;
          if (built.uncovered.length > 0) {
            throw await withImplementerStateViolation(
              new AgentWorkflowError(
                msg('reviewer.laneCoverage', {
                  count: built.uncovered.length,
                  files: `${built.uncovered
                    .slice(0, MAX_UNCOVERED_FILES_LISTED)
                    .map(fileNameLine)
                    .join(', ')
                    .slice(0, 2_000)}${built.uncovered.length > MAX_UNCOVERED_FILES_LISTED ? ', …' : ''}`,
                }),
                { code: 'INVALID_CONFIGURATION', stage: 'reviewer' },
              ),
              'post-review',
            );
          }
          // The snapshot holds each lane's part in its own file (written
          // before the snapshot hash); it must be exactly the part built
          // here. The prompt names the file and its SHA-256, not the diff.
          for (const [id, { diff: laneDiff, ...lanePackage }] of built.packages) {
            let written;
            try {
              written = await readFile(join(snapshot.root, lanePackage.diffPath));
            } catch (error) {
              throw await withImplementerStateViolation(
                asWorkflowError(error, 'INTEGRITY_CHECK_FAILED', 'reviewer'),
                'post-review',
              );
            }
            if (!written.equals(Buffer.from(laneDiff))) {
              throw await withImplementerStateViolation(
                new AgentWorkflowError(msg('snapshot.changedDuringReview'), {
                  code: 'SNAPSHOT_CHANGED',
                  stage: 'reviewer',
                }),
                'post-review',
              );
            }
            packages.set(id, lanePackage);
          }
        }
      }
      // Measurements of each lane: the size of its prompt in UTF-8 bytes and
      // the number of changed files in the diff it starts from (its part, or
      // every changed file without paths; null without a diff, as in
      // analysis mode).
      const measurements = new Map(
        reviewLanes.map((lane) => {
          const lanePackage = packages.get(lane.id);
          return [
            lane.id,
            {
              lanePackage,
              contextBytes: Buffer.byteLength(
                reviewerPrompt({
                  task,
                  taskMode: selectedTaskMode,
                  snapshot,
                  lane: { id: lane.id, focus: lane.focus },
                  lanePackage,
                  ...reviewerGuidanceOptions(),
                }),
              ),
              diffFiles: lanePackage
                ? lanePackage.laneFiles.length
                : (changedFiles?.length ?? null),
            },
          ];
        }),
      );
      const outcomes = await Promise.all(
        reviewLanes.map(async (lane) => {
          const startedAt = monotonicNow();
          const attemptStarts = new Map();
          const { lanePackage, contextBytes, diffFiles } = measurements.get(
            lane.id,
          );
          let policy;
          try {
            policy = resolveReviewProfile(
              lane.profile ?? reviewPolicy.profile,
              reviewer,
            );
            const stage = (attempt) => ({
              id: `round-${round}:reviewer:${lane.id}:${attempt.attempt}`,
              badge: 'REVIEWER',
              ...reviewerActor,
              lane: lane.id,
              label: msg('stage.reviewLaneAttempt', {
                lane: lane.id,
                profile: policy.profile,
                model: attempt.requestedModel,
                effort: attempt.requestedEffort,
                attempt: attempt.attempt,
              }),
            });
            const result = await runClaudeReviewWithPolicy({
              runner: laneRunner,
              task,
              taskMode: selectedTaskMode,
              snapshot,
              analysisArtifact,
              timeoutMs: claudeTimeoutMs,
              verbose,
              profile: policy.profile,
              reviewer,
              reviewAttempt: claudeReview,
              ...reviewerCredentialOptions,
              ...reviewerGuidanceOptions(),
              lane: { id: lane.id, focus: lane.focus },
              ...(lanePackage === undefined ? {} : { lanePackage }),
              beforeAttempt: serialStateCheck,
              afterAttempt: serialStateCheck,
              onAttemptStart: (attempt) => {
                attemptStarts.set(attempt.attempt, monotonicNow());
                emit({
                  type: 'stage:start',
                  ...stage(attempt),
                  model: attempt.requestedModel,
                  effort: attempt.requestedEffort,
                  attempt: attempt.attempt,
                  attemptLimit: policy.attempts.length,
                });
              },
              onAttemptEnd: (attempt) => {
                emit({
                  type: 'stage:end',
                  ...stage(attempt),
                  status:
                    attempt.status === 'COMPLETED'
                      ? 'PASS'
                      : attempt.status === 'FALLBACK_ELIGIBLE'
                        ? 'FALLBACK'
                        : 'FAIL',
                  durationMs:
                    monotonicNow() -
                    (attemptStarts.get(attempt.attempt) ?? monotonicNow()),
                  contextBytes,
                  diffFiles,
                });
              },
            });
            return {
              lane,
              policy,
              result,
              execution: result.execution,
              durationMs: monotonicNow() - startedAt,
            };
          } catch (error) {
            return {
              lane,
              policy,
              failure: reviewLaneFailure(error, lane.id),
              execution: error?.reviewerExecution,
              durationMs: monotonicNow() - startedAt,
            };
          }
        }),
      );
      const failures = [];
      const lanes = [];
      const entries = [];
      const recorded = [];
      for (const outcome of outcomes) {
        const { lane, execution } = outcome;
        let review;
        let status = outcome.failure ? 'FAILED' : 'COMPLETED';
        if (outcome.failure) {
          failures.push(outcome.failure);
        } else {
          try {
            review = validateClaudeReview(outcome.result.review, {
              taskMode: selectedTaskMode,
              expectedConfirmation: snapshot.expectedConfirmation,
              analysisHeadings: snapshot.analysisHeadings,
            });
            lanes.push({ lane, review, stderr: outcome.result.stderr });
          } catch (error) {
            status = 'INVALID';
            failures.push(
              reviewLaneFailure(error, lane.id, 'INVALID_AGENT_OUTPUT'),
            );
          }
        }
        const lastAttempt = execution?.attempts?.at(-1);
        const entry = {
          round,
          id: lane.id,
          provider: reviewer.provider,
          profile: outcome.policy?.profile ?? lane.profile ?? null,
          model:
            execution?.completed?.model ?? lastAttempt?.requestedModel ?? null,
          effort:
            execution?.completed?.effort ??
            lastAttempt?.requestedEffort ??
            null,
          status,
          findingCount: review ? review.findings.length : null,
          durationMs: Math.max(0, Math.round(outcome.durationMs)),
          contextBytes: measurements.get(lane.id).contextBytes,
          diffFiles: measurements.get(lane.id).diffFiles,
        };
        reviewLaneAudits.push(entry);
        if (execution) reviewRuns.push({ ...execution, lane: lane.id });
        entries.push({ ...entry, execution: execution ?? null });
        recorded.push({ entry, execution });
      }
      // After the stage, the lanes' failures first.
      try {
        await checkReviewState();
      } catch (error) {
        failures.push(asWorkflowError(error, 'INTEGRITY_CHECK_FAILED', 'reviewer'));
      }
      if (failures.length > 0) {
        // The stop is recorded next; a failed write here leaves the lanes'
        // stop code (the report then carries a warning).
        await recordReviewLanes(recorded).catch(() => {});
        const primary =
          failures.find((failure) => !isResumableStop(failure)) ??
          failures.find(({ code }) => code === 'INTERRUPTED') ??
          failures[0];
        throw await withImplementerStateViolation(primary, 'post-review');
      }
      await recordReviewLanes(recorded);
      // The same checks as after a single review, before the final report or
      // the next round's baseline.
      await assertStateStillUnchanged('post-review');
      for (const { lane, stderr } of lanes) {
        const log = await saveDiagnosticLog({
          runDirectory,
          relativePath: join('logs', `round-${round}-claude-${lane.id}.log`),
          label: msg('log.reviewerLaneRound', { round, lane: lane.id }),
          stderr,
          stage: 'reviewer',
        });
        diagnosticLogs.push(log);
        roundDiagnosticLogs.push(log);
      }
      // The merged result: REQUEST_CHANGES unless every lane approved; the
      // checks of every lane with its id; findings are merged by the caller.
      const [first] = lanes;
      return {
        lanes,
        entries,
        review: {
          verdict: lanes.every(({ review }) => review.verdict === 'APPROVE')
            ? 'APPROVE'
            : 'REQUEST_CHANGES',
          findings: [],
          notReported: lanes.flatMap(({ lane, review }) =>
            notReportedEntries(review, lane.id),
          ),
          checks: lanes.flatMap(({ lane, review }) =>
            review.checks.map((check) => `${lane.id}: ${check}`),
          ),
          confirmedNoChanges: true,
          ...(selectedTaskMode === 'analysis'
            ? { reviewConfirmation: first.review.reviewConfirmation }
            : {}),
        },
      };
    };

    for (let round = startRound; round <= roundLimit; round += 1) {
      assertNotCancelled(runner, reviewOnly ? 'checks' : 'implementer');
      emit({
        type: 'round:start',
        round,
        maxRounds: roundLimit,
        gateCount: task.checks.length,
        gateNames: [...task.checks],
        integrityCount: ANALYSIS_PRE_REVIEW_CHECKS.length,
        unresolved: Object.fromEntries(
          ['BLOCKER', 'HIGH', 'MEDIUM', 'LOW'].map((severity) => [
            severity,
            pendingFindings.filter((finding) => finding.severity === severity)
              .length,
          ]),
        ),
      });
      const roundDiagnosticLogs = [];
      const analysisRoundBaseline =
        selectedTaskMode === 'analysis'
          ? await readRepositoryManifest({
              runner,
              cwd,
              stage: 'analysis',
            })
          : undefined;
      const analysisMutationBaseline =
        selectedTaskMode === 'analysis'
          ? await readAnalysisMutationFingerprint({
              runner,
              cwd,
              stage: 'analysis',
            })
          : undefined;
      // Providers whose sandbox does not keep the Git directory read-only,
      // whose CLI leaves directories in the repository, and every provider
      // module from a profile are checked around the round (before any
      // gate); codex is not. Review only starts no implementer.
      const implementerState = reviewOnly
        ? undefined
        : await readImplementerStateBaseline({
            runner,
            repositoryRoot: cwd,
            adapter: roleProvider(roles().implementer, 'implementer'),
            stage: 'implementer',
          });
      const gitPointer = reviewOnly
        ? undefined
        : await readGitPointerBaseline(cwd);
      // Checks after the gates on a failure path (a gate or the reviewer failed): the Git
      // directory and private index comparison is attached to the STOP
      // report, like post-implementer.
      const withImplementerStateViolation = async (failure, stage) => {
        if (!implementerState) return failure;
        comparedFailures.add(failure);
        try {
          await assertImplementerStateStillUnchanged({
            runner,
            repositoryRoot: cwd,
            baseline: implementerState,
            coreGitIndex: implementerState.git ? coreGitIndex : undefined,
            stage,
          });
          return failure;
        } catch (integrityError) {
          return appendIntegrityViolation(failure, integrityError);
        }
      };
      compareImplementerState = withImplementerStateViolation;
      let implementerExecution;
      let codexResult;
      let analysisArtifact;
      // Resumed after the writer's phase: its validated report comes from
      // the checkpoint and no writer starts in this round.
      const resumedWriter =
        Boolean(resumeFrom) &&
        round === startRound &&
        resumeFrom.phase !== 'review';
      if (resumedWriter) codexResult = { report: resumeFrom.codexReport };
      else correction = undefined;
      const proofFindings =
        proofEnabled && !resumedWriter
          ? pendingFindings.filter(
              ({ severity, file }) =>
                selectedProfile.regressionProof.severities.includes(severity) &&
                needsProof(file),
            )
          : [];
      // The reviewed version, read before the writer starts.
      const reviewedAt = Date.now();
      const reviewedManifest =
        proofFindings.length > 0
          ? await readRepositoryManifest({ runner, cwd, stage: 'implementer' })
          : undefined;
      if (reviewedManifest && reviewedManifest.hash !== reviewedHash)
        throw new AgentWorkflowError(msg('snapshot.treeChangedReview'), {
          code: 'WORKING_TREE_CHANGED',
          stage: 'implementer',
        });
      if (!reviewOnly && !resumedWriter) {
        const codexStageId = `round-${round}:implementer`;
        const codexStartedAt = monotonicNow();
        implementerExecution = {
          round,
          resumed: Boolean(sessionId),
          requestedModel: selectedCodexModel,
          requestedEffort: selectedSolEffort,
          status: 'STARTED',
          completed: null,
        };
        solRuns.push(implementerExecution);
        let pointerChecked = false;
        emit({
          type: 'stage:start',
          id: codexStageId,
          badge: 'IMPLEMENTER',
          ...implementerActor,
          model: selectedCodexModel,
          effort: selectedSolEffort,
          label:
            selectedTaskMode === 'analysis'
              ? round === 1
                ? msg('stage.analysis')
                : msg('stage.analysisCorrection')
              : round === 1
                ? msg('stage.implementation')
                : msg('stage.findingsCorrection'),
        });
        try {
          codexResult = await codexRound({
            runner,
            repositoryRoot: cwd,
            runDirectory,
            tempRoot,
            gitPath,
            ...packageManagerPaths,
            task,
            checks: task.checks,
            profile: selectedProfile,
            round,
            findings: pendingFindings,
            ...(proofFindings.length > 0
              ? { proofFindings: proofFindings.map(({ findingId }) => findingId) }
              : {}),
            sessionId,
            taskMode: selectedTaskMode,
            codexModel: selectedCodexModel,
            solEffort: selectedSolEffort,
            timeoutMs: codexTimeoutMs,
            environment: checkPreparation.codexEnvironment,
            onActivity: (entry) =>
              emit({ type: 'activity', ...implementerActor, entry }),
            onUsage: (usage) => {
              const { usageCoversSession } = roleProvider(
                roles().implementer,
                'implementer',
              ).implementer;
              implementerExecution.usage =
                usageCoversSession && sessionId !== undefined
                  ? usageSince(usage, sessionUsage)
                  : usage;
              sessionUsage = { ...sessionUsage, ...usage };
            },
            verbose,
          });
          // Before any Git command of the core after the round.
          pointerChecked = true;
          await assertGitPointerUnchanged(gitPointer);
          implementerExecution.status = 'COMPLETED';
          implementerExecution.completed = {
            model: selectedCodexModel,
            effort: selectedSolEffort,
          };
          if (Object.hasOwn(codexResult, 'permissionDenials'))
            implementerExecution.permissionDenials = codexResult.permissionDenials;
        } catch (error) {
          implementerExecution.status = 'FAILED';
          let failure = error;
          if (!pointerChecked) {
            try {
              await assertGitPointerUnchanged(gitPointer);
            } catch (pointerError) {
              failure = appendIntegrityViolation(error, pointerError);
            }
          }
          if (implementerState) {
            try {
              await assertImplementerStateUnchanged({
                runner,
                repositoryRoot: cwd,
                baseline: implementerState,
                stage: 'post-implementer',
              });
            } catch (integrityError) {
              failure = appendIntegrityViolation(failure, integrityError);
            }
            comparedFailures.add(failure);
          }
          throw await profileViolationFirst(failure, 'post-implementer');
        }
        const codexLog = await saveDiagnosticLog({
          runDirectory,
          relativePath: join('logs', `round-${round}-sol.log`),
          label: msg('log.implementerRound', { round }),
          stderr: codexResult.stderr,
          stage: 'implementer',
        });
        diagnosticLogs.push(codexLog);
        roundDiagnosticLogs.push(codexLog);
        emit({
          type: 'stage:end',
          id: codexStageId,
          badge: 'IMPLEMENTER',
          ...implementerActor,
          label:
            selectedTaskMode === 'analysis'
              ? round === 1
                ? msg('stage.analysis')
                : msg('stage.analysisCorrection')
              : round === 1
                ? msg('stage.implementation')
                : msg('stage.findingsCorrection'),
          status: 'PASS',
          durationMs: monotonicNow() - codexStartedAt,
        });
        // The writer's report and artifact are checked after the project
        // profile: its change stays the primary stop code.
        try {
          const validatedCodexReport = validateCodexReport(
            codexResult.report,
            pendingFindings,
            selectedTaskMode,
          );
          emit({
            type: 'activity',
            ...implementerActor,
            entry: {
              type: 'SUMMARY',
              status: validatedCodexReport.status,
              changes: validatedCodexReport.changes.length,
            },
          });
          if (selectedTaskMode === 'analysis') {
            const materialized = await materializeAnalysisArtifact({
              repositoryRoot: cwd,
              runDirectory,
              round,
              report: validatedCodexReport,
            });
            codexResult.report = materialized.report;
            analysisArtifact = materialized.artifact;
            analysisArtifacts.push(analysisArtifact);
            await saveJson(
              join(runDirectory, `round-${round}-codex.json`),
              codexResult.report,
            );
          } else {
            codexResult.report = validatedCodexReport;
          }
        } catch (error) {
          throw await profileViolationFirst(
            await withImplementerStateViolation(error, 'post-implementer'),
            'post-implementer',
          );
        }
        responseHistory.push(...codexResult.report.findingResponses);
        const needsHuman = codexResult.report.findingResponses.find(
          ({ status }) => status === 'NEEDS_HUMAN',
        );
        const humanDecisionError = needsHuman
          ? new AgentWorkflowError(
              msg('finding.needsHuman', {
                findingId: needsHuman.findingId,
                question: redactSensitive(needsHuman.question),
              }),
              { code: 'HUMAN_DECISION_REQUIRED', stage: 'implementer' },
            )
          : undefined;
        sessionId = codexResult.sessionId;
        try {
          await assertProjectProfileAfter('post-implementer', () =>
            assertPostCodexStateUnchanged({
              runner,
              repositoryRoot: cwd,
              branch,
              head,
              dependencyMetadata,
              dependencyInputs,
              secretBaseline,
              implementerState,
              coreGitIndex: coreGitIndex.index ? coreGitIndex : undefined,
            }),
          );
          if (quality.docs)
            await assertDocsCandidate({
              runner,
              cwd,
              stage: 'post-implementer',
              profile: selectedProfile,
              protectedPaths: projectProfileReport?.files.map(({ path }) => path),
            });
          await assertRequiredGates({
            runner,
            cwd,
            stage: 'post-implementer',
            task,
            profile: selectedProfile,
          });
          if (selectedTaskMode === 'analysis') {
            const mutationFingerprint = await readAnalysisMutationFingerprint({
              runner,
              cwd,
              stage: 'analysis',
            });
            if (mutationFingerprint.hash !== analysisMutationBaseline.hash) {
              throw new AgentWorkflowError(
                msg('writer.analysisWrite'),
                { code: 'ANALYSIS_WORKING_TREE_WRITE', stage: 'analysis' },
              );
            }
            await assertQaStateUnchanged({
              runner,
              repositoryRoot: cwd,
              branch,
              head,
              dependencyMetadata,
              dependencyInputs,
              repositoryManifest: analysisRoundBaseline,
              prepared: checkPreparation,
              stage: 'analysis',
            });
            await assertAnalysisArtifactIntegrity(analysisArtifact, 'analysis');
          }
        } catch (integrityError) {
          if (!humanDecisionError) throw integrityError;
          // A change of the project profile stays the primary stop code; the
          // human decision is kept as an integrity violation.
          throw integrityError?.code === 'PROFILE_MODIFIED'
            ? appendIntegrityViolation(integrityError, humanDecisionError)
            : appendIntegrityViolation(humanDecisionError, integrityError);
        }
        if (humanDecisionError) throw humanDecisionError;
        // A rejected finding has no correction to prove.
        const corrected = proofFindings
          .map(({ findingId }) => findingId)
          .filter((id) =>
            codexResult.report.findingResponses.some(
              ({ findingId, status }) => findingId === id && status === 'CONFIRMED',
            ),
          );
        if (corrected.length > 0)
          correction = {
            findings: corrected,
            ...(await correctionDelta({
              runner,
              cwd,
              before: reviewedManifest,
              after: await readRepositoryManifest({ runner, cwd, stage: 'post-implementer' }),
              startedAt: reviewedAt,
            })),
          };
        await record(
          'writer-round',
          {
            round,
            status: codexResult.report.status,
            changes: codexResult.report.changes.length,
            findingResponses: codexResult.report.findingResponses.length,
          },
          'post-implementer',
        );
        if (routing) {
          const escalatedBy = await routingEscalation('post-implementer');
          if (escalatedBy) {
            applyRouting(escalatedBy);
            await record(
              'routing',
              { round, ...routingReport() },
              'post-implementer',
            );
          }
        }
        if (checkpointContext) {
          await saveCheckpoint({
            phase: 'implementer',
            round,
            tree: await readCheckpointTreeState({
              runner,
              cwd,
              stage: 'post-implementer',
            }),
            codexReport: codexResult.report,
          });
        }
      }
      let gateReport;
      let integrityReport;
      if (selectedTaskMode === 'implementation') {
        // Review only: the gates start from the working tree of the
        // preflight; a change since then stops the run before the first gate.
        if (reviewOnly)
          await assertProjectProfileAfter('checks', () =>
            assertQaStateUnchanged({
              runner,
              repositoryRoot: cwd,
              branch,
              head,
              dependencyMetadata,
              dependencyInputs,
              repositoryManifest: initialManifest,
              prepared: checkPreparation,
            }),
          );
        const beforeChecks = reviewOnly
          ? initialManifest
          : await readRepositoryManifest({
              runner,
              cwd,
              stage: 'checks',
            });
        await assertPackageManagerUnchanged({
          runner,
          repositoryRoot: cwd,
          prepared: checkPreparation,
          stage: 'checks',
        });
        let checks;
        let gateIndex = 0;
        try {
          checks = await timed('gates', () => runChecks({
            runner,
            repositoryRoot: cwd,
            checks: task.checks,
            profile: selectedProfile,
            output,
            environment: checkPreparation.environment,
            dockerHost: checkPreparation.dockerHost,
            verbose,
            onEvent: emit,
            onResult: async ({ name, result }) => {
              gateIndex += 1;
              const gateLog = await saveDiagnosticLog({
                runDirectory,
                relativePath: join(
                  'logs',
                  `round-${round}-gate-${String(gateIndex).padStart(2, '0')}.log`,
                ),
                label: `QUALITY GATE ${name}`,
                stdout: result.stdout,
                stderr: result.stderr,
                stage: 'checks',
              });
              diagnosticLogs.push(gateLog);
              roundDiagnosticLogs.push(gateLog);
              const passed = !(
                result.code !== 0 ||
                result.timedOut ||
                result.signal
              );
              if (!passed) lastDiagnosticLog = gateLog;
              await record(
                'gate',
                { round, index: gateIndex, name, passed },
                'checks',
              );
            },
            afterEach: async () =>
              assertQaStateUnchanged({
                runner,
                repositoryRoot: cwd,
                branch,
                head,
                dependencyMetadata,
                dependencyInputs,
                repositoryManifest: beforeChecks,
                prepared: checkPreparation,
              }),
          }));
        } catch (error) {
          let failure = error;
          try {
            await assertQaStateUnchanged({
              runner,
              repositoryRoot: cwd,
              branch,
              head,
              dependencyMetadata,
              dependencyInputs,
              repositoryManifest: beforeChecks,
              prepared: checkPreparation,
            });
          } catch (integrityError) {
            failure = appendIntegrityViolation(error, integrityError);
          }
          failure = await withImplementerStateViolation(failure, 'post-checks');
          throw await profileViolationFirst(failure, 'post-checks');
        }
        await assertProjectProfileAfter('post-checks', () =>
          assertQaStateUnchanged({
            runner,
            repositoryRoot: cwd,
            branch,
            head,
            dependencyMetadata,
            dependencyInputs,
            repositoryManifest: beforeChecks,
            prepared: checkPreparation,
          }),
        );
        await assertGitIdentityStable({
          runner,
          cwd,
          branch,
          head,
          stage: 'post-checks',
        });
        await assertNoNewSecrets({
          runner,
          cwd,
          baseline: secretBaseline,
          stage: 'post-checks',
        });
        const afterChecks = await readRepositoryManifest({
          runner,
          cwd,
          stage: 'checks',
        });
        if (beforeChecks.hash !== afterChecks.hash) {
          throw new AgentWorkflowError(
            msg('check.treeChangedStop'),
            { code: 'WORKING_TREE_CHANGED', stage: 'checks' },
          );
        }
        if (quality.docs)
          await assertDocsCandidate({
            runner,
            cwd,
            stage: 'post-checks',
            profile: selectedProfile,
            protectedPaths: projectProfileReport?.files.map(({ path }) => path),
          });
        await assertRequiredGates({
          runner,
          cwd,
          stage: 'post-checks',
          task,
          profile: selectedProfile,
        });
        gateReport = createTrustedGateReport(
          checks,
          task.checks,
          selectedProfile,
        );
        // The state after the gates, before the review; a resumed run
        // continues with the gates of this round.
        if (checkpointContext) {
          await saveCheckpoint({
            phase: 'checks',
            round,
            tree: await readCheckpointTreeState({
              runner,
              cwd,
              stage: 'post-checks',
              manifest: afterChecks.hash,
            }),
            codexReport: codexResult?.report ?? null,
          });
        }
      } else {
        const integrityStageId = `round-${round}:integrity`;
        const integrityStartedAt = monotonicNow();
        emit({
          type: 'stage:start',
          id: integrityStageId,
          badge: 'INTEGRITY',
          label: msg('stage.analysisChecks'),
        });
        integrityReport = createAnalysisIntegrityReport({
          npm: Boolean(npmProject),
        });
        validateAnalysisIntegrityReport(integrityReport);
        await record(
          'integrity',
          {
            round,
            checks: integrityReport.checks.map(({ name, status }) => ({
              name,
              status,
            })),
          },
          'analysis',
        );
        emit({
          type: 'stage:end',
          id: integrityStageId,
          badge: 'INTEGRITY',
          label: msg('stage.analysisChecks'),
          status: 'PASS',
          durationMs: monotonicNow() - integrityStartedAt,
          controlCount: integrityReport.checks.length,
        });
      }

      // Checks after the gates: the Git directory, the private index, the project profile
      // and the runner again after the gates, before the reviewer's snapshot
      // (or the report of a run without review).
      const assertStateStillUnchanged = (stage) =>
        implementerState
          ? assertProjectProfileAfter(stage, () =>
              assertImplementerStateStillUnchanged({
                runner,
                repositoryRoot: cwd,
                baseline: implementerState,
                // Built in the preflight for these providers; a missing one
                // stops the check (assertCoreGitIndexUnchanged).
                coreGitIndex: implementerState.git ? coreGitIndex : undefined,
                stage,
              }),
            )
          : assertFingerprintsUnchanged(stage);
      await assertStateStillUnchanged(
        selectedTaskMode === 'analysis' ? 'analysis' : 'post-checks',
      );

      // The gates are green on the corrected version. With the code as it was
      // reviewed and the new tests one of them must be red.
      if (correction) {
        const { findings, tests } = correction;
        const proofStage = {
          id: `round-${round}:regression-proof`,
          badge: 'INTEGRITY',
          label: msg('stage.regressionProof'),
        };
        const proofStartedAt = monotonicNow();
        const endProofStage = (status) =>
          emit({
            type: 'stage:end',
            ...proofStage,
            status,
            durationMs: monotonicNow() - proofStartedAt,
          });
        emit({ type: 'stage:start', ...proofStage });
        const corrected = await readRepositoryManifest({
          runner,
          cwd,
          stage: 'post-checks',
        });
        let outcome;
        try {
          outcome = await timed('gates', () => proveRegression({
            parent: processRunner,
            root: cwd,
            directory: join(tempRoot, `proof-${round}`),
            checks: task.checks,
            profile: selectedProfile,
            environment: checkPreparation.environment,
            dockerHost: checkPreparation.dockerHost,
            corrected,
            delta: correction,
          }));
        } catch (error) {
          endProofStage('FAIL');
          // With the name of the stage: the texts are those of any copy.
          throw await withImplementerStateViolation(
            new AgentWorkflowError(
              msg('proof.failed', {
                detail: error instanceof Error ? error.message : String(error),
              }),
              {
                code: error instanceof AgentWorkflowError ? error.code : 'PROCESS_FAILED',
                stage: 'post-checks',
              },
            ),
            'post-checks',
          );
        }
        const { detail, ...result } = outcome;
        regressionProofs.push({
          round,
          findings,
          tests,
          ...result,
          ...(detail ? { detail: cutMiddle(redactSensitive(detail), MAX_ERROR_BYTES) } : {}),
        });
        endProofStage(outcome.result === 'not-proven' ? 'FAIL' : 'PASS');
        const after = await readRepositoryManifest({
          runner,
          cwd,
          stage: 'post-checks',
        });
        if (after.hash !== corrected.hash)
          throw new AgentWorkflowError(msg('check.treeChangedStop'), {
            code: 'WORKING_TREE_CHANGED',
            stage: 'post-checks',
          });
        await assertStateStillUnchanged('post-checks');
        if (outcome.result === 'not-proven')
          throw new AgentWorkflowError(
            msg('proof.missing', {
              findings: findings.join(', '),
              reason: proofReason(outcome.reason),
            }),
            {
              code: 'REGRESSION_NOT_PROVEN',
              stage: 'post-checks',
              resume: msg('proof.resume'),
            },
          );
      }

      if (!quality.independentReviewRequired) {
        const review = skippedReviewAudit(quality);
        const roundReport = {
          round,
          taskMode: selectedTaskMode,
          quality,
          gates: gateReport,
          ...roundRoles({
            implementerOutput: codexResult.report,
            implementerExecution: implementerExecution,
            reviewerExecution: review,
          }),
          diagnostics: roundDiagnosticLogs,
        };
        rounds.push(roundReport);
        await saveJson(join(runDirectory, `round-${round}.json`), roundReport);
        await record(
          'result',
          { status: 'APPROVE', rounds: rounds.length, publicationApproved: false },
          'workflow',
        );
        const audits = roleAudits(review);
        report = {
          schemaVersion: 2,
          runId,
          startedAt,
          finishedAt: now().toISOString(),
          status: 'APPROVE',
          taskMode: selectedTaskMode,
          taskSchemaVersion: selectedProfile.taskSchema.version,
          quality,
          durationMs: Math.max(
            0,
            Math.round(monotonicNow() - workflowStartedAt),
          ),
          ...copyInputMetadata(),
          implementer: audits.implementer,
          reviewer: audits.reviewer,
          rounds,
          publicationApproved: false,
          reportPath,
          diagnostics: { logs: diagnosticLogs },
          approvalMeaning:
            msg('report.docsApproval'),
          nextStep: quality.remainingAssurance,
          ...routingFields(),
          ...promptGuidanceFields(),
          ...projectProfileFields(),
          ...runnerFields(),
          ...npmFields(),
          ...regressionProofFields(),
          ...usageFields(),
          ...checkpointFields(),
          ...ledgerFields(),
        };
        await saveJson(join(runDirectory, 'report.json'), report);
        break;
      }

      await assertFingerprintsUnchanged('snapshot');
      const snapshotStageId = `round-${round}:snapshot`;
      const snapshotStartedAt = monotonicNow();
      emit({
        type: 'stage:start',
        id: snapshotStageId,
        badge: 'SNAPSHOT',
        label:
          selectedTaskMode === 'analysis'
            ? msg('stage.analysisPackage')
            : msg('stage.isolatedCopy'),
      });
      const snapshot = await createSnapshot({
        runner,
        repositoryRoot: cwd,
        tempRoot,
        task,
        profile: selectedProfile,
        taskMode: selectedTaskMode,
        repositoryInstructions,
        round,
        gateReport,
        integrityReport,
        analysisArtifact,
        previousFindings: latestFindings,
        findingResponses: codexResult?.report.findingResponses ?? [],
      });
      reviewedHash = snapshot.sourceHash;
      // The round's snapshot field of the report (round-N.json).
      const snapshotSummary = {
        mode: selectedTaskMode,
        fileCount: snapshot.fileCount,
        totalBytes: snapshot.totalBytes,
        sourceHash: snapshot.sourceHash,
        ...(selectedTaskMode === 'implementation'
          ? { diffHash: snapshot.diffHash, minimal: false }
          : {
              manifestHash: snapshot.manifestHash,
              artifactHash: analysisArtifact.sha256,
              packageHash: snapshot.snapshotHash,
              minimal: true,
            }),
        readOnly: true,
      };
      await record('snapshot', { round, ...snapshotSummary }, 'snapshot');
      emit({
        type: 'stage:end',
        id: snapshotStageId,
        badge: 'SNAPSHOT',
        label:
          selectedTaskMode === 'analysis'
            ? msg('stage.analysisPackage')
            : msg('stage.isolatedCopy'),
        status: 'PASS',
        durationMs: monotonicNow() - snapshotStartedAt,
      });
      let claudeResult;
      let validatedClaudeReview;
      // With review lanes: the validated result of each lane, in profile
      // order, and the lanes' entries of the round report.
      let laneStage;
      if (reviewLanes) {
        laneStage = await timed('review', () => runReviewLaneStage({
          round,
          snapshot,
          analysisArtifact,
          roundDiagnosticLogs,
          assertStateStillUnchanged,
          withImplementerStateViolation,
        }));
        claudeResult = {};
        validatedClaudeReview = laneStage.review;
      } else {
        const attemptStarts = new Map();
        try {
          claudeResult = await timed('review', () => runClaudeReviewWithPolicy({
            runner,
            task,
            taskMode: selectedTaskMode,
            snapshot,
            analysisArtifact,
            timeoutMs: claudeTimeoutMs,
            verbose,
            profile: reviewPolicy.profile,
            reviewer,
            reviewAttempt: claudeReview,
            ...reviewerCredentialOptions,
            ...reviewerGuidanceOptions(),
            beforeAttempt: () =>
              assertReviewStateUnchanged({
                runner,
                repositoryRoot: cwd,
                branch,
                head,
                snapshot,
                analysisArtifact,
              }),
            afterAttempt: () =>
              assertReviewStateUnchanged({
                runner,
                repositoryRoot: cwd,
                branch,
                head,
                snapshot,
                analysisArtifact,
              }),
            onAttemptStart: (attempt) => {
              const id = `round-${round}:reviewer:${attempt.attempt}`;
              attemptStarts.set(attempt.attempt, monotonicNow());
              emit({
                type: 'stage:start',
                id,
                badge: 'REVIEWER',
                ...reviewerActor,
                model: attempt.requestedModel,
                effort: attempt.requestedEffort,
                attempt: attempt.attempt,
                attemptLimit: reviewPolicy.attempts.length,
                label: msg('stage.reviewAttempt', {
                  profile: reviewPolicy.profile,
                  model: attempt.requestedModel,
                  effort: attempt.requestedEffort,
                  attempt: attempt.attempt,
                }),
              });
            },
            onAttemptEnd: (attempt) => {
              const id = `round-${round}:reviewer:${attempt.attempt}`;
              emit({
                type: 'stage:end',
                id,
                badge: 'REVIEWER',
                ...reviewerActor,
                label: msg('stage.reviewAttempt', {
                  profile: reviewPolicy.profile,
                  model: attempt.requestedModel,
                  effort: attempt.requestedEffort,
                  attempt: attempt.attempt,
                }),
                status:
                  attempt.status === 'COMPLETED'
                    ? 'PASS'
                    : attempt.status === 'FALLBACK_ELIGIBLE'
                      ? 'FALLBACK'
                      : 'FAIL',
                durationMs:
                  monotonicNow() -
                  (attemptStarts.get(attempt.attempt) ?? monotonicNow()),
              });
            },
          }));
          reviewRuns.push(claudeResult.execution);
        } catch (error) {
          if (error?.reviewerExecution) reviewRuns.push(error.reviewerExecution);
          // The stop is recorded next; a failed write here leaves the review's
          // error the stop code (the report then carries a warning).
          await recordReviewAttempts(round, error?.reviewerExecution).catch(
            () => {},
          );
          throw await withImplementerStateViolation(error, 'post-review');
        }
        await recordReviewAttempts(round, claudeResult.execution);
        // The same checks again after the review, before the final report or
        // the next round's baseline.
        await assertStateStillUnchanged('post-review');
        const claudeLog = await saveDiagnosticLog({
          runDirectory,
          relativePath: join('logs', `round-${round}-claude.log`),
          label: msg('log.reviewerRound', { round }),
          stderr: claudeResult.stderr,
          stage: 'reviewer',
        });
        diagnosticLogs.push(claudeLog);
        roundDiagnosticLogs.push(claudeLog);
        validatedClaudeReview = validateClaudeReview(claudeResult.review, {
          taskMode: selectedTaskMode,
          expectedConfirmation: snapshot.expectedConfirmation,
          analysisHeadings: snapshot.analysisHeadings,
        });
      }
      if (selectedTaskMode === 'analysis') {
        integrityReport = createAnalysisIntegrityReport({
          postReview: true,
          npm: Boolean(npmProject),
        });
        validateAnalysisIntegrityReport(integrityReport, { postReview: true });
        await record(
          'integrity',
          {
            round,
            checks: integrityReport.checks.map(({ name, status }) => ({
              name,
              status,
            })),
          },
          'analysis',
        );
      }
      // With review lanes, every lane's findings get their ids against the
      // same known identities (a collision with an earlier round or another
      // lane stops the run; a repeated identity within one lane is
      // ambiguous), then one findingId is one finding (mergeLaneFindings).
      const reviewedFindings = laneStage
        ? mergeLaneFindings(
            laneStage.lanes.map(({ lane, review }) => {
              try {
                return {
                  lane: lane.id,
                  findings: assignFindingIds(
                    review.findings,
                    knownFindingIdentities,
                  ),
                };
              } catch (error) {
                throw reviewLaneFailure(error, lane.id);
              }
            }),
          )
        : assignFindingIds(
            validatedClaudeReview.findings,
            knownFindingIdentities,
          );
      claudeResult.review = {
        ...validatedClaudeReview,
        findings: reviewedFindings,
        ...(laneStage
          ? {}
          : { notReported: notReportedEntries(validatedClaudeReview) }),
      };
      latestFindings = reviewedFindings;
      latestNotReported = claudeResult.review.notReported;
      for (const finding of reviewedFindings) {
        findingHistory.set(finding.findingId, finding);
      }

      const roundReport = {
        round,
        taskMode: selectedTaskMode,
        quality,
        ...(selectedTaskMode === 'implementation'
          ? { gates: gateReport }
          : {
              integrity: integrityReport,
              analysisArtifact: codexResult.report.analysisArtifact,
            }),
        snapshot: snapshotSummary,
        // With review lanes: reviewer.output is the merged result and
        // reviewLanes holds each lane's execution.
        ...(laneStage ? { reviewLanes: laneStage.entries } : {}),
        // Review only: no writer output (implementer.output is null).
        ...roundRoles({
          ...(reviewOnly
            ? {}
            : {
                implementerOutput: codexResult.report,
                implementerExecution: implementerExecution,
              }),
          reviewerOutput: claudeResult.review,
          ...(laneStage ? {} : { reviewerExecution: claudeResult.execution }),
        }),
        diagnostics: roundDiagnosticLogs,
      };
      rounds.push(roundReport);
      await saveJson(join(runDirectory, `round-${round}.json`), roundReport);

      const unresolvedFindings = reviewedFindings.filter(({ severity }) =>
        UNRESOLVED_FINDING_SEVERITIES.has(severity),
      );
      await record(
        'findings',
        {
          round,
          verdict: claudeResult.review.verdict,
          findings: reviewedFindings.map(({ findingId, severity }) => ({
            findingId,
            severity,
          })),
          unresolved: unresolvedFindings.map(({ findingId }) => findingId),
        },
        'reviewer',
      );
      if (checkpointContext) {
        await saveCheckpoint({
          phase: 'review',
          round,
          tree: await readCheckpointTreeState({
            runner,
            cwd,
            stage: 'post-review',
          }),
          pending: unresolvedFindings,
        });
      }
      emit({
        type: 'activity',
        ...reviewerActor,
        entry: {
          type: 'SUMMARY',
          status: claudeResult.review.verdict,
          checks: claudeResult.review.checks.length,
          findings: ['BLOCKER', 'HIGH', 'MEDIUM', 'LOW'].map(
            (severity) =>
              reviewedFindings.filter(
                (finding) => finding.severity === severity,
              ).length,
          ),
        },
      });
      emit({
        type: 'findings',
        unresolved: Object.fromEntries(
          ['BLOCKER', 'HIGH', 'MEDIUM', 'LOW'].map((severity) => [
            severity,
            unresolvedFindings.filter(
              (finding) => finding.severity === severity,
            ).length,
          ]),
        ),
      });
      const latestResponses = latestResponseByFindingId(responseHistory);
      const dispute = unresolvedFindings.find(
        ({ findingId }) =>
          latestResponses.get(findingId)?.status === 'REJECTED',
      );
      if (dispute) {
        pendingFindings = unresolvedFindings;
        throw new AgentWorkflowError(
          msg('finding.dispute', { findingId: dispute.findingId }),
          { code: 'FINDING_DISPUTE', stage: 'reviewer' },
        );
      }

      if (unresolvedFindings.length === 0) {
        pendingFindings = [];
        if (selectedTaskMode === 'analysis') {
          await assertReviewStateUnchanged({
            runner,
            repositoryRoot: cwd,
            branch,
            head,
            snapshot,
            analysisArtifact,
          });
          for (const artifact of analysisArtifacts) {
            await assertAnalysisArtifactIntegrity(artifact, 'approve');
          }
        }
        // The runner once more, right before the final report.
        assertRunnerUnchanged(runnerFingerprint, 'post-review');
        await record(
          'result',
          { status: 'APPROVE', rounds: rounds.length, publicationApproved: false },
          'workflow',
        );
        report = {
          schemaVersion: 2,
          runId,
          startedAt,
          finishedAt: now().toISOString(),
          status: 'APPROVE',
          quality,
          taskMode: selectedTaskMode,
          ...runModeFields(),
          taskSchemaVersion: selectedProfile.taskSchema.version,
          durationMs: Math.max(
            0,
            Math.round(monotonicNow() - workflowStartedAt),
          ),
          branch,
          head,
          task: {
            path: task.path,
            sha256: task.hash,
            mode: selectedTaskMode,
            reviewFiles: task.reviewFiles.map(({ path }) => path),
          },
          ...roleAudits(reviewAudit(reviewPolicy.profile)),
          rounds,
          ...buildFindingState({
            history: findingHistory,
            responses: responseHistory,
            latest: latestFindings,
            pending: pendingFindings,
            notReported: latestNotReported,
          }),
          publicationApproved: false,
          reportPath,
          diagnostics: { logs: diagnosticLogs },
          ...(selectedTaskMode === 'analysis'
            ? {
                analysisArtifacts: publicAnalysisArtifacts(),
                approvalMeaning:
                  msg('report.analysisApproval'),
              }
            : {}),
          nextStep:
            msg('report.nextStep'),
          ...routingFields(),
          ...promptGuidanceFields(),
          ...projectProfileFields(),
          ...runnerFields(),
          ...npmFields(),
          ...regressionProofFields(),
          ...usageFields(),
          ...checkpointFields(),
          ...ledgerFields(),
        };
        await saveJson(join(runDirectory, 'report.json'), report);
        break;
      }
      pendingFindings = unresolvedFindings;
      // Review only: no writer corrects the findings; they stay in the
      // report (findings) for a human decision.
      if (reviewOnly) {
        throw new AgentWorkflowError(
          msg('run.reviewOnlyFindings', { count: unresolvedFindings.length }),
          { code: 'HUMAN_DECISION_REQUIRED', stage: 'reviewer' },
        );
      }
      if (round === maxRounds) {
        throw new AgentWorkflowError(
          msg('run.maxRounds', { maxRounds }),
          { code: 'MAX_ROUNDS', stage: 'reviewer' },
        );
      }
    }
  } catch (error) {
    let normalized =
      error instanceof AgentWorkflowError
        ? error
        : new AgentWorkflowError(
            redactSensitive(
              error instanceof Error ? error.message : String(error),
            ),
            { code: 'UNEXPECTED_ERROR' },
          );
    // A resumed run takes the Git directory as its new baseline, so every stop
    // that can be resumed compares it first, wherever the run stopped.
    if (isResumableStop(normalized) && !comparedFailures.has(normalized))
      normalized = await compareImplementerState(normalized, 'workflow');
    // Once the project profile's record is verified, every stop checks the
    // profile first: its change is the primary stop code. The runner's files
    // are checked on every stop after the first check: their change comes
    // before it.
    if (
      projectProfileReport &&
      normalized.code !== 'PROFILE_MODIFIED' &&
      normalized.code !== 'RUNNER_MODIFIED'
    ) {
      normalized = await profileViolationFirst(
        normalized,
        normalized.stage ?? 'workflow',
      );
    } else {
      normalized = runnerViolationFirst(
        normalized,
        normalized.stage ?? 'workflow',
      );
    }
    report = {
      schemaVersion: 2,
      runId,
      startedAt,
      finishedAt: now().toISOString(),
      status: 'STOPPED',
      quality,
      taskMode: selectedTaskMode ?? 'invalid',
      ...runModeFields(),
      ...(selectedProfile
        ? { taskSchemaVersion: selectedProfile.taskSchema.version }
        : {}),
      ...verifiedInputMetadata,
      durationMs: Math.max(0, Math.round(monotonicNow() - workflowStartedAt)),
      code: normalized.code,
      stage: normalized.stage,
      // The review lane whose result was missing or invalid.
      ...(typeof normalized.lane === 'string' ? { lane: normalized.lane } : {}),
      error: cutMiddle(redactSensitive(normalized.message), MAX_ERROR_BYTES),
      resume:
        normalized.resume ??
        (checkpointContext?.last && isResumableStop(normalized)
          ? msg('checkpoint.resumeHint', { runId })
          : msg('run.resume')),
      ...(quality?.independentReviewRequired === false
        ? {}
        : buildFindingState({
            history: findingHistory,
            responses: responseHistory,
            latest: latestFindings,
            pending: pendingFindings,
            notReported: latestNotReported,
          })),
      ...roleAudits(reviewAudit(reportReviewProfile())),
      publicationApproved: false,
      rounds,
      diagnostics: { logs: diagnosticLogs },
      ...(analysisArtifacts.length > 0
        ? { analysisArtifacts: publicAnalysisArtifacts() }
        : {}),
      ...routingFields(),
      ...promptGuidanceFields(),
      ...projectProfileFields(),
      ...runnerFields(),
      ...npmFields(),
      ...regressionProofFields(),
      ...usageFields(),
    };
    const unfinishedChecks = normalized.unfinishedIntegrityChecks ?? [];
    if (unfinishedChecks.length > 0)
      report.warnings = [
        msg('run.integrityUnfinished', { stages: unfinishedChecks.join(', ') }),
      ];
    // The stop is recorded in the signed checkpoint; after a stop that is
    // not resumable every run of the lineage is revoked in the state
    // directory. Neither write changes the stop code. When either fails,
    // the run fails closed: every run of the lineage is revoked and its
    // checkpoint removed, and the report carries a warning.
    if (checkpointContext) {
      let resumable = isResumableStop(normalized);
      let recordFailure;
      if (checkpointContext.last) {
        await writeCheckpointFile({
          runDirectory,
          key: checkpointContext.key,
          payload: {
            ...checkpointContext.last,
            // Source text that no later run will need.
            ...(!resumable && checkpointContext.last.correction ? { correction: null } : {}),
            stop: {
              code: normalized.code,
              stage: normalized.stage ?? null,
              resumable,
            },
          },
          stage: 'workflow',
        }).catch((error) => {
          recordFailure = error;
        });
      }
      if (!resumable || recordFailure) {
        await revokeCheckpointRuns({
          stateDirectory: checkpointContext.stateDirectory,
          runIds: checkpointContext.lineage,
        }).catch((error) => {
          recordFailure ??= error;
        });
      }
      if (recordFailure) {
        resumable = false;
        const kept = [];
        for (const lineageRunId of checkpointContext.lineage) {
          const path = join(
            checkpointContext.runsDirectory,
            lineageRunId,
            CHECKPOINT_FILE,
          );
          await unlink(path).catch((error) => {
            if (error?.code !== 'ENOENT') kept.push(lineageRunId);
          });
        }
        checkpointContext.last = undefined;
        report.resume = normalized.resume ?? msg('run.resume');
        report.warnings = [
          ...(report.warnings ?? []),
          msg(
            kept.length > 0
              ? 'checkpoint.neutralizeFailed'
              : 'checkpoint.stopRecordFailed',
            {
              detail: redactSensitive(
                recordFailure instanceof Error
                  ? recordFailure.message
                  : String(recordFailure),
              ),
              runIds: kept.join(', '),
            },
          ),
        ];
      }
      Object.assign(report, checkpointFields({ resumable }));
    }
    if (runDirectory) report.reportPath = reportPath;
    if (normalized.diagnostic && runDirectory) {
      const includeStdout = !['implementer', 'reviewer'].includes(
        normalized.stage,
      );
      lastDiagnosticLog = await saveDiagnosticLog({
        runDirectory,
        relativePath: join(
          'logs',
          `error-${String(normalized.stage ?? 'workflow').replace(/[^a-z0-9-]/gi, '-')}.log`,
        ),
        label: `${normalized.code} ${normalized.stage ?? 'workflow'}`,
        stdout: includeStdout ? normalized.diagnostic.stdout : '',
        stderr: normalized.diagnostic.stderr,
      }).catch(() => lastDiagnosticLog);
      if (lastDiagnosticLog && !diagnosticLogs.includes(lastDiagnosticLog)) {
        diagnosticLogs.push(lastDiagnosticLog);
      }
      report.diagnostics = { logs: diagnosticLogs };
    }
    if (lastDiagnosticLog) report.diagnosticLog = lastDiagnosticLog;
    if (normalized.report) report.partial = normalized.report;
    if (normalized.integrityViolations?.length) {
      report.integrityViolations = normalized.integrityViolations;
    }
    // The stop and the result end the ledger. They cannot change the stop
    // code: a write that fails here, or failed before, leaves a warning.
    if (ledger) {
      try {
        await record(
          'stop',
          {
            code: normalized.code,
            stage: normalized.stage ?? null,
            ...(report.lane === undefined ? {} : { lane: report.lane }),
            ...(report.checkpoint
              ? { resumable: report.checkpoint.resumable }
              : {}),
            integrityViolations: normalized.integrityViolations?.length ?? 0,
            ...(unfinishedChecks.length > 0
              ? { integrityUnfinished: unfinishedChecks }
              : {}),
          },
          'workflow',
        );
        await record(
          'result',
          { status: 'STOPPED', rounds: rounds.length, publicationApproved: false },
          'workflow',
        );
      } catch {
        // ledger.failed is set; the warning follows.
      }
      if (ledger.failed)
        report.warnings = [...(report.warnings ?? []), msg('ledger.incomplete')];
      Object.assign(report, ledgerFields());
    }
    if (runDirectory) {
      await saveJson(join(runDirectory, 'report.json'), report).catch(() => {});
    }
    normalized.report = report;
    workflowError = normalized;
  } finally {
    await removeCoreGitIndex(coreGitIndex).catch(() => {});
    if (tempRoot) {
      try {
        await cleanup(tempRoot, runId, selectedProfile);
      } catch (error) {
        const hadWorkflowError = Boolean(workflowError);
        const warning = msg('cleanup.failed', {
          detail: redactSensitive(
            error instanceof Error ? error.message : String(error),
          ),
        });
        if (workflowError) {
          report.warnings = [...(report.warnings ?? []), warning];
          workflowError.report = report;
        } else {
          const completedReport = report;
          // The ledger ended with the completed result: the stop and the
          // new result follow it; a failed write leaves a warning.
          const warnings = [warning];
          if (ledger) {
            try {
              await record(
                'stop',
                { code: 'CLEANUP_FAILED', stage: 'cleanup', integrityViolations: 0 },
                'cleanup',
              );
              await record(
                'result',
                { status: 'STOPPED', rounds: rounds.length, publicationApproved: false },
                'cleanup',
              );
            } catch {
              warnings.push(msg('ledger.incomplete'));
            }
          }
          report = {
            schemaVersion: 2,
            runId,
            startedAt,
            finishedAt: now().toISOString(),
            status: 'STOPPED',
            quality,
            taskMode: selectedTaskMode ?? 'invalid',
            ...(selectedProfile
              ? { taskSchemaVersion: selectedProfile.taskSchema.version }
              : {}),
            ...verifiedInputMetadata,
            durationMs: Math.max(
              0,
              Math.round(monotonicNow() - workflowStartedAt),
            ),
            code: 'CLEANUP_FAILED',
            stage: 'cleanup',
            error: warning,
            warnings,
            partial: completedReport,
            rounds,
            ...(quality?.independentReviewRequired === false
              ? {}
              : buildFindingState({
                  history: findingHistory,
                  responses: responseHistory,
                  latest: latestFindings,
                  pending: pendingFindings,
                  notReported: latestNotReported,
                })),
            ...roleAudits(reviewAudit(reportReviewProfile())),
            publicationApproved: false,
            reportPath,
            diagnostics: { logs: diagnosticLogs },
            ...(analysisArtifacts.length > 0
              ? { analysisArtifacts: publicAnalysisArtifacts() }
              : {}),
            ...routingFields(),
            ...promptGuidanceFields(),
            ...projectProfileFields(),
            ...runnerFields(),
            ...npmFields(),
            ...regressionProofFields(),
            ...usageFields(),
            ...ledgerFields(),
          };
          workflowError = new AgentWorkflowError(warning, {
            code: 'CLEANUP_FAILED',
            stage: 'cleanup',
            report,
          });
        }
        if (runDirectory) {
          await saveJson(join(runDirectory, 'report.json'), report).catch(
            () => {},
          );
        }
        if (!hadWorkflowError) throw workflowError;
      }
    }
  }
  if (workflowError) {
    emit({ type: 'result', report, reportPath: report.reportPath });
    throw workflowError;
  }
  emit({ type: 'result', report, reportPath });
  return report;
}

export const internal = {
  profileLocale,
  assertDocsCandidate,
  assertRequiredGates,
  BLOCKED_PACKAGE_MANAGERS,
  DEPENDENCY_INPUT_NAMES,
  MAX_DIFF_BYTES,
  MAX_ANALYSIS_ARTIFACT_BYTES,
  MAX_COREPACK_CACHE_BYTES,
  MAX_COREPACK_CACHE_ENTRIES,
  MAX_DEPENDENCY_METADATA_FILE_BYTES,
  MAX_DEPENDENCY_METADATA_TOTAL_BYTES,
  MAX_DEPENDENCY_INPUT_TOTAL_BYTES,
  MAX_GIT_PATH_LIST_BYTES,
  OPTIONAL_DEPENDENCY_METADATA_PATHS,
  REQUIRED_DEPENDENCY_METADATA_PATHS,
  SOL_PHASE_OWNERSHIP_CONTRACT,
  ANALYSIS_COMPLETENESS_SENTINEL,
  ANALYSIS_FINDING_FILE,
  ANALYSIS_POST_REVIEW_CHECKS,
  STATE_DIRECTORY,
  // ringi: the project profile file and the preflight steps ringi doctor
  // shares with the runner.
  PROJECT_PROFILE_FILE,
  WORKING_BRANCHES_BLOCKED,
  assertImplementerRepositoryLayout,
  assertNoStagedChanges,
  assertProjectProfileUnchanged,
  // The runner's own files (RUNNER_MODIFIED) and their location
  // (ringi doctor: runner-location).
  RUNNER_ROOT,
  // ringi hook: the usage of both reviews of a subagent or a turn.
  addUsage,
  assertRunnerUnchanged,
  readRunnerFingerprint,
  environmentReport,
  readBranch,
  readUncommittedProjectProfileFiles,
  roleProvider,
  validatePinnedCorepackIntegrity,
  assertDependencyMetadataUnchanged,
  assertDependencyInputsUnchanged,
  assertNoNewSecrets,
  assertPreparedCorepackCacheUnchanged,
  assertAnalysisArtifactIntegrity,
  cleanupOwnedTemp,
  classifyClaudeFallbackReason,
  codexPrompt,
  codexSchema,
  claudePrompt,
  claudeSchema,
  copyPinnedCorepackCache,
  appendIntegrityViolation,
  buildFindingPolicy,
  buildFindingReport,
  buildFindingState,
  buildReviewAudit,
  createCheckEnvironment,
  createTrustedGateReport,
  createAnalysisIntegrityReport,
  createAgentCommandGuards,
  createDependencyInputFingerprint,
  createDependencyMetadataFingerprint,
  createIsolatedCodexEnvironment,
  createIsolatedCheckEnvironment,
  createGitGuard,
  createPackageManagerGuards,
  createRunId,
  establishSecretBaseline,
  findingFingerprint,
  findingIdFor,
  assignFindingIds,
  mergeLaneFindings,
  isReviewLaneFocus,
  normalizeReviewLanePaths,
  // ringi ci: the path matching of review lanes and the name checks of the
  // docs candidate rule, for the classifier of a diff.
  reviewLanePathsMatch,
  asciiLowerCase,
  hasAsciiFoldingCharacter,
  docsPolicyExcludes,
  // ringi ci review: the section names of the generated task.
  taskSchemaRoles,
  diffFileSections,
  reviewLanePackages,
  // scripts/probes/cli-check.mjs starts a reviewer with it.
  reviewerEnvironment,
  reviewerPrompt,
  fullDiff,
  isDependencyInputPath,
  listRepositoryPaths,
  manifestHash,
  allowedPnpmInvocations,
  assertCheckPrograms,
  checkNpmProject,
  checkProjectDependencies,
  checkImplementerSandbox,
  assertSupportedPnpmVersion,
  MINIMUM_PNPM_VERSION,
  parsePinnedPnpmSpecification,
  readRepositoryManifest,
  inspectRepositoryPath,
  copyManifestToSnapshot,
  createReviewContextDirectory,
  writeReviewContextFile,
  readAnalysisMutationFingerprint,
  readNpmProject,
  readPackageManager,
  readPinnedPnpmVersion,
  readOptionalLocalDockerHost,
  resolveReviewProfile,
  resolveRunnerProfile,
  resolveSolEffort,
  resolveTaskMode,
  resolveCorepackHome,
  requiredRun,
  runClaudeReview,
  runClaudeReviewWithPolicy,
  runCodexRound,
  runChecks,
  runSandboxCheck,
  safeAgentEnvironment,
  verifyInstalledDependencyState,
  validateClaudeReview,
  validateCodexReport,
  validateTrustedGateReport,
  validateAnalysisIntegrityReport,
  validateFullAnalysis,
  walkCorepackTree,
  withCoreGitIndex,
};
