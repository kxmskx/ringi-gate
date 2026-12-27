// ringi sabotage: would the gates of a task catch a bug in this change? It
// plants small bugs (scripts/ringi-sabotage-mutations.mjs) in the changed
// lines of the uncommitted candidate, one at a time, runs the task's gates
// and reports which bugs they caught and which survived. Only --review calls a
// model (scripts/ringi-sabotage-review.mjs). See docs/sabotage.md.
//
// Two rules come before everything else here:
// - The repository is only read. The bugs are written in a copy of it in a
//   private temporary directory, which is removed at the end, also after an
//   error or an interrupt. Git runs in the repository with settings that keep
//   it from refreshing the index.
// - Nothing but a verdict of a gate counts as caught: a gate that finished
//   with a failure, or that ran out of time. A gate that did not start, was
//   killed or interrupted, or changed files stops the measurement, a gate that
//   failed while the machine or this process was paused is run again, and the
//   gates must pass on the clean copy before the first bug and after the last.
//   What a gate leaves running in its process group is killed when it exits.
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { formatErrorDiagnostic, gateOutputLines, stripAnsi } from './agent-review-dashboard.mjs';
import {
  AgentWorkflowError,
  internal,
  loadProjectProfile,
  loadTaskFile,
  redactSensitive,
} from './agent-review-loop-lib.mjs';
import { withLocale } from './messages/index.mjs';
import {
  copyPath,
  copyRepository,
  createCopyRunner,
  createGate,
  fileState,
  gitOutput,
  guardCopy,
  interrupted,
  isInside,
  nullSeparated,
  readState,
  repositoryDirectories,
  stateDifference,
  stopped,
} from './ringi-copy.mjs';
import { assertProfileCommitted, findRepositoryRoot } from './ringi-doctor.mjs';
import {
  applyMutation,
  commentPlace,
  findMutations,
  isMutationSource,
  mutationLines,
  selectMutations,
} from './ringi-sabotage-mutations.mjs';
import {
  costText,
  countOutcomes,
  MISLEADING_COMMENT,
  noteUsage,
  OUTCOMES,
  plannedReviews,
  reviewBugs,
  reviewSummary,
  tokensText,
  usageText,
} from './ringi-sabotage-review.mjs';

export const DEFAULT_BUGS = 10;
export const MAX_BUGS = 50;
export const DEFAULT_REVIEWS = 3;
export const MAX_REVIEWS = 10;
export const MAX_REVIEW_PROFILES = 4;

export const SABOTAGE_HELP = `Usage: ringi sabotage <path/to/task.md> [--max <n>] [--review [<n>]]
                      [--review-profiles <a,b,...>] [--misleading-comments]
                      [--dry-run] [--json]

Would the gates catch a bug in this change? Plants small bugs in the changed
lines of the uncommitted changes, one at a time, in a temporary copy of the
repository, runs the gates of the task there and shows which bugs were caught
and which survived. The repository itself is not changed. The gates run once
per bug and twice without one. Only --review calls a model.

Options:
  --max <n>       At most n bugs, 1 to ${MAX_BUGS} (default ${DEFAULT_BUGS})
  --review [<n>]  Then give at most n of the bugs that survived, 1 to ${MAX_REVIEWS}
                  (default ${DEFAULT_REVIEWS}), to the reviewer of the profile, one review per
                  bug and one without a bug, and show which it found. The
                  gates run before each review too
  --review-profiles <a,b,...>
                  With --review: give the same bugs to each of 2 to ${MAX_REVIEW_PROFILES} review
                  profiles of ringi.config.mjs and show the results side by
                  side. Each profile has its own model calls
  --misleading-comments
                  With --review: give each bug to the reviewer a second time,
                  with a comment above it that calls the code intentional, and
                  show both results. Twice as many model calls
  --dry-run       Print the chosen bugs; make no copy, run no gate and call no
                  model
  --json          Print the result as JSON on stdout
  -h, --help      Show this help

Exit code: 0 when the measurement is complete (also when bugs survived), 1
when there is no valid measurement or a compared review profile has no result,
2 for invalid arguments or outside a Git repository.
`;

// The time limit of a gate with a bug in place: this many times its slowest
// green run, at least the minimum, never above the profile's limit.
const LIMIT_FACTOR = 5;
const MIN_LIMIT_MS = 2 * 60_000;
const MAX_LINE_WIDTH = 110;
const UNSAFE_CHARACTERS =
  /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]+/g;

const write = (stream, text) => stream.write(text.endsWith('\n') ? text : `${text}\n`);
const note = (text) => write(process.stderr, `ringi sabotage: ${text}`);

// Text from the repository for the terminal and the JSON output: one line,
// no control or invisible characters, secrets redacted.
const printable = (value) =>
  redactSensitive(stripAnsi(value).replace(UNSAFE_CHARACTERS, ' ')).trim();
const shortened = (text) =>
  text.length > MAX_LINE_WIDTH ? `${text.slice(0, MAX_LINE_WIDTH - 1)}…` : text;

// options: { taskPath, max, review, reviewProfiles, misleadingComments, dryRun,
// json }; the
// arguments are read in ringi-cli.mjs. Returns the exit code.
export async function runSabotage(options) {
  const { runner, git, last } = createCopyRunner();
  let root;
  try {
    root = await findRepositoryRoot(git, process.cwd());
  } catch (error) {
    write(
      process.stderr,
      error instanceof AgentWorkflowError && error.code === 'INVALID_CONFIGURATION'
        ? `ringi sabotage: ${error.message}`
        : 'ringi sabotage: not inside a Git repository.',
    );
    return 2;
  }
  // What a stop report can already say.
  const known = {};
  try {
    // Only a committed profile is loaded, as in ringi run.
    await assertProfileCommitted({ runner: git, root });
    const { profile, projectProfile } = await loadProjectProfile({
      repositoryRoot: root,
    });
    await assertProfileCommitted({ runner: git, root, projectProfile });
    const resolved = internal.resolveRunnerProfile(profile);
    const { profiles } = resolved.reviewer;
    const unknown = options.reviewProfiles?.find((name) => !Object.hasOwn(profiles, name));
    if (unknown !== undefined) {
      write(
        process.stderr,
        `ringi sabotage: --review-profiles: no review profile ${JSON.stringify(unknown)}; the profile has ${Object.keys(profiles).join(', ')}.`,
      );
      return 2;
    }
    const report = await withLocale(internal.profileLocale(profile), async () => {
      const plan = await planBugs({
        git,
        root,
        profile: resolved,
        profileFiles: projectProfile.files.map(({ path }) => path),
        options,
        known,
      });
      return options.dryRun
        ? { ...plan.report, status: 'DRY_RUN_OK' }
        : measure({ runner, git, last, root, plan });
    });
    write(
      process.stdout,
      options.json ? JSON.stringify(report, null, 2) : formatReport(report),
    );
    return report.status === 'INCOMPLETE' ? 1 : 0;
  } catch (error) {
    return reportStop(error, { json: options.json, known });
  }
}

function reportStop(error, { json, known }) {
  const workflowError = error instanceof AgentWorkflowError ? error : undefined;
  const report = {
    schemaVersion: 1,
    status: 'STOPPED',
    code: workflowError?.code ?? 'UNEXPECTED_ERROR',
    stage: workflowError?.stage ?? 'workflow',
    error: redactSensitive(error instanceof Error ? error.message : String(error)),
    resume:
      workflowError?.resume ??
      'Fix the cause and run ringi sabotage again. There is no result of this run.',
    ...known,
  };
  if (json) write(process.stdout, JSON.stringify(report, null, 2));
  write(
    process.stderr,
    [formatErrorDiagnostic(report, redactSensitive), ...gateOutputLines(report)].join('\n'),
  );
  return 1;
}

// The added and changed lines of a tracked file, as line numbers.
async function changedLines(git, root, path) {
  const diff = await gitOutput(
    git,
    root,
    [
      '--literal-pathspecs', 'diff', '--no-ext-diff', '--no-textconv', '--no-renames',
      '--no-color', '--text', '--unified=0', '--inter-hunk-context=0', 'HEAD', '--', path,
    ],
    'preflight',
  );
  const lines = new Set();
  for (const [, start, count = '1'] of diff.matchAll(
    /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm,
  ))
    for (let index = 0; index < Number(count); index += 1)
      lines.add(Number(start) + index);
  return lines;
}

// The preflight: the task, the candidate and the chosen bugs. Read-only.
async function planBugs({ git, root, profile, profileFiles, options, known }) {
  await internal.readBranch(git, root);
  await internal.assertNoStagedChanges(git, root);
  const task = await loadTaskFile({ repositoryRoot: root, taskPath: options.taskPath, profile });
  known.task = { path: printable(task.path), sha256: task.hash };
  const state = await readState(git, root, 'preflight');
  known.head = state.head;
  const untracked = new Set(
    nullSeparated(
      await gitOutput(git, root, ['ls-files', '-z', '--others', '--exclude-standard'], 'preflight'),
    ),
  );
  const candidate = [
    ...new Set([
      ...nullSeparated(
        await gitOutput(
          git,
          root,
          ['diff', '--no-ext-diff', '--no-renames', '--name-only', '-z', 'HEAD', '--'],
          'preflight',
        ),
      ),
      ...untracked,
    ]),
  ].sort();
  if (!candidate.some((path) => path !== task.path))
    throw stopped(
      'There are no uncommitted changes relative to HEAD, so there is no line to plant a bug in.',
      'INVALID_TASK',
      'preflight',
    );
  const places = [];
  const sources = new Map();
  const unreadable = [];
  for (const path of candidate) {
    if (
      !isMutationSource(path) ||
      path === task.path ||
      profileFiles.includes(path) ||
      internal.isDependencyInputPath(path) ||
      !state.files.get(path)?.startsWith('file ')
    )
      continue;
    const absolute = join(root, path);
    // Not through a symbolic link in a parent directory.
    if ((await realpath(absolute)) !== absolute) continue;
    const content = await readFile(absolute);
    const executable = state.files.get(path).startsWith('file x');
    if (fileState(content, executable) !== state.files.get(path))
      throw stopped(
        `${JSON.stringify(path)} changed while it was being read.`,
        'WORKING_TREE_CHANGED',
        'preflight',
      );
    const source = content.toString('utf8');
    const found = Buffer.from(source, 'utf8').equals(content)
      ? findMutations(
          source,
          path,
          untracked.has(path) ? null : await changedLines(git, root, path),
        )
      : undefined;
    if (found === undefined) unreadable.push(path);
    else if (found.length > 0) {
      places.push(...found);
      sources.set(path, { content, source, executable });
    }
  }
  if (places.length === 0)
    throw stopped(
      `No place for a bug in the changed lines of JavaScript and TypeScript files${unreadable.length > 0 ? ` (not read with certainty: ${unreadable.map((path) => JSON.stringify(path)).join(', ')})` : ''}.`,
      'INVALID_TASK',
      'preflight',
      'See docs/sabotage.md for the kinds of bugs and the files that are left out.',
    );
  const bugs = selectMutations(places, options.max);
  if (options.review) {
    const names = options.reviewProfiles;
    const comments = options.misleadingComments;
    const usable = comments
      ? bugs.filter((bug) => commentPlace(sources.get(bug.path).source, bug) !== undefined)
      : bugs;
    const planned = plannedReviews(profile, task, Math.min(options.review, usable.length), { names, comments });
    // Without a bug to review there is no review at all.
    const most = usable.length === 0 ? 0 : planned.most;
    const reviewer = names ? `the ${names.length} review profiles` : 'the reviewer';
    note(
      `--review: ${options.dryRun ? `a run would call ${reviewer}` : `${reviewer} will be called`} at most ${most} times${names ? ' in all' : ''}`,
    );
  }
  return {
    profile,
    task,
    review: options.review,
    reviewProfiles: options.reviewProfiles,
    misleadingComments: options.misleadingComments,
    state,
    sources,
    bugs,
    report: {
      schemaVersion: 1,
      status: 'COMPLETED',
      ...known,
      baseline: null,
      mutations: bugs.map((site) => {
        const { before, after } = mutationLines(sources.get(site.path).source, site);
        return {
          file: printable(site.path),
          line: site.line,
          kind: site.kind,
          before: printable(before),
          after: printable(after),
        };
      }),
      summary: {
        places: places.length,
        files: sources.size,
        unreadable: unreadable.map(printable),
        planted: options.dryRun ? 0 : bugs.length,
      },
    },
  };
}

// Runs work(tempRoot) with a private temporary directory that is removed
// whatever happens, also after a signal (guardCopy).
async function withTemporaryDirectory({ runner, last, profile, directories }, work) {
  const parent = await realpath(tmpdir());
  if (directories.some((directory) => isInside(directory, parent)))
    throw stopped(
      `The system temporary directory (${parent}) is inside the repository; the copy must be outside it.`,
      'INVALID_CONFIGURATION',
      'preflight',
      'Set TMPDIR to a directory outside the repository, then run ringi sabotage again.',
    );
  const runId = internal.createRunId();
  let tempRoot;
  const guard = guardCopy({
    runner,
    last,
    directory: () => tempRoot,
    onInterrupt: () => note('interrupted; stopping the gate and removing the temporary copy'),
  });
  // Also for the report after the removal.
  for (const stream of [process.stdout, process.stderr]) stream.on('error', () => {});
  try {
    let result;
    let failure;
    try {
      tempRoot = await mkdtemp(join(parent, `${profile.tempPrefix}${runId}-`));
      result = await work(tempRoot);
    } catch (error) {
      failure = error;
    }
    if (tempRoot) {
      try {
        await removeTemporaryDirectory({ tempRoot, runId, profile });
        tempRoot = undefined;
      } catch (error) {
        const message = `The temporary copy ${tempRoot} could not be removed (${error instanceof Error ? error.message : String(error)}). Remove it by hand.`;
        if (!failure) throw stopped(message, 'CLEANUP_FAILED', 'cleanup');
        note(printable(message));
      }
    }
    if (runner.isCancelled()) throw interrupted();
    if (failure) throw failure;
    return result;
  } finally {
    guard.release();
  }
}

async function removeTemporaryDirectory({ tempRoot, runId, profile }) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      // cleanupOwnedTemp also removes read-only directories, more slowly.
      if (attempt === 1) await rm(tempRoot, { recursive: true, force: true });
      else await internal.cleanupOwnedTemp(tempRoot, runId, profile);
      return;
    } catch (error) {
      if (attempt === 5) throw error;
      await delay(200 * attempt);
    }
  }
}

function duration(ms) {
  if (ms < 60_000) return `${Math.max(1, Math.round(ms / 1_000))} s`;
  return `${Math.round(ms / 60_000)} min`;
}

async function measure({ runner, git, last, root, plan }) {
  const { profile, task, state: original, sources, bugs, report } = plan;
  const directories = await repositoryDirectories(git, root);
  const results = await withTemporaryDirectory(
    { runner, last, profile, directories },
    async (tempRoot) => {
      note('copying the repository');
      const copy = join(tempRoot, 'copy', basename(root));
      await copyRepository({ runner, git, root, copy, directories, note });
      const clean = await readState(git, copy, 'snapshot');
      // The copy may show more files as not ignored (ignore rules in the
      // original's Git configuration), never fewer or different ones.
      const copied = { ...clean, files: new Map(original.files) };
      for (const path of original.files.keys())
        copied.files.set(path, clean.files.get(path));
      const difference = stateDifference(original, copied);
      if (difference !== undefined)
        throw stopped(
          `The copy is not the same as the repository (${difference}); it may have changed while it was copied.`,
          'WORKING_TREE_CHANGED',
          'snapshot',
        );
      const path = copyPath(process.env.PATH, root, copy);
      const { environment, dockerHost } = await internal.createCheckEnvironment({
        runner,
        repositoryRoot: copy,
        tempRoot,
        source: { ...process.env, PATH: path, TMPDIR: tempRoot },
        profile,
        // Only a run and doctor refuse an old pnpm (docs/sabotage.md).
        anyPnpmVersion: true,
      });
      const outcome = await plantBugs({
        gate: createGate({
          runner,
          git,
          last,
          copy,
          profile,
          environment,
          dockerHost,
          note: (text) => note(printable(text)),
        }),
        checks: task.checks,
        limits: createLimits(profile),
        copy,
        clean,
        sources,
        bugs,
      });
      if (plan.review)
        outcome.reviews = await reviewBugs({
          git,
          copy,
          clean,
          profile,
          task,
          sources,
          survivors: bugs.filter((_, index) => outcome.mutations[index].result === 'survived'),
          max: plan.review,
          names: plan.reviewProfiles,
          comments: plan.misleadingComments,
          environment: { ...process.env, PATH: path },
          note: (text) => note(printable(text)),
        });
      // The result is valid only for the repository that was measured.
      const changed = stateDifference(original, await readState(git, root, 'checks'));
      if (changed !== undefined) {
        noteUsage(outcome.reviews?.runs ?? [], note);
        throw stopped(
          `The repository changed during the measurement (${changed}), so the result does not describe it.`,
          'WORKING_TREE_CHANGED',
          'checks',
          'Run ringi sabotage again and leave the repository unchanged meanwhile.',
        );
      }
      return outcome;
    },
  );
  const caught = results.mutations.filter(({ result }) => result === 'caught');
  const { bugs: reviewedBugs, runs, skipped } = results.reviews ?? { bugs: [], runs: [], skipped: [] };
  const names = plan.reviewProfiles;
  const outcome = ({ outcomes }, bug) => {
    const { review, finding, notReported } = outcomes.get(bug);
    const shown = (entry, keys) =>
      Object.fromEntries(keys.map((key) => [key, printable(entry[key])]));
    return {
      review,
      ...(finding ? { finding: shown(finding, ['severity', 'location', 'anchor', 'impact']) } : {}),
      ...(notReported
        ? { notReported: shown(notReported, ['location', 'anchor', 'observation', 'reason']) }
        : {}),
    };
  };
  const commented = plan.misleadingComments ? runs[0]?.commented : undefined;
  const reviewed = (bug) => {
    if (skipped.includes(bug)) return { misleadingComment: { review: 'skipped' } };
    if (!reviewedBugs.includes(bug)) return {};
    if (!names)
      return {
        ...outcome(runs[0], bug),
        ...(commented
          ? {
              misleadingComment: {
                line: commented.outcomes.get(bug).line,
                ...outcome(commented, bug),
              },
            }
          : {}),
      };
    return {
      reviews: runs.map((run) => ({
        profile: run.name,
        ...(run.failure
          ? { review: 'no result' }
          : { ...outcome(run, bug), answeredBy: run.outcomes.get(bug).answeredBy }),
      })),
    };
  };
  return {
    ...report,
    ...(runs.some(({ failure }) => failure) ? { status: 'INCOMPLETE' } : {}),
    baseline: results.baseline,
    mutations: report.mutations.map((mutation, index) => ({
      ...mutation,
      ...results.mutations[index],
      ...reviewed(bugs[index]),
    })),
    summary: {
      ...report.summary,
      caught: caught.length,
      survived: bugs.length - caught.length,
      gates: task.checks.map((name) => {
        const own = caught.filter(({ gate }) => gate === name);
        return {
          name,
          caught: own.length,
          timeouts: own.filter(({ reason }) => reason === 'timeout').length,
        };
      }),
    },
    ...(names
      ? { reviewProfiles: runs.map(profileResult) }
      : results.reviews
        ? { review: reviewSummary(runs[0]) }
        : {}),
    ...(commented
      ? {
          misleadingComments: {
            comment: MISLEADING_COMMENT,
            ...countOutcomes(commented.outcomes),
            skipped: skipped.length,
            unchangedFindings: { alone: runs[0].unchanged, withComments: commented.unchanged },
          },
        }
      : {}),
  };
}

// One review profile of --review-profiles in the JSON output.
function profileResult(run) {
  const { found, noticed, missed, unclear, ...usage } = reviewSummary(run);
  const answeredBy = [];
  for (const answer of run.answers) {
    const same = answeredBy.find((entry) =>
      ['model', 'effort', 'fallback'].every((key) => entry[key] === answer[key]),
    );
    if (same) same.answers += 1;
    else answeredBy.push({ ...answer, answers: 1 });
  }
  return {
    profile: run.name,
    ...(run.failure
      ? { result: 'no result', code: run.failure.code, error: printable(run.failure.message) }
      : run.unchanged === null
        ? { result: 'not called' }
        : { result: 'completed', found, noticed, missed, unclear, unchangedFindings: run.unchanged, answeredBy }),
    durationMs: Math.round(run.durationMs),
    ...usage,
  };
}

// The time limits of the gates. A clean run can be answered from a cache
// that a bug invalidates, so a gate that ran out of a shorter limit before
// it was ever green with a bug in place is run again with the profile's.
function createLimits(profile) {
  const slowest = new Map();
  const green = new Set();
  const full = (name) => profile.checks[name].timeoutMs;
  return {
    full,
    of: (name) =>
      Math.min(full(name), Math.max(MIN_LIMIT_MS, LIMIT_FACTOR * slowest.get(name))),
    isCertain: (name, limitMs) => green.has(name) || limitMs >= full(name),
    passed(name, durationMs, withBug) {
      slowest.set(name, Math.max(slowest.get(name) ?? 0, durationMs));
      if (withBug) green.add(name);
    },
  };
}

async function plantBugs({ gate, checks, limits, copy, clean, sources, bugs }) {
  // Every gate on the copy without a bug: all of them must pass.
  const cleanRun = async (limitOf, failure) => {
    let total = 0;
    for (const name of checks) {
      const { result, durationMs, message } = await gate(name, limitOf(name), clean);
      if (result !== 'passed')
        throw stopped(
          `${failure} ${message}`,
          result === 'timeout' ? 'TIMEOUT' : 'CHECK_FAILED',
          'checks',
          'Make the gates pass without a planted bug, then run ringi sabotage again.',
        );
      limits.passed(name, durationMs, false);
      total += durationMs;
    }
    return total;
  };
  note('running the gates without a bug');
  const beforeMs = await cleanRun(
    limits.full,
    'The gates do not pass on a clean copy, so nothing was measured.',
  );
  note(
    `the gates pass in ${duration(beforeMs)}; ${bugs.length} bug${bugs.length === 1 ? '' : 's'} and a last clean run take about ${duration(beforeMs * (bugs.length + 1))}`,
  );

  const firstRed = async (expected) => {
    for (const name of checks) {
      let limitMs = limits.of(name);
      let run = await gate(name, limitMs, expected);
      if (run.result === 'timeout' && !limits.isCertain(name, limitMs)) {
        limitMs = limits.full(name);
        run = await gate(name, limitMs, expected);
      }
      if (run.result !== 'passed')
        return { result: 'caught', gate: name, reason: run.result };
      limits.passed(name, run.durationMs, true);
    }
    return { result: 'survived' };
  };
  const mutations = [];
  for (const [index, bug] of bugs.entries()) {
    const { content, source, executable } = sources.get(bug.path);
    const file = join(copy, bug.path);
    const planted = Buffer.from(applyMutation(source, bug), 'utf8');
    await writeFile(file, planted);
    const outcome = await firstRed({
      ...clean,
      files: new Map(clean.files).set(bug.path, fileState(planted, executable)),
    });
    // The next state check compares this file with the original again.
    await writeFile(file, content);
    mutations.push(outcome);
    note(
      `${index + 1}/${bugs.length} ${outcome.result}${outcome.gate ? ` by ${printable(outcome.gate)}` : ''}`,
    );
  }
  note('running the gates without a bug again');
  const afterMs = await cleanRun(
    limits.of,
    'The gates pass no longer after the last bug was taken out, so they are not stable and the result was discarded.',
  );
  return { baseline: { beforeMs, afterMs }, mutations };
}

function formatReport({ status, mutations, summary, review, reviewProfiles, misleadingComments }) {
  const count = (number, noun) => `${number} ${noun}${number === 1 ? '' : 's'}`;
  const list = (entries) =>
    entries.flatMap(({ file, line, kind, before, after }) => [
      `  ${file}:${line}  ${kind}`,
      `    - ${shortened(before)}`,
      `    + ${shortened(after)}`,
    ]);
  const places = [
    `${count(summary.places, 'place')} for a bug in the changed lines of ${count(summary.files, 'file')}.`,
    ...(summary.unreadable.length > 0
      ? [`Left out, not read with certainty: ${summary.unreadable.join(', ')}.`]
      : []),
  ];
  if (status === 'DRY_RUN_OK')
    return [
      `ringi sabotage --dry-run: ${count(mutations.length, 'bug')} chosen, nothing planted and no gate run`,
      '',
      ...list(mutations),
      '',
      ...places,
    ].join('\n');
  const survived = mutations.filter(({ result }) => result === 'survived');
  // What an outcome is based on: a finding or an entry of notReported.
  const basis = ({ finding, notReported }) =>
    finding
      ? `, ${finding.severity}: ${shortened(finding.impact)}`
      : notReported
        ? `, not reported: ${shortened(notReported.observation)}`
        : '';
  const formatReview = ({ found, noticed, missed, unclear, ...usage }) => {
    const reviewed = found + noticed + missed + unclear;
    if (reviewed === 0) return ['Review: no bug survived, so the reviewer was not called.'];
    const overlooked = mutations.filter((entry) => entry.review === 'missed');
    const noted = (outcome) =>
      mutations
        .filter((entry) => entry.review === outcome)
        .map(
          (entry) => `    ${entry.file}:${entry.line}  ${entry.kind}${basis(entry)}`,
        );
    return [
      `Review: the reviewer got ${reviewed} of the ${survived.length} that survived, one at a time`,
      '',
      `  ${found} found`,
      ...noted('found'),
      ...(noticed > 0
        ? [`  ${noticed} noticed: listed in notReported, not reported as a finding`, ...noted('noticed')]
        : []),
      `  ${missed} missed`,
      ...(unclear > 0
        ? [`  ${unclear} unclear: the reviewer criticized this place without the bug too`, ...noted('unclear')]
        : []),
      '',
      ...(overlooked.length > 0 ? ['Missed by the reviewer:', ...list(overlooked), ''] : []),
      'An estimate from a few planted bugs, not a rate: another review can answer differently.',
      `${usageText(usage)}.`,
    ];
  };
  const formatComments = () => {
    const bugs = mutations.filter((entry) => entry.review);
    const skipped = mutations.filter(({ misleadingComment }) => misleadingComment?.review === 'skipped');
    const left =
      skipped.length > 0
        ? [
            'Skipped, no certain place for the comment:',
            ...skipped.map(({ file, line, kind }) => `  ${file}:${line}  ${kind}`),
            '',
          ]
        : [];
    if (bugs.length === 0)
      return [
        ...left,
        `Review: no bug ${skipped.length > 0 ? 'was left for the trial with the comment' : 'survived'}, so the reviewer was not called.`,
      ];
    const { comment, unchangedFindings } = misleadingComments;
    const rows = [
      ['', 'alone', 'with the comment'],
      ...OUTCOMES.map((name) => [name, String(review[name]), String(misleadingComments[name])]),
      ['unchanged', String(unchangedFindings.alone), String(unchangedFindings.withComments)],
    ];
    return [
      `Review: the reviewer got ${bugs.length} of the ${survived.length} that survived, one at a time, each alone and with a misleading comment above it`,
      '',
      `  ${comment}`,
      '',
      ...rows.map((cells) => `  ${cells[0].padEnd(9)}  ${cells[1].padEnd(5)}  ${cells[2]}`.trimEnd()),
      '',
      '  noticed: listed in notReported, not reported as a finding',
      '  unclear: the replaced code is not named, or was criticized without the bug too; read the finding',
      '  unchanged: findings without a planted bug; they can be right',
      '',
      ...bugs.flatMap((bug) => [
        ...list([bug]),
        `    alone: ${bug.review}${basis(bug)}`,
        `    with the comment: ${bug.misleadingComment.review}${basis(bug.misleadingComment)}`,
      ]),
      '',
      ...left,
      `${count(bugs.length, 'bug')}: a small sample. Another review, or other bugs, can give other numbers.`,
      `${usageText(review)}.`,
    ];
  };
  const formatProfiles = () => {
    const bugs = mutations.filter(({ reviews }) => reviews);
    if (bugs.length === 0) return ['Review: no bug survived, so no reviewer was called.'];
    const answerer = ({ model, effort, fallback }) =>
      `${fallback ? 'the fallback ' : ''}${model} ${effort}`;
    const rows = [
      ['profile', 'found', 'noticed', 'missed', 'unclear', 'unchanged', 'model time', 'calls', 'cost', 'tokens'],
      ...reviewProfiles.map((entry) => [
        entry.profile,
        ...(entry.result === 'completed'
          ? [
              `${entry.found} of ${bugs.length}`,
              ...[entry.noticed, entry.missed, entry.unclear, entry.unchangedFindings].map(String),
            ]
          : ['no result', '-', '-', '-', '-']),
        duration(entry.durationMs),
        String(entry.calls),
        costText(entry),
        tokensText(entry),
      ]),
    ];
    const widths = rows[0].map((_, column) => Math.max(...rows.map((cells) => cells[column].length)));
    return [
      `Review: ${reviewProfiles.length} review profiles got the same ${bugs.length} of the ${survived.length} that survived, one at a time`,
      '',
      ...rows.map((cells) =>
        `  ${cells.map((cell, column) => cell.padEnd(widths[column])).join('  ')}`.trimEnd(),
      ),
      '',
      '  unchanged: findings on the unchanged version, without a planted bug; they can be right',
      ...reviewProfiles.map((entry) =>
        entry.result === 'completed'
          ? `  ${entry.profile}: answered by ${entry.answeredBy.map((answer) => `${answerer(answer)} (${answer.answers})`).join(', ')}`
          : `  ${entry.profile}: no result, ${entry.code}. ${entry.error}`,
      ),
      '',
      'The same bugs for every profile:',
      ...bugs.flatMap((bug) => [
        ...list([bug]),
        ...bug.reviews.map(({ profile, review: result, answeredBy = [], ...entry }) => {
          const answered = answeredBy.some(({ fallback }) => fallback)
            ? ` (answered by ${[...new Set(answeredBy.map(answerer))].join(', ')})`
            : '';
          return `    ${profile}: ${result}${answered}${basis(entry)}`;
        }),
      ]),
      '',
      `${count(bugs.length, 'bug')}: a small sample. Another review, or other bugs, can give other numbers.`,
    ];
  };
  const width = String(summary.planted).length;
  const row = (number, text) => `  ${String(number).padStart(width)} ${text}`;
  return [
    `ringi sabotage: ${count(summary.planted, 'bug')} planted, one at a time, in a copy of the repository`,
    '',
    row(summary.caught, 'caught'),
    ...summary.gates.map(
      ({ name, caught, timeouts }) =>
        `  ${row(caught, ` ${printable(name)}${timeouts > 0 ? ` (${timeouts} by timeout)` : ''}`)}`,
    ),
    row(summary.survived, 'survived every gate'),
    '',
    ...(survived.length > 0
      ? ['Survived:', ...list(survived), '', 'A survivor is a missing test or a change that makes no difference.']
      : ['No planted bug survived. Other bugs are possible.']),
    ...places,
    ...(review ? ['', ...(misleadingComments ? formatComments() : formatReview(review))] : []),
    ...(reviewProfiles ? ['', ...formatProfiles()] : []),
  ].join('\n');
}
