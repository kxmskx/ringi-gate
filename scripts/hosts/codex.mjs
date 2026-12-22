// The Codex side of ringi hook: the events it sends, the shape of the answers
// and the hook settings of a project. The event shapes are those of Codex
// 0.179.0. Codex encrypts the brief of a subagent, so there is one verdict
// for a turn of the main chat and none for a single subagent.
import { isAbsolute } from 'node:path';
import { REVIEW_TIMEOUT_SECONDS, SHORT_TIMEOUT_SECONDS } from './claude.mjs';

const text = (value) => typeof value === 'string' && value.trim() !== '';
const required = (event, ...names) => {
  for (const name of names)
    if (!text(event[name]))
      throw new Error(`the ${event.hook_event_name} event has no ${name}`);
};
const turn = (event) => {
  required(event, 'session_id', 'turn_id', 'cwd');
  if (!isAbsolute(event.cwd)) throw new Error('cwd is not an absolute path');
  return {
    session: event.session_id,
    turn: event.turn_id,
    cwd: event.cwd,
    // The desktop app starts sessions of its own in the same directory, for
    // example to suggest the next message. They have no transcript, and their
    // text is not a message of the user.
    hidden: !text(event.transcript_path),
  };
};
// The turn_id of these two events is the subagent's own, not that of the
// main chat; session_id is the main chat's.
const subagent = (event) => {
  required(event, 'session_id', 'agent_id');
  return {
    session: event.session_id,
    agent: event.agent_id,
    agentType: text(event.agent_type) ? event.agent_type : 'subagent',
  };
};

const command = (timeout, extra) => ({
  hooks: [{ type: 'command', command: 'ringi hook codex', timeout, ...extra }],
});

export default Object.freeze({
  id: 'codex',
  settingsPath: '.codex/hooks.json',
  settings: () => ({
    hooks: {
      UserPromptSubmit: [command(SHORT_TIMEOUT_SECONDS)],
      SubagentStart: [command(SHORT_TIMEOUT_SECONDS)],
      SubagentStop: [command(SHORT_TIMEOUT_SECONDS)],
      Stop: [command(REVIEW_TIMEOUT_SECONDS, { statusMessage: 'Ringi: gates and review' })],
    },
  }),
  // What ringi init --host prints after the settings.
  nextSteps: [
    'trust the hooks, or Codex does not run them and shows no verdict: /hooks in the CLI, "Review hooks" in the app',
  ],

  // What an event means for ringi hook; throws for one it does not know.
  readEvent(event) {
    if (!event || typeof event !== 'object' || Array.isArray(event))
      throw new Error('the event is not a JSON object');
    const name = event.hook_event_name;
    if (name === 'UserPromptSubmit') {
      // Empty is possible, for example for a message with only an image.
      if (typeof event.prompt !== 'string')
        throw new Error(`the ${name} event has no prompt`);
      return { kind: 'prompt', name, ...turn(event), prompt: event.prompt };
    }
    if (name === 'Stop')
      return {
        kind: 'turn',
        name,
        ...turn(event),
        answer: text(event.last_assistant_message) ? event.last_assistant_message : undefined,
      };
    if (name === 'SubagentStart') return { kind: 'agentStart', name, ...subagent(event) };
    if (name === 'SubagentStop') return { kind: 'agentStop', name, ...subagent(event) };
    throw new Error(`unknown event ${JSON.stringify(name)}`);
  },

  // The answer in the host's JSON. pass: nothing to say; tell: a message for
  // the user; correct: the main chat goes on with the text. Only Stop may
  // block: in UserPromptSubmit it would hold back the message of the user.
  answer({ type, text: message }, name) {
    if (type === 'pass') return {};
    if (type === 'correct' && name === 'Stop') return { decision: 'block', reason: message };
    return { systemMessage: message };
  },
});
