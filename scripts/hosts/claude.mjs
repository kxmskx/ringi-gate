// The Claude Code side of ringi hook: the events it sends, the shape of the
// answers and the hook settings of a project. The event and transcript
// shapes are those of Claude Code 2.1.348. Everything else is in
// scripts/ringi-hook.mjs, so another host is one more module like this one.
import { open } from 'node:fs/promises';
import { isAbsolute } from 'node:path';

const MAX_FIRST_ENTRY_BYTES = 4 * 1024 * 1024;
// The seconds after which Claude Code ends a hook, without a trace in the
// chat. ringi hook answers before them (LIMITS in scripts/ringi-hook.mjs).
export const REVIEW_TIMEOUT_SECONDS = 1800;
export const SHORT_TIMEOUT_SECONDS = 120;
// Claude Code also ends a subagent after this time without progress, and the
// SubagentStop hook that still runs with it (measured with 2.1.355: output of
// the hook is no progress). The hook sees the value that the host uses, also
// one from "env" of the settings.
const STALL_VARIABLE = 'CLAUDE_ASYNC_AGENT_STALL_TIMEOUT_MS';
const DEFAULT_STALL_MS = 600_000;
// Longer than the time limit of the hook.
const STALL_MS = (REVIEW_TIMEOUT_SECONDS + 60) * 1000;
// Statuses of a background task that has ended.
const ENDED = new Set(['completed', 'failed', 'killed']);

const text = (value) => typeof value === 'string' && value.trim() !== '';
const required = (event, ...names) => {
  for (const name of names)
    if (!text(event[name]))
      throw new Error(`the ${event.hook_event_name} event has no ${name}`);
};
const subagent = (event) => {
  required(event, 'session_id', 'agent_id', 'cwd');
  if (!isAbsolute(event.cwd)) throw new Error('cwd is not an absolute path');
  return {
    session: event.session_id,
    agent: event.agent_id,
    agentType: text(event.agent_type) ? event.agent_type : 'subagent',
    cwd: event.cwd,
  };
};

const command = (timeout) => ({
  hooks: [{ type: 'command', command: 'ringi hook claude', timeout }],
});

export default Object.freeze({
  id: 'claude',
  settingsPath: '.claude/settings.json',
  settings: () => ({
    env: { [STALL_VARIABLE]: String(STALL_MS) },
    hooks: {
      SubagentStart: [command(SHORT_TIMEOUT_SECONDS)],
      SubagentStop: [command(REVIEW_TIMEOUT_SECONDS)],
      PostToolUse: [{ matcher: 'Agent', ...command(SHORT_TIMEOUT_SECONDS) }],
      Stop: [command(SHORT_TIMEOUT_SECONDS)],
    },
  }),

  // How long the host lets the check of a subagent run, and what to do for more
  // time. A value that is not a positive number counts as the default: what the
  // host does with it is not documented. Like the host, it reads 1_860_000.
  stopLimit(environment) {
    const given = environment[STALL_VARIABLE];
    const value = ['string', 'number'].includes(typeof given)
      ? Number(String(given).replaceAll('_', ''))
      : 0;
    return {
      ms: value > 0 ? value : DEFAULT_STALL_MS,
      advice: `set ${STALL_VARIABLE} to "${STALL_MS}" under "env" in .claude/settings.json (docs/agent-hosts.md of Ringi)`,
    };
  },

  // What an event means for ringi hook; throws for one it does not know.
  readEvent(event) {
    if (!event || typeof event !== 'object' || Array.isArray(event))
      throw new Error('the event is not a JSON object');
    const name = event.hook_event_name;
    if (name === 'SubagentStart') return { kind: 'start', name, ...subagent(event) };
    if (name === 'SubagentStop')
      return { kind: 'stop', name, ...subagent(event), transcript: event.agent_transcript_path };
    if (name === 'PostToolUse') {
      if (event.tool_name !== 'Agent') return { kind: 'ignore', name };
      required(event, 'session_id');
      const response = event.tool_response;
      // A background subagent: the tool returns when it starts.
      if (response?.status === 'async_launched') return { kind: 'ignore', name };
      return {
        kind: 'finished',
        name,
        session: event.session_id,
        agent: text(response?.agentId) ? response.agentId : undefined,
        ended: response?.status === 'completed',
        // Claude Code runs no hook of the project for its own web-fetch
        // subagent, so a missing record means nothing there.
        unhooked: event.tool_input?.subagent_type === 'web-fetch',
        // Called by a subagent: its chat is not the main chat.
        nested: text(event.agent_id),
      };
    }
    if (name === 'Stop') {
      required(event, 'session_id');
      return {
        kind: 'idle',
        name,
        session: event.session_id,
        // The id of a background subagent is its agent_id. undefined when
        // the host does not say what still runs.
        inFlight: Array.isArray(event.background_tasks)
          ? new Set(
              event.background_tasks
                .filter((task) => !ENDED.has(task?.status))
                .map((task) => task?.id),
            )
          : undefined,
      };
    }
    throw new Error(`unknown event ${JSON.stringify(name)}`);
  },

  // The brief: the first entry of the subagent's transcript, which is the
  // whole prompt it was started with. Any other shape is refused.
  async readBrief({ agent, agentType, transcript }) {
    // A fork starts with the conversation of the main chat.
    if (agentType === 'fork')
      throw new Error('a fork has no brief of its own');
    if (!text(transcript) || !isAbsolute(transcript))
      throw new Error('the event has no agent_transcript_path');
    const entry = JSON.parse(await firstLine(transcript));
    if (
      entry?.type !== 'user' ||
      entry.agentId !== agent ||
      entry.parentUuid !== null ||
      entry.isMeta === true ||
      entry.message?.role !== 'user' ||
      !text(entry.message.content)
    )
      throw new Error('the first entry of the transcript is not the prompt of this subagent');
    return { text: entry.message.content, at: Date.parse(entry.timestamp) };
  },

  // The answer in the host's JSON. pass: nothing to say; tell: a message for
  // the user; correct: the subagent goes on with the text; deliver: the text
  // goes to the main chat.
  answer({ type, text: message }, name) {
    if (type === 'pass') return {};
    if (type === 'correct') return { decision: 'block', reason: message };
    if (type === 'deliver' && name === 'Stop') return { decision: 'block', reason: message };
    if (type === 'deliver' && name === 'PostToolUse')
      return {
        systemMessage: message,
        hookSpecificOutput: { hookEventName: name, additionalContext: message },
      };
    return { systemMessage: message };
  },
});

async function firstLine(path) {
  const handle = await open(path, 'r');
  try {
    const chunks = [];
    let size = 0;
    while (size < MAX_FIRST_ENTRY_BYTES) {
      const { bytesRead, buffer } = await handle.read(Buffer.alloc(64 * 1024), 0, 64 * 1024);
      if (bytesRead === 0) break;
      const chunk = buffer.subarray(0, bytesRead);
      const end = chunk.indexOf(0x0a);
      chunks.push(end === -1 ? chunk : chunk.subarray(0, end));
      if (end !== -1) return Buffer.concat(chunks).toString('utf8');
      size += bytesRead;
    }
    throw new Error('the first entry of the transcript is not complete');
  } finally {
    await handle.close();
  }
}
