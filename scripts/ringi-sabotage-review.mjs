// ringi sabotage --review: would the reviewer of the profile find the planted
// bugs that survived the gates? Each review is an ordinary review-only run of
// the core on the temporary copy, first without a bug, then with one at a
// time. The reviewer is told nothing: its prompt is the one of ringi run
// --review-only, and the reports of the earlier reviews are removed.
//
// Only a valid answer of the reviewer counts. A review that did not start, was
// killed, ran out of time or gave an invalid answer stops the measurement and
// has no outcome.
import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  AgentWorkflowError,
  internal,
  loadProjectProfile,
  resolveReviewProfile,
  runAgentReviewLoop,
} from './agent-review-loop-lib.mjs';
import { stopped } from './ringi-copy.mjs';
import { applyMutation, selectMutations } from './ringi-sabotage-mutations.mjs';

// The most severe first.
const SEVERITIES = ['BLOCKER', 'HIGH', 'MEDIUM', 'LOW'];
// How far from a line that a finding names the bug may be, and how many lines
// a range may have to name a place at all.
const NEAR_LINES = 3;
const MAX_RANGE_LINES = 20;

// The lines that the location of a finding names, as [first, last]: "12",
// "line 12", "lines 12-15 and 40", "L12", "a.mjs:12:5" (5 is a column), and
// "linia 12" or "wiersze 12-15" of a Polish review. A number in quoted code is
// no line.
export function locationLines(location) {
  const text = location.replace(/`([^`]*)`/g, (_, code) =>
    /^(?:[\w./@-]+:|L|lines?\s+)?\d+(?:[-\u2013:]\d+)*$/i.test(code.trim()) ? code : ' … ',
  );
  const range = String.raw`\d+(?:\s*[-\u2013]\s*L?\d+)?`;
  const named = new RegExp(
    String.raw`(?:^\s*|\b(?:lines?|lini\p{L}*|wiersz\p{L}*)\s*|\bL|(?<!\d):\s*)(${range}(?:\s*(?:,|and|,\s*and)\s*${range})*)(?![\w.]*\w)`,
    'giu',
  );
  return [...text.matchAll(named)].flatMap(([, list]) =>
    [...list.matchAll(/(\d+)(?:\s*[-\u2013]\s*L?(\d+))?/gi)].map(([, first, last]) => [
      Number(first),
      Number(last ?? first),
    ]),
  );
}

// The function, method or class around a line, { name, line }: the nearest
// declaration above it (or on it) that is less indented.
export function enclosing(source, line) {
  const lines = source.split(/\r?\n/);
  const indentOf = (text) => /^\s*/.exec(text)[0].length;
  let limit = indentOf(lines[line - 1]) + 1;
  for (let index = line - 1; index >= 0; index -= 1) {
    const text = lines[index];
    if (!text.trim() || indentOf(text) >= limit) continue;
    limit = indentOf(text);
    const [, name] =
      /\b(?:function\s*\*?|class)\s+([\w$]+)/.exec(text) ??
      /\b(?:const|let|var)\s+([\w$]+)[^=]*=\s*(?:async\s*)?(?:function\b|\(|[\w$]+\s*=>)/.exec(text) ??
      /^\s*(?:(?:static|async|get|set|public|private|protected|override)\s+)*[*#]?([\w$]+)\s*\([^)]*\)\s*(?::[^{]+)?\{/.exec(text) ??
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

// The outcome for one bug. The reviewer may criticize the same place without
// the bug too, and not always with the same severity; then only a finding that
// is two levels more severe shows that it saw the bug.
export function judge({ clean, findings, bug, source, planted }) {
  const rank = ({ severity }) => SEVERITIES.indexOf(severity);
  const mostSevere = (entries) => entries.sort((one, other) => rank(one) - rank(other))[0];
  const finding = mostSevere(findings.filter((entry) => pointsAt(entry, bug, planted)));
  if (!finding || finding.severity === 'LOW') return { review: 'missed' };
  const before = mostSevere(
    clean.filter(
      (entry) =>
        pointsAt(entry, bug, source) ||
        ['file', 'anchor', 'location'].every((key) => entry[key] === finding[key]),
    ),
  );
  const seen = !before || rank(before) - rank(finding) >= 2;
  return { review: seen ? 'found' : 'unclear', finding };
}

// The model calls for a number of bugs: { calls, most }. most counts the
// fallback attempts and a routing that escalates.
export function plannedReviews(profile, task, bugs) {
  if (!task.quality.independentReviewRequired)
    throw stopped(
      `The task class ${JSON.stringify(task.taskClass)} has no independent review, so --review has no reviewer to ask.`,
      'INVALID_TASK',
      'preflight',
      'Run ringi sabotage without --review, or use a task class with a review.',
    );
  const { reviewer, reviewLanes, routing } = profile;
  const perReview = (rule) => {
    const chosen = rule?.reviewLanes;
    const lanes = !reviewLanes
      ? [{}]
      : Array.isArray(chosen)
        ? reviewLanes.filter(({ id }) => chosen.includes(id))
        : reviewLanes;
    const attempts = lanes.map(({ profile: own }) => {
      const policy = resolveReviewProfile(own ?? rule?.reviewProfile, reviewer);
      return policy.fallbackAllowed ? policy.attempts.length : 1;
    });
    return { calls: lanes.length, most: attempts.reduce((sum, value) => sum + value, 0) };
  };
  const rules = routing?.rules ?? {};
  const own = Object.hasOwn(rules, task.taskClass) ? rules[task.taskClass] : undefined;
  const possible = [own, ...(own?.escalate ?? []).map(({ to }) => rules[to])].map(perReview);
  return {
    calls: (bugs + 1) * possible[0].calls,
    most: (bugs + 1) * Math.max(...possible.map(({ most }) => most)),
  };
}

// Gives at most max of the bugs in survivors to the reviewer. Returns the
// outcome of each reviewed bug (a Map) and the summary.
export async function reviewBugs({ git, copy, profile, task, sources, survivors, max, environment, note }) {
  const usage = { calls: 0, callsWithCost: 0, costUsd: null, inputTokens: null, outputTokens: null };
  const outcomes = new Map();
  const summary = () => {
    const count = (value) => [...outcomes.values()].filter(({ review }) => review === value).length;
    return { found: count('found'), missed: count('missed'), unclear: count('unclear'), ...usage };
  };
  const bugs = selectMutations(survivors, max);
  if (bugs.length === 0) return { outcomes, summary: summary() };
  const loaded = await loadProjectProfile({ repositoryRoot: copy });
  const { calls, most } = plannedReviews(profile, task, bugs.length);
  note(
    `the reviewer is called ${calls} times${most > calls ? ` (at most ${most})` : ''}: once without a bug and once for each of ${bugs.length} bug${bugs.length === 1 ? '' : 's'} that survived`,
  );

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
          const result = await options.runner.run(...parameters);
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
  // The findings of one review of the copy as it is now.
  const review = async (name) => {
    try {
      await runAgentReviewLoop({
        ...loaded,
        runner: git,
        output: { write() {} },
        repositoryRoot: copy,
        invocationCwd: copy,
        taskPath: task.path,
        reviewOnly: true,
        sourceEnvironment: environment,
        claudeReview,
      });
      return [];
    } catch (error) {
      const report = error instanceof AgentWorkflowError ? error.report : undefined;
      const unresolved = report?.findings?.unresolved ?? [];
      if (
        report?.code === 'HUMAN_DECISION_REQUIRED' &&
        report.stage === 'reviewer' &&
        unresolved.length > 0 &&
        !report.integrityViolations?.length
      )
        return unresolved.map(({ finding }) => finding);
      note(`used until the stop: ${usageText(usage)}`);
      if (!(error instanceof AgentWorkflowError)) throw error;
      throw stopped(
        `The review ${name} has no result, so nothing was measured. ${error.message}`,
        error.code,
        error.stage,
      );
    } finally {
      // The next reviewer must not find the reports of this one.
      await rm(join(copy, internal.STATE_DIRECTORY), { recursive: true, force: true });
    }
  };

  const clean = await review('without a bug');
  note(`review without a bug done, ${clean.length} finding${clean.length === 1 ? '' : 's'}`);
  for (const [index, bug] of bugs.entries()) {
    const { content, source } = sources.get(bug.path);
    const file = join(copy, bug.path);
    const planted = applyMutation(source, bug);
    await writeFile(file, planted);
    const findings = await review(`of bug ${index + 1}`);
    await writeFile(file, content);
    const outcome = judge({ clean, findings, bug, source, planted });
    outcomes.set(bug, outcome);
    note(`review ${index + 1}/${bugs.length} ${outcome.review}`);
  }
  return { outcomes, summary: summary() };
}

// "4 model calls, 0.42 USD, 81,000 input and 2,300 output tokens"
export function usageText({ calls, callsWithCost, costUsd, inputTokens, outputTokens }) {
  const number = (value) => (value === null ? 'not reported' : value.toLocaleString('en-US'));
  const cost =
    costUsd === null
      ? 'cost not reported'
      : `${costUsd.toFixed(2)} USD${callsWithCost < calls ? ` (reported for ${callsWithCost} of them)` : ''}`;
  const tokens =
    inputTokens === null && outputTokens === null
      ? 'tokens not reported'
      : `${number(inputTokens)} input and ${number(outputTokens)} output tokens`;
  return `${calls} model call${calls === 1 ? '' : 's'}, ${cost}, ${tokens}`;
}
