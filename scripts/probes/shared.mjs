// Shared by cli-check.mjs and codex-rules-check.mjs.
import { execFile } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { userInfo } from 'node:os';
import { promisify } from 'node:util';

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
