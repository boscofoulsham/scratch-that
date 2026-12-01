import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { git } from './git.js';

export const REF_ROOT = 'refs/agent-ctrlz';
export const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

export class NotARepoError extends Error {}

/**
 * Find the git work tree that contains `dir`.
 * Returns null when `dir` is not inside a git work tree.
 */
export function findRepo(dir) {
  const out = git(
    ['rev-parse', '--show-toplevel', '--absolute-git-dir', '--git-common-dir'],
    { cwd: dir, allowFail: true },
  );
  if (!out) return null;
  const [top, gitDir, commonRaw] = out.trim().split('\n');
  if (!top || !gitDir) return null;
  const commonDir = path.resolve(dir, commonRaw);
  // Linked worktrees share refs with the main repo, so each worktree gets its
  // own namespace: "main" for the main work tree, the worktree name otherwise.
  const isLinked = path.resolve(gitDir) !== path.resolve(commonDir);
  const key = isLinked ? sanitize(path.basename(gitDir)) : 'main';
  const stateDir = path.join(gitDir, 'agent-ctrlz');
  return {
    top,
    gitDir,
    key,
    refPrefix: `${REF_ROOT}/${key}/`,
    stateDir,
    statePath: path.join(stateDir, 'state.json'),
  };
}

export function openRepo(dir) {
  const repo = findRepo(dir);
  if (!repo) {
    throw new NotARepoError(
      `${dir} is not inside a git repository.\n` +
        'agent-ctrlz stores checkpoints as git objects, so it needs a git repo.\n' +
        'Run `git init` here first (you do not need to commit anything).',
    );
  }
  return repo;
}

function sanitize(s) {
  return s.replace(/[^A-Za-z0-9._-]/g, '_') || 'wt';
}

function tmpIndexPath(repo) {
  fs.mkdirSync(repo.stateDir, { recursive: true });
  const rand = crypto.randomBytes(4).toString('hex');
  return path.join(repo.stateDir, `index.${process.pid}.${rand}`);
}

function cleanupIndex(file) {
  for (const f of [file, `${file}.lock`]) {
    try {
      fs.rmSync(f, { force: true });
    } catch {
      /* ignore */
    }
  }
}

/**
 * Write the current state of the working tree (tracked + untracked files,
 * minus anything .gitignore'd) into the object database and return its tree id.
 *
 * Uses a private temporary index (GIT_INDEX_FILE), so the user's index, HEAD
 * and branches are never touched. The user's index is copied first only to
 * reuse its stat cache, which keeps this fast on big repos.
 */
export function snapshotTree(repo) {
  const tmp = tmpIndexPath(repo);
  try {
    const attempt = (seedFromRealIndex) => {
      cleanupIndex(tmp);
      if (seedFromRealIndex) {
        try {
          const real = path.join(repo.gitDir, 'index');
          const st = fs.statSync(real);
          fs.copyFileSync(real, tmp);
          // Keep the original mtime. Git's "racy clean" check compares each
          // entry's mtime with the index file's own mtime; a fresh mtime on
          // the copy would make git trust stale stat data and miss same-size
          // edits made within the same second.
          fs.utimesSync(tmp, st.atime, st.mtime);
        } catch {
          /* no index yet (fresh repo) - start empty */
        }
      }
      const env = { GIT_INDEX_FILE: tmp };
      const added = git(['add', '--all', '--', '.'], { cwd: repo.top, env, allowFail: true });
      if (added === null) return null;
      return git(['write-tree'], { cwd: repo.top, env, allowFail: true });
    };
    let tree = attempt(true);
    // A copied index can be unusable (e.g. caught mid-write). Retry from empty.
    if (!tree) tree = attempt(false);
    if (!tree) {
      // Surface the real error.
      const env = { GIT_INDEX_FILE: tmp };
      git(['add', '--all', '--', '.'], { cwd: repo.top, env });
      tree = git(['write-tree'], { cwd: repo.top, env });
    }
    return tree.trim();
  } finally {
    cleanupIndex(tmp);
  }
}

function parseSeq(ref, prefix) {
  const tail = ref.slice(prefix.length);
  return /^\d+$/.test(tail) ? Number(tail) : null;
}

/** All checkpoints for this work tree, oldest first. */
export function listCheckpoints(repo) {
  const out = git(
    [
      'for-each-ref',
      '--format=%(refname)%00%(objectname)%00%(tree)%00%(contents)%1e',
      repo.refPrefix,
    ],
    { cwd: repo.top },
  );
  const list = [];
  for (const rec of out.split('\x1e')) {
    const trimmed = rec.replace(/^\n/, '');
    if (!trimmed) continue;
    const [ref, commit, tree, contents = ''] = trimmed.split('\0');
    const seq = parseSeq(ref, repo.refPrefix);
    if (seq === null) continue;
    let meta = {};
    const jsonLine = contents
      .split('\n')
      .reverse()
      .find((l) => l.startsWith('{'));
    if (jsonLine) {
      try {
        meta = JSON.parse(jsonLine);
      } catch {
        /* keep empty */
      }
    }
    list.push({ seq, ref, commit, tree, ...meta, kind: meta.kind || 'unknown' });
  }
  list.sort((a, b) => a.seq - b.seq);
  return list;
}

const MAX_PROMPT = 4000;

/**
 * Record a checkpoint. `tree` may be passed in when it was already computed.
 * meta: { kind, agent, session, turn, prompt, ... }
 */
export function createCheckpoint(repo, meta, tree = snapshotTree(repo)) {
  const record = {
    v: 1,
    time: new Date().toISOString(),
    ...meta,
  };
  if (typeof record.prompt === 'string' && record.prompt.length > MAX_PROMPT) {
    record.prompt = `${record.prompt.slice(0, MAX_PROMPT)}…`;
  }
  const subject = `agent-ctrlz ${record.kind}${record.agent ? ` (${record.agent})` : ''}`;
  const message = `${subject}\n\n${JSON.stringify(record)}\n`;
  // No parent: each checkpoint stands alone, so pruning a ref really frees it.
  const commit = git(['commit-tree', '--no-gpg-sign', tree], {
    cwd: repo.top,
    input: message,
  }).trim();

  // Allocate the next sequence number. update-ref with an empty old value
  // refuses to overwrite, so two hooks racing cannot clobber each other.
  let seq = nextSeq(repo);
  for (let i = 0; i < 50; i++, seq++) {
    const ref = `${repo.refPrefix}${String(seq).padStart(8, '0')}`;
    const ok = git(['update-ref', ref, commit, ''], { cwd: repo.top, allowFail: true });
    if (ok !== null) return { seq, ref, commit, tree, ...record };
  }
  throw new Error('could not allocate a checkpoint ref');
}

function nextSeq(repo) {
  const out = git(['for-each-ref', '--format=%(refname)', repo.refPrefix], { cwd: repo.top });
  let max = 0;
  for (const line of out.split('\n')) {
    const seq = parseSeq(line.trim(), repo.refPrefix);
    if (seq !== null && seq > max) max = seq;
  }
  return max + 1;
}

export function deleteRefs(repo, refs) {
  if (!refs.length) return;
  const input = refs.map((r) => `delete ${r}\n`).join('');
  git(['update-ref', '--stdin'], { cwd: repo.top, input });
}

export function loadState(repo) {
  try {
    const s = JSON.parse(fs.readFileSync(repo.statePath, 'utf8'));
    if (!Array.isArray(s.stack)) s.stack = [];
    return s;
  } catch {
    return { stack: [] };
  }
}

export function saveState(repo, state) {
  fs.mkdirSync(repo.stateDir, { recursive: true });
  const tmp = `${repo.statePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`);
  fs.renameSync(tmp, repo.statePath);
}
