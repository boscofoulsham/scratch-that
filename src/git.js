import os from 'node:os';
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
  GIT_AUTHOR_NAME: 'scratch-that',
  GIT_AUTHOR_EMAIL: 'scratch-that@localhost',
  GIT_COMMITTER_NAME: 'scratch-that',
  GIT_COMMITTER_EMAIL: 'scratch-that@localhost',
};

function baseEnv(extra) {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', ...IDENTITY };
  // Never inherit an index override: we always choose the index explicitly.
  delete env.GIT_INDEX_FILE;
  return { ...env, ...extra };
}

// Settings for every command that hashes working-tree files, so a snapshot
// stores the exact bytes on disk: no CRLF conversion, no clean filters from
// the global attributes file (core.attributesFile, default
// ~/.config/git/attributes), no fsmonitor or split index that could leave
// files in .git or trust stale data. In-tree .gitattributes and the system
// attributes file are switched off through the environment (rawEnv in
// repo.js). See https://git-scm.com/docs/gitattributes for where git reads
// attributes from.
export const RAW_CONFIG = [
  '-c', 'core.autocrlf=false',
  '-c', 'core.safecrlf=false',
  '-c', 'core.fsmonitor=false',
  '-c', 'core.splitIndex=false',
  '-c', `core.attributesFile=${os.devNull}`,
];

let versionCache = null;
/** git's version as [major, minor], or [0, 0] if unknown. */
export function gitVersion() {
  if (!versionCache) {
    const r = spawnSync('git', ['--version'], { encoding: 'utf8' });
    const m = /(\d+)\.(\d+)/.exec(r.stdout || '');
    versionCache = m ? [Number(m[1]), Number(m[2])] : [0, 0];
  }
  return versionCache;
}

export const gitAtLeast = (major, minor) => {
  const [a, b] = gitVersion();
  return a > major || (a === major && b >= minor);
};

/** Run git and return { status, stdout, stderr } without throwing on failure. */
export function gitRaw(args, opts = {}) {
  const result = spawnSync('git', args, {
    cwd: opts.cwd,
    env: baseEnv(opts.env),
    input: opts.input,
    encoding: 'utf8',
    maxBuffer: 1024 * 1024 * 512,
    detached: !!opts.shielded && process.platform !== 'win32', // see git() below
  });
  if (result.error) {
    if (result.error.code === 'ENOENT') {
      throw new Error('git was not found on PATH. scratch-that needs git installed.');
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
      throw new Error('git was not found on PATH. scratch-that needs git installed.');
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
