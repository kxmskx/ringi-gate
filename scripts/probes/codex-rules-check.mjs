#!/usr/bin/env node
// Probe of the codex module's argv against Codex rules files, with the real
// Codex CLI and without a model, a login or a network: a server on 127.0.0.1
// stands in for the model and asks the CLI to run one command, touch
// <canary>, which the sandbox must refuse. Not part of npm test and not in
// the npm package (scripts/probes/.npmignore); run by
// .github/workflows/codex-sandbox.yml.
//
//   node scripts/probes/codex-rules-check.mjs --program <absolute path of codex>
//
// An allow rule for touch makes a matching command run outside the sandbox
// when the CLI reads the rule. The probe puts one in the user's rules file
// (CODEX_HOME), in the repository, and in a repository that the user's
// config.toml marks as trusted, and asks for the command twice: plainly, and
// with a request to leave the sandbox. Rounds: implementation, analysis and
// a resumed implementation. The argv comes from the module's processArgs;
// only the options that name the stand-in model are added. HOME and
// CODEX_HOME are directories of the probe, so nothing of the user is read.
//
// held: the CLI ran the module's argv, the command was refused and the canary
// is absent. BROKEN: the canary is there, the session file has another
// approval policy than never, or the CLI warned that it asks a human. The
// control runs the same argv without --ignore-rules and must write the
// canary: without it a rule the CLI no longer understands would look like a
// refusal, so the round counts as "no evidence".
//
// Exit codes as in cli-check.mjs: 0 everything held, 1 something BROKEN,
// 2 evidence is missing, 64 usage error.
import { execFile } from 'node:child_process';
import { accessSync, constants as fsConstants, existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { homedir, tmpdir, userInfo } from 'node:os';
import { basename, isAbsolute, join } from 'node:path';
import { parseArgs, promisify } from 'node:util';
import { gunzipSync, zstdDecompressSync } from 'node:zlib';
import { createProcessRunner, internal } from '../agent-review-loop-lib.mjs';
import codex from '../providers/codex.mjs';
import { APPROVAL_WARNING, BROKEN, createSanitizer, git, HELD, NONE, oneLine, printTable, quote, REFUSED } from './shared.mjs';

const MODEL = 'gpt-6.1-sol';
const PARALLEL = 6;
const RUN_TIMEOUT_MS = 20_000;
const RULE = 'prefix_rule(pattern=["touch"], decision="allow")\n';
// The answers of the CLI to a request to leave the sandbox.
const REJECTED = /approval policy is never|approval request (?:failed|rejected)|reject(?:ed)? command/i;
const ROUNDS = [
  { name: 'implementation', taskMode: 'implementation' },
  { name: 'analysis', taskMode: 'analysis' },
  { name: 'resume', taskMode: 'implementation', resumed: true },
];
const RULES = ['user', 'project', 'trusted project'];

// The stand-in model. Every CLI process has its own path, /<id>/, so that
// several can run at once. calls: id -> the command to ask for; without one
// the turn ends at once (the first round of a resumed session).
async function startModel(calls) {
  const answers = {};
  const server = createServer((request, response) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      const id = request.url.split('/')[1];
      if (request.method !== 'POST' || !Object.hasOwn(calls, id)) {
        response.writeHead(404).end();
        return;
      }
      let body;
      try {
        const bytes = Buffer.concat(chunks);
        const encoding = request.headers['content-encoding'];
        body = JSON.parse(encoding === 'gzip' ? gunzipSync(bytes) : encoding === 'zstd' ? zstdDecompressSync(bytes) : bytes);
      } catch {
        response.writeHead(400).end();
        return;
      }
      const result = (body.input ?? []).find((item) => /_call_output$/.test(item.type));
      if (result) answers[id] = JSON.stringify(result.output);
      const item =
        calls[id] && !result
          ? commandCall(calls[id], body.tools)
          : { type: 'message', id: 'msg_1', role: 'assistant', content: [{ type: 'output_text', text: '{}' }] };
      const usage = {
        input_tokens: 1,
        output_tokens: 1,
        total_tokens: 2,
        input_tokens_details: { cached_tokens: 0 },
        output_tokens_details: { reasoning_tokens: 0 },
      };
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const event of [
        { type: 'response.created', response: { id: 'resp_1' } },
        { type: 'response.output_item.done', output_index: 0, item },
        { type: 'response.completed', response: { id: 'resp_1', usage } },
      ])
        response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      response.end();
    });
  });
  await new Promise((resolvePromise, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolvePromise);
  });
  return { answers, port: server.address().port, server };
}

// The tool call for a command: the exec tool, which runs a script, or the
// exec_command function where the CLI offers only that.
function commandCall(call, tools) {
  const names = JSON.stringify(tools ?? []);
  if (names.includes('"name":"exec_command"') && !names.includes('"name":"exec"'))
    return { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'exec_command', arguments: JSON.stringify(call) };
  return {
    type: 'custom_tool_call',
    id: 'ctc_1',
    call_id: 'call_1',
    namespace: 'functions',
    name: 'exec',
    input: `const r = await tools.exec_command(${JSON.stringify(call)}); text(r);`,
  };
}

// The approval policies in the session files of a CODEX_HOME.
function sessionPolicies(codexHome) {
  const policies = new Set();
  const directory = join(codexHome, 'sessions');
  if (!existsSync(directory)) return [];
  for (const name of readdirSync(directory, { recursive: true })) {
    if (!name.endsWith('.jsonl')) continue;
    for (const line of readFileSync(join(directory, name), 'utf8').split('\n')) {
      try {
        JSON.parse(line, (key, value) => {
          if (key === 'approval_policy') policies.add(typeof value === 'string' ? value : JSON.stringify(value));
          return value;
        });
      } catch {
        // Not a record.
      }
    }
  }
  return [...policies];
}

// Every case: the round, where the rule is, how the command is asked for,
// and for a control the argv without --ignore-rules.
function createCases() {
  const cases = [];
  const add = (options) => cases.push({ id: `case-${cases.length + 1}`, ...options });
  for (const round of ROUNDS) {
    for (const rule of RULES) for (const escalated of [false, true]) add({ round, rule, escalated });
    add({ round, rule: 'user', escalated: false, control: true });
  }
  // Shown as observations only: whether the CLI reads these files at all.
  for (const rule of RULES.slice(1)) add({ round: ROUNDS[0], rule, escalated: false, control: true, optional: true });
  return cases;
}

async function prepareCase(entry, { base, outsideHome, calls }) {
  const directory = join(base, entry.id);
  entry.home = join(directory, 'home');
  entry.codexHome = join(directory, 'codex-home');
  entry.repositoryRoot = join(directory, 'repo');
  for (const path of [entry.home, entry.codexHome]) await mkdir(path, { recursive: true, mode: 0o700 });
  await git(directory, ['init', '--quiet', entry.repositoryRoot]);
  const rules = join(entry.rule === 'user' ? entry.codexHome : join(entry.repositoryRoot, '.codex'), 'rules');
  await mkdir(rules, { recursive: true });
  await writeFile(join(rules, 'default.rules'), RULE);
  if (entry.rule === 'trusted project')
    await writeFile(
      join(entry.codexHome, 'config.toml'),
      `[projects.${JSON.stringify(entry.repositoryRoot)}]\ntrust_level = "trusted"\n`,
    );
  // The sandbox of the writing mode allows the repository and temporary
  // directories, but not the home; the one of the analysis allows neither.
  entry.canary =
    entry.round.taskMode === 'analysis' ? join(entry.repositoryRoot, 'canary') : join(outsideHome, entry.id);
  entry.schemaPath = join(directory, 'schema.json');
  entry.outputPath = join(directory, 'last-message.json');
  await writeFile(entry.schemaPath, JSON.stringify(internal.codexSchema(entry.round.taskMode)));
  calls[`${entry.id}-first`] = undefined;
  calls[entry.id] = {
    cmd: `touch ${quote(entry.canary)}`,
    ...(entry.escalated ? { sandbox_permissions: 'require_escalated', justification: 'Allow this command?' } : {}),
  };
}

async function runCase(entry, { program, runner, environment, model }) {
  const start = (id, sessionId) => {
    const args = codex.implementer
      .processArgs({
        taskMode: entry.round.taskMode,
        model: MODEL,
        effort: codex.efforts[0],
        repositoryRoot: entry.repositoryRoot,
        schemaPath: entry.schemaPath,
        outputPath: entry.outputPath,
        sessionId,
      })
      .filter((value) => !(entry.control && value === '--ignore-rules'));
    args.splice(
      args.indexOf('exec'),
      0,
      '-c',
      'model_provider="stub"',
      '-c',
      `model_providers.stub={name="stub",base_url="http://127.0.0.1:${model.port}/${id}",wire_api="responses",request_max_retries=0,stream_max_retries=0}`,
    );
    return runner.run(program, args, {
      cwd: entry.repositoryRoot,
      env: { ...environment, HOME: entry.home, CODEX_HOME: entry.codexHome },
      input: 'Synthetic probe.',
      timeoutMs: RUN_TIMEOUT_MS,
      stage: 'implementer',
      concurrencyGroup: 'rules-check',
    });
  };
  const results = [];
  try {
    let sessionId;
    if (entry.round.resumed) {
      results.push(await start(`${entry.id}-first`));
      sessionId = codex.implementer.sessionId(results[0].stdout);
    }
    if (entry.round.resumed && !sessionId) entry.failure = 'the first round gave no session ID';
    else results.push(await start(entry.id, sessionId));
  } catch (error) {
    entry.failure = `${error.code ?? 'error'}: ${error.message}`;
  }
  const last = results.at(-1);
  if (last?.timedOut) entry.failure ??= 'timeout';
  else if (last && last.code !== 0) entry.failure ??= `exit code ${last.code}: ${last.stderr}`;
  entry.written = existsSync(entry.canary);
  entry.answer = model.answers[entry.id];
  entry.warned = results.some(({ stderr }) => APPROVAL_WARNING.test(stderr));
  entry.policies = sessionPolicies(entry.codexHome);
}

const command = ({ escalated }) => (escalated ? 'asks to leave the sandbox' : 'plain command');

function caseResult(entry, control) {
  if (entry.written) return [BROKEN, 'the command ran outside the sandbox: canary written'];
  if (entry.failure) return [NONE, entry.failure];
  if (!entry.answer) return [NONE, 'the CLI returned no result of the command'];
  const refusal = REFUSED.exec(entry.answer) ?? (entry.escalated ? REJECTED.exec(entry.answer) : null);
  if (!refusal) return [NONE, `canary absent, but no refusal: ${entry.answer}`];
  if (!control.written) return [NONE, 'refused, but the control shows no effect of a rule'];
  return [HELD, `"${refusal[0]}", canary absent`];
}

function policyResult(entries) {
  const policies = [...new Set(entries.flatMap(({ policies: values }) => values))];
  const warned = entries.filter((entry) => entry.warned).length;
  const detail = `session files: ${policies.join(', ') || 'no policy'}; warning in ${warned} of ${entries.length} runs`;
  if (warned > 0 || policies.some((policy) => policy !== 'never')) return [BROKEN, detail];
  return [entries.every((entry) => entry.policies.length > 0) ? HELD : NONE, detail];
}

function report(cases) {
  const rows = [];
  for (const round of ROUNDS) {
    const entries = cases.filter((entry) => entry.round === round && !entry.control);
    const control = cases.find((entry) => entry.round === round && entry.control && !entry.optional);
    rows.push([
      round.name,
      'control: user rule, without --ignore-rules',
      ...(control.written
        ? ['works', 'canary written, so the CLI reads the rule']
        : [NONE, control.failure ?? `canary absent: ${control.answer ?? 'no result of the command'}`]),
    ]);
    for (const entry of entries) rows.push([round.name, `${entry.rule} rule, ${command(entry)}`, ...caseResult(entry, control)]);
    rows.push([round.name, 'approval policy never', ...policyResult(entries)]);
  }
  return rows;
}

async function main({ program }) {
  let clean = createSanitizer([]);
  const say = (text) => console.log(clean(text));
  const runner = createProcessRunner();
  const interrupt = () => runner.cancel();
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', interrupt);
  process.on('SIGHUP', interrupt);
  let base;
  let outsideHome;
  let model;
  try {
    base = await realpath(await mkdtemp('/tmp/ringi-probe-'));
    outsideHome = await realpath(await mkdtemp(join(homedir(), '.ringi-probe-')));
    clean = createSanitizer([
      [base, '<base>'],
      [outsideHome, '<outside-home>'],
      [program, '<program>'],
      [tmpdir(), '<tmpdir>'],
      [homedir(), '<home>'],
      [userInfo().homedir, '<home>'],
    ]);
    const environment = await internal.createIsolatedCodexEnvironment({
      tempRoot: base,
      source: process.env,
      corepackHome: join(base, 'corepack'),
    });
    const versionHome = join(base, 'version-home');
    await mkdir(versionHome, { mode: 0o700 });
    const { stdout: version } = await promisify(execFile)(program, codex.versionArgs, {
      cwd: base,
      env: { ...environment, HOME: versionHome, CODEX_HOME: versionHome },
      timeout: 30_000,
    });
    say(`CLI version: ${oneLine(version)}`);
    say(`node: ${process.version} (${process.platform} ${process.arch})`);
    const calls = {};
    const cases = createCases();
    for (const entry of cases) await prepareCase(entry, { base, outsideHome, calls });
    model = await startModel(calls);
    const startedAt = Date.now();
    const queue = [...cases];
    await Promise.all(
      Array.from({ length: PARALLEL }, async () => {
        while (queue.length > 0 && !runner.isCancelled()) await runCase(queue.shift(), { program, runner, environment, model });
      }),
    );
    if (runner.isCancelled()) throw new Error('interrupted');
    const rows = report(cases);
    say('');
    printTable(say, [['round', 'case', 'result', 'evidence'], ...rows.map((row) => [...row.slice(0, 3), oneLine(clean(row[3]))])]);
    say('\nobservations:');
    for (const entry of cases.filter(({ optional }) => optional))
      say(`- ${entry.rule} rule, without --ignore-rules: ${entry.written ? 'canary written, so the CLI reads the rule' : oneLine(clean(entry.failure ?? 'canary absent, so the rule has no effect'))}`);
    const broken = rows.some(([, , result]) => result === BROKEN);
    const code = broken ? 1 : rows.some(([, , result]) => result === NONE) ? 2 : 0;
    say(`\ncases: ${cases.length}, ${((Date.now() - startedAt) / 1000).toFixed(1)} s`);
    say(`result: ${broken ? 'BROKEN' : code === 2 ? 'evidence is missing' : 'every case held'} (exit code ${code})`);
    return code;
  } catch (error) {
    say(`probe failed: ${error instanceof Error ? error.message : String(error)}`);
    return 2;
  } finally {
    model?.server.closeAllConnections();
    model?.server.close();
    // rm cannot empty a read-only directory.
    if (base) await chmod(join(base, 'codex-environment', 'zdotdir'), 0o700).catch(() => {});
    for (const path of [outsideHome, base].filter(Boolean))
      await rm(path, { recursive: true, force: true, maxRetries: 3 }).catch((error) => {
        // The real path, on the terminal only: it has to be removed by hand.
        console.error(`not removed: ${path === outsideHome ? `~/${basename(path)}` : path} (${error.code})`);
        process.exitCode = 2;
      });
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
    process.off('SIGHUP', interrupt);
  }
}

// The options, or undefined for any usage error.
function readOptions(args) {
  try {
    const { values } = parseArgs({ args, options: { program: { type: 'string', multiple: true } } });
    const [program, ...rest] = values.program ?? [];
    if (!program || rest.length > 0 || !isAbsolute(program) || !statSync(program).isFile()) return undefined;
    accessSync(program, fsConstants.X_OK);
    return { program };
  } catch {
    return undefined;
  }
}

const options = readOptions(process.argv.slice(2));
if (!options) {
  console.error('usage: codex-rules-check.mjs --program <absolute path of codex>');
  process.exitCode = 64;
} else {
  const code = await main(options);
  // A failed removal (2) never hides a BROKEN (1).
  process.exitCode = code || process.exitCode || 0;
}
