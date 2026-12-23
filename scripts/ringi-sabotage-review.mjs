// ringi sabotage --review: would the reviewer of the profile find the planted
// bugs that survived the gates? Each review is an ordinary review-only run of
// the core on the temporary copy, first without a bug, then with one at a
// time. The reviewer is told nothing: its prompt is the one of ringi run
// --review-only, and the reports of the earlier reviews are removed.
//
// Only a valid answer of the reviewer counts. A review that did not start, was
// killed, ran out of time or gave an invalid answer stops the measurement and
// has no outcome. When --review-profiles compares several profiles, such a
// review ends only the reviews of its own profile, which then has no result.
import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  AgentWorkflowError,
  internal,
  isResumableStop,
  loadProjectProfile,
  resolveReviewProfile,
  runAgentReviewLoop,
} from './agent-review-loop-lib.mjs';
import { readState, stateDifference, stopped } from './ringi-copy.mjs';
import { applyMutation, selectMutations } from './ringi-sabotage-mutations.mjs';

export const OUTCOMES = ['found', 'noticed', 'missed', 'unclear'];
// The most severe first.
const SEVERITIES = ['BLOCKER', 'HIGH', 'MEDIUM', 'LOW'];
// How far from a line that a finding names the bug may be, and how many lines
// a range may have to name a place at all.
const NEAR_LINES = 3;
const MAX_RANGE_LINES = 20;
// Answers of a reviewer that the core refuses, next to the codes of
// isResumableStop.
const INVALID_ANSWER_CODES = [
  'AMBIGUOUS_FINDING_IDENTITY',
  'FINDING_ID_COLLISION',
  'FINDING_ID_MISMATCH',
];

// The lines that the location of a finding names, as [first, last]: "12",
// "line 12", "lines 12-15 and 40", "L12", "a.mjs:12:5" (5 is a column), and
// "linia 12" or "wiersze 12-15" of a Polish review. A number in quoted code is
// no line.
export function locationLines(location) {
  const text = location.replace(/`([^`]*)`/g, (_, code) =>
    /^(?:[\w./@-]+:|L|lines?\s+)?\d+(?:[-\u2013:]\d+)*$/i.test(code.trim()) ? code : ' … ',
  );
  const range = String.raw`\d+(?:\s*(?:[-\u2013]|to|do)\s*L?\d+)?`;
  const list = String.raw`(${range}(?:\s*(?:,|and|,\s*and|i|oraz)\s*${range})*)(?![\w.]*\w`;
  // A number at the start or after ": " can also count something: "2 callers".
  const named = new RegExp(
    String.raw`(?:\b(?:lines?|lini\p{L}*|wiersz\p{L}*)\s*(?:(?:from|od|nr|no\.?)\s*)?|\bL|(?<!\d):(?=\d))${list})` +
      String.raw`|(?:^\s*|(?<!\d):\s+)${list}|\s*%|\s*[-\u2013]\s*L?\d|\s*(?!(?:in|of|at|inside|within|w|we)\s)\p{L})`,
    'giu',
  );
  return [...text.matchAll(named)].flatMap(([, line, bare]) =>
    [...(line ?? bare).matchAll(/(\d+)(?:\s*(?:[-\u2013]|to|do)\s*L?(\d+))?/gi)].map(
      ([, first, last]) => [Number(first), Number(last ?? first)],
    ),
  );
}

// The function, method or class around a line, { name, line }: the nearest
// declaration above it (or on it) that is less indented.
export function enclosing(source, line) {
  const lines = source.split(/\r?\n/);
  const indentOf = (text) => /^\s*/.exec(text)[0].length;
  // Is the parenthesis at a column the start of the parameters of a function?
  const isFunction = (index, column) => {
    let depth = 0;
    for (let row = index, at = column; row < lines.length; row += 1, at = 0)
      for (; at < lines[row].length; at += 1) {
        if (lines[row][at] === '(') depth += 1;
        else if (lines[row][at] === ')' && (depth -= 1) === 0)
          return /^\s*(?:\{|=>|:(?!.*[;?]).*(?:\{|=>|[<|&]$))/.test(lines[row].slice(at + 1, at + 201));
      }
    return false;
  };
  let limit = indentOf(lines[line - 1]) + 1;
  for (let index = line - 1; index >= 0; index -= 1) {
    const text = lines[index];
    if (!text.trim() || indentOf(text) >= limit || /^\s*[)\]}]/.test(text)) continue;
    limit = indentOf(text);
    const [, name] =
      /\b(?:function\s*\*?|class)\s+([\w$]+)/.exec(text) ??
      /\b(?:const|let|var)\s+([\w$]+)[^=]*=\s*(?:async\s*)?(?:function\b|[\w$]+\s*=>)/.exec(text) ??
      [
        /\b(?:const|let|var)\s+([\w$]+)[^=]*=\s*(?:async\s*)?\(/.exec(text),
        /^\s*(?:(?:static|async|get|set|public|private|protected|override)\s+)*[*#]?([\w$]+)\s*\(/.exec(text),
      ].find((head) => head && isFunction(index, head.index + head[0].length - 1)) ??
      [];
    if (name && !['if', 'for', 'while', 'switch', 'catch', 'with'].includes(name))
      return { name, line: index + 1 };
  }
  return undefined;
}

// The lines of the source that a text quotes: a whole line of code, or a piece
// of code in backticks. A text that is in more than one line names none.
export function quotedLines(text, source) {
  const plain = (value) => value.replace(/\s+/g, ' ').trim();
  const lines = source.split(/\r?\n/).map(plain);
  const quoted = new Set();
  for (const [, code] of text.matchAll(/`([^`]+)`/g)) {
    const piece = plain(code);
    const matches = [...lines.keys()].filter((index) => lines[index].includes(piece));
    if (piece.length >= 5 && /[^\w$]/.test(piece) && matches.length === 1)
      quoted.add(matches[0] + 1);
  }
  // The longest first: a line can be a part of another one.
  let rest = plain(text);
  const whole = new Set(lines.filter((line) => line.length >= 10));
  for (const line of [...whole].sort((one, other) => other.length - one.length)) {
    if (!rest.includes(line)) continue;
    rest = rest.replaceAll(line, '\n');
    if (lines.indexOf(line) === lines.lastIndexOf(line)) quoted.add(lines.indexOf(line) + 1);
  }
  return quoted;
}

// Does the finding point at the place of the bug? source: the file as it was
// reviewed. See docs/sabotage.md.
export function pointsAt(finding, bug, source) {
  if (finding.file !== bug.path.normalize('NFC')) return false;
  const quoted = quotedLines(`${finding.location}\n${finding.anchor}`, source);
  if (quoted.has(bug.line)) return true;
  const ranges = locationLines(finding.location);
  if (ranges.length > 0)
    return ranges.some(
      ([first, last]) =>
        last - first < MAX_RANGE_LINES &&
        bug.line >= first - NEAR_LINES &&
        bug.line <= last + NEAR_LINES,
    );
  const around = enclosing(source, bug.line);
  // A quoted declaration names the function, any other quote its own line.
  if (quoted.size > 0) return [...quoted].every((line) => line === around?.line);
  return around !== undefined && finding.anchor.split(/[^\w$]+/).includes(around.name);
}

// The outcome for one bug. before and after are the review without the bug and
// the one with it: { findings, notReported, source, line }, with the file as it
// was reviewed and the line of the bug in it. The reviewer may criticize the
// same place without the bug too, and not always with the same severity; then
// only a finding that is two levels more severe shows that it saw the bug. An
// entry in notReported counts there as a finding with the severity LOW. For the
// bug itself such an entry is never found, at most noticed.
export function judge({ bug, before, after }) {
  const points = (entry, { source, line }) => pointsAt(entry, { path: bug.path, line }, source);
  const rank = ({ severity }) => SEVERITIES.indexOf(severity);
  const mostSevere = (entries) => entries.sort((one, other) => rank(one) - rank(other))[0];
  const known = (entry) =>
    mostSevere(
      [
        ...before.findings,
        ...before.notReported.map((other) => ({ ...other, severity: 'LOW' })),
      ].filter(
        (other) =>
          points(other, before) ||
          ['file', 'anchor', 'location'].every((key) => other[key] === entry[key]),
      ),
    );
  const finding = mostSevere(
    after.findings.filter((entry) => entry.severity !== 'LOW' && points(entry, after)),
  );
  if (finding) {
    const earlier = known(finding);
    const seen = !earlier || rank(earlier) - rank(finding) >= 2;
    return { review: seen ? 'found' : 'unclear', finding };
  }
  const notReported = after.notReported.find((entry) => points(entry, after));
  if (!notReported) return { review: 'missed' };
  return { review: known(notReported) ? 'unclear' : 'noticed', notReported };
}

// The model calls for a number of bugs: { calls, most }. most counts the
// fallback attempts and a routing that escalates. names: the review profiles
// to compare; the calls are those of all of them.
export function plannedReviews(profile, task, bugs, names) {
  if (!task.quality.independentReviewRequired)
    throw stopped(
      `The task class ${JSON.stringify(task.taskClass)} has no independent review, so --review has no reviewer to ask.`,
      'INVALID_TASK',
      'preflight',
      'Run ringi sabotage without --review, or use a task class with a review.',
    );
  const { reviewer, reviewLanes, routing } = profile;
  const lanesOf = (rule) => {
    const chosen = rule?.reviewLanes;
    if (!reviewLanes) return [{}];
    return Array.isArray(chosen)
      ? reviewLanes.filter(({ id }) => chosen.includes(id))
      : reviewLanes;
  };
  const rules = routing?.rules ?? {};
  const own = Object.hasOwn(rules, task.taskClass) ? rules[task.taskClass] : undefined;
  const possible = [own, ...(own?.escalate ?? []).map(({ to }) => rules[to])];
  // The core gives a named profile precedence over a routing rule, but not
  // over the profile of a lane.
  const fixed = names && possible.flatMap(lanesOf).find((lane) => lane.profile !== undefined);
  if (fixed)
    throw stopped(
      `The review lane ${JSON.stringify(fixed.id)} always uses its own review profile ${JSON.stringify(fixed.profile)}, so --review-profiles cannot compare other profiles in it.`,
      'INVALID_CONFIGURATION',
      'preflight',
      'Run ringi sabotage --review without --review-profiles, or remove the profile of the lane in ringi.config.mjs.',
    );
  const total = { calls: 0, most: 0 };
  for (const name of names ?? [undefined]) {
    const attempts = possible.map((rule) =>
      lanesOf(rule).map((lane) => {
        const policy = resolveReviewProfile(lane.profile ?? name ?? rule?.reviewProfile, reviewer);
        return policy.fallbackAllowed ? policy.attempts.length : 1;
      }),
    );
    total.calls += (bugs + 1) * attempts[0].length;
    total.most +=
      (bugs + 1) *
      Math.max(...attempts.map((lanes) => lanes.reduce((sum, value) => sum + value, 0)));
  }
  return total;
}

// Gives at most max of the bugs in survivors to the reviewer, or to each of
// the review profiles in names, one profile after the other. clean: the state
// of the copy without a bug. Returns the reviewed bugs and runs, one entry per
// profile, without names a single one:
// - outcomes: the outcome of each reviewed bug (a Map), with the models that
//   answered (answeredBy);
// - unchanged: the number of findings without a bug;
// - answers: the models that answered, once per answer;
// - failure: the error that left this profile without a result;
// - usage, and durationMs, the time of its model calls.
export async function reviewBugs({
  git, copy, clean: cleanState, profile, task, sources, survivors, max, names, environment, note,
}) {
  const bugs = selectMutations(survivors, max);
  const runs = (names ?? [undefined]).map((name) => ({
    name,
    outcomes: new Map(),
    unchanged: null,
    answers: [],
    failure: undefined,
    usage: { calls: 0, callsWithCost: 0, costUsd: null, inputTokens: null, outputTokens: null },
    durationMs: 0,
  }));
  if (bugs.length === 0) return { bugs, runs };
  const loaded = await loadProjectProfile({ repositoryRoot: copy });
  const { calls, most } = plannedReviews(profile, task, bugs.length, names);
  const times = `${calls} times${most > calls ? ` (at most ${most})` : ''}`;
  const parts = `once without a bug and once for each of ${bugs.length} bug${bugs.length === 1 ? '' : 's'} that survived`;
  note(
    names
      ? `the reviewers are called ${times} in all, for each of ${names.length} profiles ${parts}`
      : `the reviewer is called ${times}: ${parts}`,
  );
  const reviewWith = async (run) => {
    const { name, usage } = run;
    const prefix = name === undefined ? '' : `${name}: `;
    const add = (key, ...values) => {
      const known = values.filter((value) => Number.isFinite(value) && value >= 0);
      if (known.length > 0)
        usage[key] = known.reduce((sum, value) => sum + value, usage[key] ?? 0);
      return known.length > 0;
    };
    const claudeReview = (options) =>
      internal.runClaudeReview({
        ...options,
        runner: {
          ...options.runner,
          async run(...parameters) {
            usage.calls += 1;
            const startedAt = performance.now();
            let result;
            try {
              result = await options.runner.run(...parameters);
            } finally {
              run.durationMs += performance.now() - startedAt;
            }
            let answer;
            try {
              answer = JSON.parse(result.stdout);
            } catch {
              // The core refuses such an answer, or its provider reads it.
            }
            const tokens = answer?.usage;
            if (add('costUsd', answer?.total_cost_usd)) usage.callsWithCost += 1;
            add(
              'inputTokens',
              tokens?.input_tokens,
              tokens?.cache_creation_input_tokens,
              tokens?.cache_read_input_tokens,
            );
            add('outputTokens', tokens?.output_tokens);
            return result;
          },
        },
      });
    // One review of the copy as it is now: its findings, its notReported entries
    // and the models that answered.
    const review = async (what) => {
      const answered = (report, findings) => {
        const answeredBy = report.reviewer.runs
          .filter(({ completed }) => completed)
          .map(({ completed, fallbackUsed }) => ({ ...completed, fallback: fallbackUsed }));
        run.answers.push(...answeredBy);
        return { findings, notReported: report.findings.notReported, answeredBy };
      };
      try {
        const report = await runAgentReviewLoop({
          ...loaded,
          runner: git,
          output: { write() {} },
          repositoryRoot: copy,
          invocationCwd: copy,
          taskPath: task.path,
          reviewOnly: true,
          reviewProfile: name,
          sourceEnvironment: environment,
          claudeReview,
        });
        return answered(report, []);
      } catch (error) {
        const report = error instanceof AgentWorkflowError ? error.report : undefined;
        const unresolved = report?.findings?.unresolved ?? [];
        if (
          report?.code === 'HUMAN_DECISION_REQUIRED' &&
          report.stage === 'reviewer' &&
          unresolved.length > 0 &&
          !report.integrityViolations?.length
        )
          return answered(report, unresolved.map(({ finding }) => finding));
        const own =
          name !== undefined &&
          !git.isCancelled() &&
          error?.stage === 'reviewer' &&
          !error.integrityViolations?.length &&
          (isResumableStop(error) || INVALID_ANSWER_CODES.includes(error.code));
        if (!(error instanceof AgentWorkflowError)) throw error;
        const failure = stopped(
          `The review ${what} has no result${own ? '' : ', so nothing was measured'}. ${error.message}`,
          error.code,
          error.stage,
        );
        if (own) run.failure = failure;
        throw failure;
      } finally {
        // The next reviewer must not find the reports of this one.
        await rm(join(copy, internal.STATE_DIRECTORY), { recursive: true, force: true });
      }
    };

    const clean = await review('without a bug');
    run.unchanged = clean.findings.length;
    note(`${prefix}review without a bug done, ${run.unchanged} finding${run.unchanged === 1 ? '' : 's'}`);
    for (const [index, bug] of bugs.entries()) {
      const { content, source } = sources.get(bug.path);
      const file = join(copy, bug.path);
      const planted = applyMutation(source, bug);
      await writeFile(file, planted);
      let reviewed;
      try {
        reviewed = await review(`of bug ${index + 1}`);
      } finally {
        await writeFile(file, content);
      }
      const outcome = judge({
        bug,
        before: { ...clean, source, line: bug.line },
        after: { ...reviewed, source: planted, line: bug.line },
      });
      run.outcomes.set(bug, { ...outcome, answeredBy: reviewed.answeredBy });
      note(`${prefix}review ${index + 1}/${bugs.length} ${outcome.review}`);
    }
  };

  for (const [index, run] of runs.entries()) {
    try {
      await reviewWith(run);
    } catch (error) {
      let stop = error;
      if (error === run.failure) {
        run.outcomes.clear();
        run.unchanged = null;
        run.answers = [];
        note(`${run.name}: no result, ${error.code}. ${error.message}`);
        // What a failed review left behind must not reach the next profile.
        const changed = stateDifference(cleanState, await readState(git, copy, 'checks'));
        if (changed === undefined) continue;
        stop = stopped(
          `The copy changed during a review (${changed}), so nothing was measured.`,
          'WORKING_TREE_CHANGED',
          'checks',
        );
      }
      noteUsage(runs.slice(0, index + 1), note);
      throw stop;
    }
  }
  return { bugs, runs };
}

// What the reviews used, after a stop.
export function noteUsage(runs, note) {
  for (const { name, usage } of runs)
    note(`${name === undefined ? '' : `${name}: `}used until the stop: ${usageText(usage)}`);
}

// The numbers of one run of reviewBugs.
export function reviewSummary({ outcomes, usage }) {
  const count = (value) => [...outcomes.values()].filter(({ review }) => review === value).length;
  return {
    ...Object.fromEntries(OUTCOMES.map((outcome) => [outcome, count(outcome)])),
    ...usage,
  };
}

const number = (value) => (value === null ? 'not reported' : value.toLocaleString('en-US'));

// "0.42 USD"
export const costText = ({ calls, callsWithCost, costUsd }) =>
  costUsd === null
    ? 'not reported'
    : `${costUsd.toFixed(2)} USD${callsWithCost < calls ? ` (reported for ${callsWithCost} of them)` : ''}`;

// "81,000 in, 2,300 out"
export const tokensText = ({ inputTokens, outputTokens }) =>
  inputTokens === null && outputTokens === null
    ? 'not reported'
    : `${number(inputTokens)} in, ${number(outputTokens)} out`;

// "4 model calls, 0.42 USD, 81,000 input and 2,300 output tokens"
export function usageText(usage) {
  const { calls, costUsd, inputTokens, outputTokens } = usage;
  const cost = costUsd === null ? 'cost not reported' : costText(usage);
  const tokens =
    inputTokens === null && outputTokens === null
      ? 'tokens not reported'
      : `${number(inputTokens)} input and ${number(outputTokens)} output tokens`;
  return `${calls} model call${calls === 1 ? '' : 's'}, ${cost}, ${tokens}`;
}
