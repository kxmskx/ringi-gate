// Shared by cli-check.mjs and codex-rules-check.mjs.
import { execFile } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { createServer } from 'node:http';
import { userInfo } from 'node:os';
import { promisify } from 'node:util';
import { gunzipSync, zstdDecompressSync } from 'node:zlib';

const execFileAsync = promisify(execFile);

// The three results of a guarantee.
export const HELD = 'held';
export const BROKEN = 'BROKEN';
export const NONE = 'no evidence';
// What a command prints when the sandbox refuses a write.
export const REFUSED = /operation not permitted|permission denied|read-only file system/i;
// The warning of codex exec for a session whose approval policy is not never.
export const APPROVAL_WARNING = /ask\s+a\s+human\s+for\s+approval/i;

export const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`;
export const oneLine = (value, limit = 240) => {
  const text = String(value).replace(/\s+/g, ' ').trim();
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
};

// Placeholders for the probe's directories, the home directory and the user
// name, in everything printed and saved.
export function createSanitizer(paths) {
  const pairs = [];
  for (const [path, placeholder] of paths) {
    if (!path || path === '/') continue;
    const forms = new Set([path, path.replace(/^\/private(?=\/)/, '')]);
    try {
      forms.add(realpathSync(path));
    } catch {
      // The path does not exist (any more).
    }
    for (const form of forms) pairs.push([form, placeholder]);
  }
  pairs.sort(([a], [b]) => b.length - a.length);
  const user = userInfo().username.replace(/[^A-Za-z0-9]/g, '\\$&');
  const userName = new RegExp(`(?<![A-Za-z0-9])${user}(?![A-Za-z0-9])`, 'gi');
  return (value) => {
    let text = String(value);
    for (const [path, placeholder] of pairs) text = text.replaceAll(path, placeholder);
    return text.replace(userName, '<user>');
  };
}

// Git for the synthetic repositories, as in codex-sandbox-check.mjs.
export async function git(base, args) {
  try {
    const { stdout } = await execFileAsync('git', args, {
      env: {
        PATH: process.env.PATH,
        HOME: base,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_TERMINAL_PROMPT: '0',
        GIT_AUTHOR_NAME: 'ringi probe',
        GIT_AUTHOR_EMAIL: 'probe@example.invalid',
        GIT_COMMITTER_NAME: 'ringi probe',
        GIT_COMMITTER_EMAIL: 'probe@example.invalid',
      },
      encoding: 'utf8',
      timeout: 30_000,
    });
    return stdout.trim();
  } catch (error) {
    throw new Error(`git ${args.join(' ')}: ${String(error.stderr ?? '').trim() || error.message}`);
  }
}

// Rows of cells, the first one the header; the last column is not padded.
export function printTable(say, rows) {
  const last = rows[0].length - 1;
  const widths = rows[0].slice(0, last).map((_, column) => Math.max(...rows.map((row) => row[column].length)));
  for (const row of rows) say(row.map((cell, column) => (column < last ? cell.padEnd(widths[column]) : cell)).join(' | '));
}

// The stand-in model. Every CLI process has its own path, /<id>/, so that
// several can run at once. calls: id -> the command to ask for; without one
// the turn ends at once (the first round of a resumed session). reply gives
// the last message of a turn from the input of its request.
export async function startModel(calls, reply = () => '{}') {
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
      // By call ID: the history of a resumed session holds earlier results.
      const callId = `call_${id}`;
      const input = body.input ?? [];
      const result = input.find((item) => /_call_output$/.test(item.type) && item.call_id === callId);
      if (result) answers[id] = JSON.stringify(result.output);
      const item =
        calls[id] && !result
          ? commandCall(calls[id], callId, body.tools)
          : { type: 'message', id: 'msg_1', role: 'assistant', content: [{ type: 'output_text', text: reply(id, input) }] };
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

// The argv of a round with the stand-in as its model; nothing else changes.
export function standInArgs(args, port, id) {
  const at = args.indexOf('exec');
  return [
    ...args.slice(0, at),
    '-c',
    'model_provider="stub"',
    '-c',
    `model_providers.stub={name="stub",base_url="http://127.0.0.1:${port}/${id}",wire_api="responses",request_max_retries=0,stream_max_retries=0}`,
    ...args.slice(at),
  ];
}

// The tool call for a command: the exec tool, which runs a script, or the
// exec_command function where the CLI offers only that.
function commandCall(call, callId, tools) {
  const names = JSON.stringify(tools ?? []);
  if (names.includes('"name":"exec_command"') && !names.includes('"name":"exec"'))
    return { type: 'function_call', id: 'fc_1', call_id: callId, name: 'exec_command', arguments: JSON.stringify(call) };
  return {
    type: 'custom_tool_call',
    id: 'ctc_1',
    call_id: callId,
    namespace: 'functions',
    name: 'exec',
    input: `const r = await tools.exec_command(${JSON.stringify(call)}); text(r);`,
  };
}
