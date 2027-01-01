// Ringi Gate project profile of this repository: an installed release of
// Ringi checks changes to its own code. It imports nothing, so no edited file
// of scripts/ runs in the runner. Every field is described in docs/profile.md;
// fields left out take the core defaults.
export const PROFILE = {
  checks: {
    'npm test': { program: 'npm', args: ['test'], timeoutMs: 20 * 60_000 },
    'npm run test:examples': {
      program: 'npm',
      args: ['run', 'test:examples'],
      timeoutMs: 5 * 60_000,
    },
    'git diff --check': {
      program: 'git',
      args: ['diff', '--check'],
      timeoutMs: 2 * 60_000,
    },
  },
  checkSets: {
    base: ['git diff --check', 'npm run test:examples', 'npm test'],
    docs: ['git diff --check'],
  },
  reviewer: {
    provider: 'claude',
    profiles: { standard: [{ model: 'claude-opus-5-6', effort: 'medium' }] },
    defaultProfile: 'standard',
    fallbackProfile: null,
  },
  // ringi hook runs these and the base set; the gates and the review share
  // 28 minutes (docs/agent-hosts.md).
  hosts: { checks: ['npm test'] },
};
