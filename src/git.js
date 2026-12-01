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

/**
 * Run git and return stdout as a string.
 * opts: cwd, env (merged), input, allowFail (return null instead of throwing)
 */
export function git(args, opts = {}) {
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
