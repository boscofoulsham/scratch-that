import { spawnSync } from 'node:child_process';

export class GitError extends Error {
  constructor(args, result) {
    const stderr = (result.stderr || '').toString().trim();
    super(`git ${args.join(' ')} failed${stderr ? `: ${stderr}` : ''}`);
    this.status = result.status;
    this.stderr = stderr;
  }
}

// Fixed identity for snapshot commits, so they work even when the user has no
// user.name / user.email configured, and never look like the user's own commits.
const IDENTITY = {
  GIT_AUTHOR_NAME: 'agent-ctrlz',
  GIT_AUTHOR_EMAIL: 'agent-ctrlz@localhost',
  GIT_COMMITTER_NAME: 'agent-ctrlz',
  GIT_COMMITTER_EMAIL: 'agent-ctrlz@localhost',
};

function baseEnv(extra) {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', ...IDENTITY };
  // Never inherit an index override: we always choose the index explicitly.
  delete env.GIT_INDEX_FILE;
  return { ...env, ...extra };
}

// Settings for every command that hashes or writes working-tree files, so a
// snapshot stores the exact bytes on disk and undo writes them back unchanged:
// no CRLF conversion, no clean/smudge filters (in-tree .gitattributes are
// ignored via GIT_ATTR_SOURCE, git 2.40+), no fsmonitor or split index that
// could leave files in .git or trust stale data.
export const RAW_CONFIG = [
  '-c', 'core.autocrlf=false',
  '-c', 'core.safecrlf=false',
  '-c', 'core.fsmonitor=false',
  '-c', 'core.splitIndex=false',
];
export const RAW_ENV = { GIT_ATTR_SOURCE: '4b825dc642cb6eb9a060e54bf8d69288fbee4904' };

/** Run git and return { status, stdout, stderr } without throwing on failure. */
export function gitRaw(args, opts = {}) {
  const result = spawnSync('git', args, {
    cwd: opts.cwd,
    env: baseEnv(opts.env),
    input: opts.input,
    encoding: 'utf8',
    maxBuffer: 1024 * 1024 * 512,
  });
  if (result.error) {
    if (result.error.code === 'ENOENT') {
      throw new Error('git was not found on PATH. agent-ctrlz needs git installed.');
    }
    throw result.error;
  }
  return { status: result.status, stdout: result.stdout, stderr: result.stderr || '' };
}

/**
 * Run git and return stdout as a string (a Buffer with encoding: 'buffer').
 * opts: cwd, env (merged), input, allowFail (return null instead of throwing),
 * shielded, encoding, maxBuffer, stdio
 */
export function git(args, opts = {}) {
  const result = spawnSync('git', args, {
    cwd: opts.cwd,
    env: baseEnv(opts.env),
    // spawnSync encodes a string input with `encoding`, which 'buffer' is not.
    input: typeof opts.input === 'string' && opts.encoding === 'buffer' ? Buffer.from(opts.input) : opts.input,
    // encoding 'buffer' returns raw bytes (file contents).
    encoding: opts.encoding || 'utf8',
    maxBuffer: opts.maxBuffer || 1024 * 1024 * 512,
    stdio: opts.stdio,
    // shielded: run git in its own process group so a Ctrl+C in the terminal
    // can't kill it half way through writing files (we finish, then exit).
    detached: !!opts.shielded && process.platform !== 'win32',
  });
  if (result.error) {
    if (result.error.code === 'ENOENT') {
      throw new Error('git was not found on PATH. agent-ctrlz needs git installed.');
    }
    throw result.error;
  }
  if (result.status !== 0) {
    if (opts.allowFail) return null;
    throw new GitError(args, result);
  }
  return result.stdout;
}

/** Run git with the terminal attached (for diff output with pager and colour). */
export function gitInherit(args, opts = {}) {
  const result = spawnSync('git', args, {
    cwd: opts.cwd,
    env: baseEnv(opts.env),
    stdio: 'inherit',
  });
  return result.status ?? 1;
}
