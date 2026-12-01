import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { git } from './git.js';

const GITLINK = '160000';

/**
 * Compare two trees. Returns [{ status, path, oldMode, newMode }] where status
 * is A (only in `to`), D (only in `from`), M (content/mode changed) or T (type
 * changed, e.g. file -> symlink). Renames are reported as D + A.
 */
export function diffTrees(repo, from, to) {
  if (from === to) return [];
  const out = git(['diff-tree', '-r', '--raw', '-z', '--no-renames', from, to], {
    cwd: repo.top,
  });
  const parts = out.split('\0');
  const changes = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const head = parts[i];
    const file = parts[i + 1];
    if (!head.startsWith(':')) continue;
    const [oldMode, newMode, , , status] = head.slice(1).split(' ');
    changes.push({ status: status[0], path: file, oldMode, newMode });
  }
  return changes;
}

/** Changes that agent-ctrlz will act on (nested repositories are skipped). */
export function actionable(changes) {
  return changes.filter((c) => c.oldMode !== GITLINK && c.newMode !== GITLINK);
}

export function skippedNested(changes) {
  return changes.filter((c) => c.oldMode === GITLINK || c.newMode === GITLINK);
}

function removeEmptyParents(top, file) {
  let dir = path.dirname(file);
  while (dir.startsWith(top) && dir !== top) {
    try {
      fs.rmdirSync(dir);
    } catch {
      return; // not empty (or already gone)
    }
    dir = path.dirname(dir);
  }
}

/**
 * Make the working tree match `toTree`, given that it currently matches
 * `fromTree`. Only paths that differ are written or removed. Files ignored by
 * .gitignore are never touched. The user's index and HEAD are not touched.
 */
export function applyTree(repo, fromTree, toTree, changes = diffTrees(repo, fromTree, toTree)) {
  const todo = actionable(changes);

  // 1. Remove files that should not exist in the target. Done first so that a
  //    file can be replaced by a directory of the same name.
  for (const c of todo) {
    if (c.status !== 'D') continue;
    const abs = path.join(repo.top, c.path);
    fs.rmSync(abs, { force: true });
    removeEmptyParents(repo.top, abs);
  }

  // 2. Write files that are new or changed, with the right mode, using a
  //    private index loaded with the target tree.
  const write = todo.filter((c) => c.status !== 'D').map((c) => c.path);
  if (write.length) {
    fs.mkdirSync(repo.stateDir, { recursive: true });
    const tmp = path.join(
      repo.stateDir,
      `restore.${process.pid}.${crypto.randomBytes(4).toString('hex')}`,
    );
    try {
      const env = { GIT_INDEX_FILE: tmp };
      git(['read-tree', toTree], { cwd: repo.top, env });
      // A directory that now must be a file: clear it if it is empty.
      for (const p of write) {
        const abs = path.join(repo.top, p);
        try {
          if (fs.lstatSync(abs).isDirectory()) fs.rmdirSync(abs);
        } catch {
          /* missing or not empty: checkout-index will report it */
        }
      }
      git(['checkout-index', '-f', '-z', '--stdin'], {
        cwd: repo.top,
        env,
        input: write.join('\0') + '\0',
      });
    } finally {
      fs.rmSync(tmp, { force: true });
      fs.rmSync(`${tmp}.lock`, { force: true });
    }
  }
  return todo;
}
