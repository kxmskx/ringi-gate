// Provider module of the Claude Code CLI (reviewer; implementer is
// experimental). Moved from agent-review-providers.mjs without a change of
// argv, environment, output reading, preflight or fallback classification;
// the declarations below describe what that code already does.
import { defineProvider, isValidModelId } from './contract.mjs';

// Efforts the claude adapter accepts in both roles; max is not planned.
export const CLAUDE_EFFORTS = Object.freeze(['medium', 'high', 'xhigh']);

// Claude Code as implementer. The CLI flags and sandbox settings below were
// checked against the help of 2.1.285 and confirmed by probes of the real
// CLI (network denied, writes outside the working directory denied). In
// print mode the CLI ignores settings that fail validation without an error,
// so another version could drop them silently; any CLI version is accepted
// all the same (also one that cannot be parsed), the version still goes to
// the environment report, and one outside probedVersions gets
// UNPROBED_VERSION.
// Platforms where the command sandbox of the CLI can start (macOS, Linux and
// WSL); on any other platform the CLI would exit at startup anyway.
const CLAUDE_SANDBOX_PLATFORMS = Object.freeze(['darwin', 'linux']);
// Passed with --settings: Bash runs only inside the sandbox (the
// dangerouslyDisableSandbox escape hatch is ignored), sandboxed commands
// reach no host, and the CLI exits at startup when the sandbox cannot start
// instead of running commands unsandboxed. Commands may write in the
// working directory (the repository root, including .git) and in the paths
// the CLI sandbox itself allows, such as temporary directories; the core
// checks the Git directory after every round (gitDirectoryWritable).
const CLAUDE_IMPLEMENTER_SETTINGS = JSON.stringify({
  sandbox: {
    enabled: true,
    failIfUnavailable: true,
    allowUnsandboxedCommands: false,
    autoAllowBashIfSandboxed: true,
    network: { allowedDomains: [], strictAllowlist: true },
  },
});
// Session IDs of Claude Code are UUIDs; only such a value is resumed.
const CLAUDE_SESSION_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// The single result object of --output-format json, or undefined.
function claudeEnvelope(stdout) {
  try {
    const envelope = JSON.parse(stdout.trim());
    return envelope && typeof envelope === 'object' && !Array.isArray(envelope)
      ? envelope
      : undefined;
  } catch {
    return undefined;
  }
}

// What the CLI says about the cost and the tokens. modelUsage and
// total_cost_usd cover the same calls, also those of other models; after
// --resume both are those of the whole session (recorded with 2.1.311), while
// usage has the last process alone. Input tokens include the cached ones.
function usage(stdout) {
  const envelope = claudeEnvelope(stdout);
  const models = Object.values(envelope?.modelUsage ?? {});
  const sum = (...keys) =>
    models.length === 0
      ? undefined
      : models.flatMap((model) => keys.map((key) => model?.[key]))
          .reduce((total, value) => (typeof value === 'number' && value >= 0 ? total + value : NaN), 0);
  return {
    costUsd: envelope?.total_cost_usd,
    inputTokens: sum('inputTokens', 'cacheReadInputTokens', 'cacheCreationInputTokens'),
    outputTokens: sum('outputTokens'),
  };
}

// The same host check for both roles: only the platform is checked, any CLI
// version is accepted.
function preflight({ platform }) {
  if (!CLAUDE_SANDBOX_PLATFORMS.includes(platform))
    return 'UNSUPPORTED_PLATFORM';
  return undefined;
}

// Errors that allow the reviewer fallback, and errors that never do (checked
// first). The core passes redacted process output.
const CLAUDE_FALLBACK_REASONS = Object.freeze({
  MODEL_UNAVAILABLE: [
    /\bmodel(?: is| was)? (?:currently )?(?:unavailable|not available|not found|unsupported)\b/i,
    /\bmodel_not_found\b/i,
    // What the CLI gives as the result (recorded with 2.1.355) for a model that
    // it does not know or the account cannot use. Only a result that starts with
    // it counts, not a review that quotes it: quotes inside a result are escaped.
    /"result":"There's an issue with the selected model \([^()"]+\)\. It may not exist or you may not have access to it\./,
  ],
  CAPACITY_UNAVAILABLE: [
    /\boverloaded_error\b/i,
    /\b(?:service|server|model) (?:is )?overloaded\b/i,
    /\b(?:insufficient|no) capacity\b/i,
    /\bcapacity (?:is )?(?:temporarily )?(?:unavailable|exhausted)\b/i,
  ],
  USAGE_LIMIT_EXHAUSTED: [
    /\busage (?:limit|quota) (?:has been |is )?(?:reached|exceeded|exhausted)\b/i,
    /\b(?:usage )?credits? (?:have been |are |is )?(?:exhausted|depleted|used up)\b/i,
    /\binsufficient (?:usage )?credits?\b/i,
    /\b(?:rate_limit_error|(?:rate|usage)_limit_exceeded)\b/i,
    /\bcredit balance (?:is )?(?:too low|zero|exhausted)\b/i,
  ],
});
const CLAUDE_FALLBACK_DENIAL_PATTERNS = [
  /\b(?:authentication|authorization|unauthorized|forbidden)\b/i,
  /\b(?:api[ _-]?key|credential)\b/i,
  /\b(?:permission|policy)\b/i,
  /\b(?:configuration|invalid request|schema|parsing?)\b/i,
  /\b(?:tool (?:error|failure)|timed? ?out|cancelled|canceled)\b/i,
];

const enforced = (mechanism) => ({ status: 'enforced', mechanism });
const notSupported = (reason) => ({ status: 'not-supported', reason });

const implementer = Object.freeze({
  // Print mode without permission prompts or user configuration. analysis:
  // read-only tools; implementation: file tools confined to the working
  // directory, and every Bash command auto-allowed only inside the
  // offline sandbox (probes of 2.1.285 ran 'echo a; echo b' and joined
  // 'touch' writes there too). The session persists so that a correction
  // round can resume it.
  processArgs({ taskMode, model, effort, outputSchema, sessionId }) {
    const analysis = taskMode === 'analysis';
    return [
      '-p',
      '--safe-mode',
      '--restricted',
      '--strict-mcp-config',
      '--disable-slash-commands',
      '--model',
      model,
      '--effort',
      effort,
      '--permission-mode',
      analysis ? 'dontAsk' : 'acceptEdits',
      '--permission-prompts',
      'none',
      '--tools',
      analysis ? 'Read,Glob,Grep' : 'Read,Glob,Grep,Edit,Write,Bash',
      '--disallowedTools',
      'WebFetch,WebSearch',
      '--settings',
      CLAUDE_IMPLEMENTER_SETTINGS,
      '--output-format',
      'json',
      '--json-schema',
      JSON.stringify(outputSchema),
      ...(sessionId ? ['--resume', sessionId] : []),
    ];
  },
  // The same isolated offline environment and guards as for codex.
  processEnvironment({ environment, guardBin }) {
    const env = { ...environment };
    env.PATH = `${guardBin}:${env.PATH}`;
    return env;
  },
  sessionId(stdout) {
    const candidate = claudeEnvelope(stdout)?.session_id;
    return typeof candidate === 'string' && CLAUDE_SESSION_ID.test(candidate)
      ? candidate
      : undefined;
  },
  // Only a successful result object carries the round report: structured
  // output, or a JSON text result.
  output(stdout) {
    const envelope = claudeEnvelope(stdout);
    if (envelope?.type !== 'result' || envelope.is_error !== false)
      return undefined;
    if (
      envelope.structured_output &&
      typeof envelope.structured_output === 'object'
    )
      return { value: envelope.structured_output };
    if (typeof envelope.result === 'string')
      return { text: envelope.result.trim() };
    return undefined;
  },
  // The envelope's permission_denials; undefined when it has none.
  permissionDenials(stdout) {
    const denials = claudeEnvelope(stdout)?.permission_denials;
    if (!Array.isArray(denials)) return undefined;
    return denials.map((denial) => ({
      toolName: denial?.tool_name,
      toolInput: denial?.tool_input,
    }));
  },
  // Without --fork-session a resumed session keeps its ID.
  resumeKeepsSessionId: true,
  usage,
  usageCoversSession: true,
  // The CLI sandbox lets Bash write in .git (confirmed by probes of
  // 2.1.285), and the CLI creates an empty .claude/.cc-writes when Bash
  // runs.
  gitDirectoryWritable: true,
  scratchDirectories: Object.freeze(['.claude/.cc-writes']),
  preflight,
});

const reviewer = Object.freeze({
  // Print mode, read-only tools, no persistence, no slash commands. The
  // reviewed copy holds the implementer's files: --restricted ignores its
  // settings files (env, hooks, permissions) and --strict-mcp-config its
  // MCP servers (probes of 2.1.311 with canaries in the copy).
  processArgs({ model, effort, outputSchema }) {
    return [
      '-p',
      '--safe-mode',
      '--restricted',
      '--strict-mcp-config',
      '--no-session-persistence',
      '--disable-slash-commands',
      '--model',
      model,
      '--effort',
      effort,
      '--permission-mode',
      'dontAsk',
      '--tools',
      'Read,Glob,Grep',
      '--output-format',
      'json',
      '--json-schema',
      JSON.stringify(outputSchema),
    ];
  },
  processEnvironment({ environment }) {
    return { ...environment };
  },
  // The review inside the JSON envelope: structured output, a JSON text
  // result, or the review itself.
  reviewOutput(envelope) {
    if (envelope.structured_output) return { value: envelope.structured_output };
    if (typeof envelope.result === 'string')
      return { text: envelope.result.trim() };
    if (envelope.verdict) return { value: envelope };
    return undefined;
  },
  preflight,
  usage,
  fallbackReason(text) {
    if (CLAUDE_FALLBACK_DENIAL_PATTERNS.some((pattern) => pattern.test(text)))
      return undefined;
    for (const [reason, patterns] of Object.entries(CLAUDE_FALLBACK_REASONS)) {
      if (patterns.some((pattern) => pattern.test(text))) return reason;
    }
    return undefined;
  },
});

export default defineProvider({
  id: 'claude',
  program: 'claude',
  versionArgs: ['--version'],
  roles: ['implementer', 'reviewer'],
  efforts: CLAUDE_EFFORTS,
  isValidModel: isValidModelId,
  implementer: {
    ...implementer,
    modes: ['implementation', 'analysis'],
    stability: 'experimental',
    probedVersions: ['2.1.285', '2.1.311', '2.1.355', '2.1.358'],
    limitations: [
      'Not for untrusted tasks: experimental implementer.',
      'Bash inside the CLI sandbox can write in .git; the core fingerprints the Git directory around every round and detects the change afterwards instead of preventing it.',
      'Background processes started by Bash run in another process group and can outlive the CLI.',
      "Bash commands in zsh read /etc/zshenv, which the runner does not control, and $ZDOTDIR/.zshenv, where the core points ZDOTDIR to an empty read-only directory; a command that changes its mode could add a .zshenv for later commands of the run. In probes of 2.1.285 a .zshenv exported variables to commands but left the guard directory first on PATH.",
      'In print mode the CLI ignores invalid settings without an error, so a version that no longer accepts the sandbox settings passed with --settings would drop them silently; preflight accepts any CLI version, on macOS or Linux only. The settings were probed on 2.1.285, 2.1.311, 2.1.355 and 2.1.358; another version runs unchecked.',
      'Admin-managed (policy) settings still apply.',
    ],
    security: {
      noApprovalPrompts: enforced(
        '--permission-mode dontAsk (analysis) or acceptEdits (implementation) with --permission-prompts none',
      ),
      sandboxByMode: enforced(
        'analysis: --tools Read,Glob,Grep; implementation: file tools confined by --restricted, Bash only inside the CLI sandbox (--settings sandbox.enabled, allowUnsandboxedCommands false, failIfUnavailable true)',
      ),
      noCommandNetwork: enforced(
        '--settings sandbox.network.allowedDomains [] with strictAllowlist; --disallowedTools WebFetch,WebSearch',
      ),
      noUserConfiguration: enforced(
        '--safe-mode, --restricted, --strict-mcp-config, --disable-slash-commands',
      ),
      pathGuards: enforced(
        'processEnvironment puts the core guard directory first on PATH; in probes 2.1.355 and 2.1.358 put a directory of their own before it, and the guard git was still found first',
      ),
      isolatedEnvironment: enforced(
        "processEnvironment passes the core's isolated offline environment unchanged apart from PATH",
      ),
      schemaOutput: enforced('--output-format json --json-schema <writer schema>'),
      explicitResume: enforced(
        '--resume <session ID> with the UUID session_id of the previous envelope; a resumed round must report the same ID',
      ),
      readOnlyTools: notSupported(
        'The implementer writes in implementation mode; analysis mode has read-only tools only.',
      ),
    },
  },
  reviewer: {
    ...reviewer,
    modes: ['implementation', 'analysis'],
    stability: 'experimental',
    probedVersions: ['2.1.285', '2.1.311', '2.1.355', '2.1.358'],
    limitations: [
      'Preflight accepts any CLI version, on macOS or Linux only. The reviewer was probed on 2.1.285, 2.1.311, 2.1.355 and 2.1.358; another version may change flags unchecked.',
      'Admin-managed (policy) settings still apply.',
    ],
    security: {
      noApprovalPrompts: enforced('--permission-mode dontAsk'),
      sandboxByMode: notSupported(
        'The reviewer has no command tool; it reads a read-only copy of the repository made by the core.',
      ),
      noCommandNetwork: notSupported(
        'The reviewer has no command or web tool (--tools Read,Glob,Grep); no network sandbox is configured.',
      ),
      noUserConfiguration: enforced(
        '--safe-mode, --restricted, --strict-mcp-config, --disable-slash-commands',
      ),
      pathGuards: notSupported('The reviewer has no command tool; the core adds no guards.'),
      isolatedEnvironment: enforced(
        "processEnvironment passes the core's allowlisted environment unchanged",
      ),
      schemaOutput: enforced('--output-format json --json-schema <review schema>'),
      explicitResume: notSupported(
        'Every review attempt is a new session (--no-session-persistence).',
      ),
      readOnlyTools: enforced('--tools Read,Glob,Grep'),
    },
  },
});
