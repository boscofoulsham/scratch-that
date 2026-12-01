import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { git, gitRaw, RAW_CONFIG, RAW_ENV } from './git.js';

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

/** Directories in a tree (every level), as a Set of relative paths. */
export function treeDirs(repo, tree) {
  const out = git(['ls-tree', '-r', '-d', '-z', '--name-only', '--full-tree', tree], { cwd: repo.top });
  return new Set(out.split('\0').filter(Boolean));
}

/**
 * Which of `paths` would be ignored under the .gitignore files of `tree`
 * (plus .git/info/exclude and core.excludesFile)? Used so that undo never
 * deletes a file just because a later .gitignore change made it visible.
 */
export function ignoredUnderTree(repo, tree, paths) {
  if (!paths.length) return new Set();
  const out = git(['ls-tree', '-r', '-z', '--full-tree', tree], { cwd: repo.top });
  const rules = [];
  for (const rec of out.split('\0')) {
    if (!rec) continue;
    const tab = rec.indexOf('\t');
    const [, type, sha] = rec.slice(0, tab).split(' ');
    const p = rec.slice(tab + 1);
    if (type === 'blob' && path.posix.basename(p) === '.gitignore') rules.push({ p, sha });
  }
  fs.mkdirSync(repo.stateDir, { recursive: true });
  const tmp = fs.mkdtempSync(path.join(repo.stateDir, 'ignore-'));
  try {
    for (const r of rules) {
      const abs = path.join(tmp, r.p);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, git(['cat-file', 'blob', r.sha], { cwd: repo.top }));
    }
    // A scratch work tree holding only the target's .gitignore files, with the
    // real git dir for info/exclude and config. check-ignore is read only.
    const res = gitRaw(
      ['--git-dir', repo.gitDir, '--work-tree', tmp, 'check-ignore', '--no-index', '-z', '--stdin'],
      { cwd: tmp, input: `${paths.join('\0')}\0` },
    );
    if (res.status !== 0 && res.status !== 1) {
      throw new Error(`git check-ignore failed: ${res.stderr.trim()}`);
    }
    return new Set(res.stdout.split('\0').filter(Boolean));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function lstat(abs) {
  try {
    return fs.lstatSync(abs);
  } catch {
    return null;
  }
}

/** All entries under a real directory (no symlink following), relative to top. */
function walk(top, rel, outList) {
  for (const e of fs.readdirSync(path.join(top, rel), { withFileTypes: true })) {
    const child = path.posix.join(rel, e.name);
    if (e.name === '.git') {
      outList.push({ path: child, nestedRepo: true });
    } else if (e.isDirectory()) {
      walk(top, child, outList);
    } else {
      outList.push({ path: child });
    }
  }
}

/** Nearest folder above `p` (inside the work tree) that holds a `.git`, or null. */
function nestedRepoOf(top, p, cache) {
  const parts = p.split('/');
  for (let i = 1; i < parts.length; i++) {
    const a = parts.slice(0, i).join('/');
    if (!cache.has(a)) cache.set(a, fs.existsSync(path.join(top, a, '.git')));
    if (cache.get(a)) return a;
  }
  return null;
}

const under = (p, dir) => p === dir || p.startsWith(`${dir}/`);

/**
 * Work out what making the work tree match `toTree` would do, starting from
 * snapshot `fromTree`. Returns:
 *   changes   - actionable changes (files to write or delete)
 *   keep      - Set of paths that are not in the target only because they
 *               were ignored then; they are left alone
 *   nested    - submodules / nested repos (gitlinks) that are skipped
 *   excluded  - [{ path, reason }] changes left out because the path is inside
 *               a nested git repo or could not be read into the snapshot
 *   forcePaths- files on disk that the plan would overwrite or delete but
 *               that are in no snapshot yet (ignored files); the caller must
 *               snapshot them before applying
 *   blocked   - [{ path, reason, forceable }] reasons to refuse
 */
export function plan(repo, fromTree, toTree, { force = false, skipped = [] } = {}) {
  const all = diffTrees(repo, fromTree, toTree);
  const nested = skippedNested(all);
  const excluded = [];
  const cache = new Map();
  const changes = [];
  for (const c of actionable(all)) {
    const sk = skipped.find((s) => under(c.path, s));
    const nr = sk ? null : nestedRepoOf(repo.top, c.path, cache);
    if (sk) excluded.push({ path: c.path, reason: `git could not read ${sk}, so it is not saved anywhere` });
    else if (nr) excluded.push({ path: c.path, reason: `inside the nested git repo ${nr}` });
    else changes.push(c);
  }
  const deletes = changes.filter((c) => c.status === 'D').map((c) => c.path);
  const keep = ignoredUnderTree(repo, toTree, deletes);
  const deleteList = new Set(deletes);
  const deleteSet = new Set(deletes.filter((p) => !keep.has(p)));
  const forcePaths = [];
  const blocked = [];

  for (const c of changes) {
    if (c.status === 'D') continue;
    const p = c.path;
    // Each parent must end up a directory, so a file or symlink in the way
    // goes, after it has been saved.
    const parts = p.split('/');
    let parentInTheWay = false;
    for (let i = 1; i < parts.length; i++) {
      const a = parts.slice(0, i).join('/');
      const st = lstat(path.join(repo.top, a));
      if (!st || st.isDirectory()) continue;
      parentInTheWay = true;
      if (skipped.some((s) => under(a, s))) {
        blocked.push({ path: a, reason: 'could not be read, so it cannot be saved before it is replaced', forceable: false });
        break;
      }
      if (deleteSet.has(a)) break;
      // In the snapshot already (then it's saved), or saved by forcePaths.
      keep.delete(a);
      deleteSet.add(a);
      if (!deleteList.has(a)) forcePaths.push(a);
      break; // anything below a non-directory doesn't exist yet
    }
    if (parentInTheWay) continue;
    const st = lstat(path.join(repo.top, p));
    if (!st) continue;
    if (!st.isDirectory()) {
      // A file on disk that is in no snapshot (ignored now) would be
      // overwritten: save it first.
      if (c.status === 'A') forcePaths.push(p);
      continue;
    }
    // A real directory where the target has a file. Everything inside must
    // be something the plan deletes anyway; otherwise refuse.
    const inside = [];
    walk(repo.top, p, inside);
    const nestedRepo = inside.find((e) => e.nestedRepo);
    if (nestedRepo) {
      blocked.push({
        path: p,
        reason: `is a folder holding a nested git repo (${nestedRepo.path}); agent-ctrlz never touches nested repos`,
        forceable: false,
      });
      continue;
    }
    const unreadable = inside.find((e) => skipped.some((s) => under(e.path, s)));
    if (unreadable) {
      blocked.push({ path: p, reason: `is a folder holding ${unreadable.path}, which git could not read`, forceable: false });
      continue;
    }
    // Files in the snapshot (even ones the target ignored) are saved, so they
    // can go to make room. Files in no snapshot need --force (then get saved).
    const keptInside = [...keep].filter((k) => k.startsWith(`${p}/`));
    const leftovers = inside.map((e) => e.path).filter((q) => !deleteSet.has(q) && !keep.has(q));
    if (!force && leftovers.length) {
      blocked.push({
        path: p,
        reason: `is a folder holding ${leftovers.length} ignored file(s) that are in no checkpoint (e.g. ${leftovers[0]})`,
        forceable: true,
      });
      continue;
    }
    for (const k of keptInside) {
      keep.delete(k);
      deleteSet.add(k);
    }
    forcePaths.push(...leftovers);
  }
  return { changes, keep, nested, excluded, forcePaths: [...new Set(forcePaths)], blocked };
}

/** Git object id of a file or symlink's current bytes, as git would hash it raw. */
function blobId(abs, algo) {
  const st = fs.lstatSync(abs);
  const h = crypto.createHash(algo);
  if (st.isSymbolicLink()) {
    const data = Buffer.from(fs.readlinkSync(abs));
    h.update(`blob ${data.length}\0`);
    h.update(data);
    return h.digest('hex');
  }
  const fd = fs.openSync(abs, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    h.update(`blob ${size}\0`);
    const buf = Buffer.alloc(1024 * 1024);
    let total = 0;
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (!n) break;
      total += n;
      h.update(n === buf.length ? buf : buf.subarray(0, n));
    }
    if (total !== size) return null; // changed while reading
    return h.digest('hex');
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * The last check before anything is written or deleted: every existing file
 * the plan touches must have exactly its current bytes stored in `savedTree`
 * (the safety checkpoint). Returns a list of problems; empty means safe.
 */
export function verifyRecoverable(repo, savedTree, p) {
  const fmt = gitRaw(['rev-parse', '--show-object-format'], { cwd: repo.top });
  const algo = fmt.status === 0 && fmt.stdout.trim() === 'sha256' ? 'sha256' : 'sha1';
  const saved = new Map();
  const out = git(['ls-tree', '-r', '-z', '--full-tree', savedTree], { cwd: repo.top });
  for (const rec of out.split('\0')) {
    if (!rec) continue;
    const tab = rec.indexOf('\t');
    const [mode, , sha] = rec.slice(0, tab).split(' ');
    saved.set(rec.slice(tab + 1), { mode, sha });
  }
  const problems = [];
  const check = (rel) => {
    const abs = path.join(repo.top, rel);
    const st = lstat(abs);
    if (!st) return; // nothing there to lose
    if (st.isDirectory()) {
      const inside = [];
      walk(repo.top, rel, inside);
      for (const e of inside) {
        if (e.nestedRepo) problems.push(`${e.path} (a nested git repo)`);
        else check(e.path);
      }
      return;
    }
    const entry = saved.get(rel);
    if (!entry) {
      problems.push(`${rel} (not in the safety checkpoint)`);
      return;
    }
    let id = null;
    try {
      id = blobId(abs, algo);
    } catch {
      id = null;
    }
    if (id !== entry.sha) problems.push(`${rel} (changed after it was saved)`);
  };
  const seen = new Set();
  for (const c of p.changes) {
    if (c.status === 'D' && p.keep.has(c.path)) continue;
    // The path itself, and any parent that is a file or symlink in the way.
    // Nothing below a non-directory parent exists, so stop there.
    const parts = c.path.split('/');
    for (let i = 1; i <= parts.length; i++) {
      const a = parts.slice(0, i).join('/');
      const leaf = i === parts.length;
      if (!leaf) {
        const st = lstat(path.join(repo.top, a));
        if (!st || st.isDirectory()) continue;
      }
      if (!seen.has(a)) {
        seen.add(a);
        check(a);
      }
      break;
    }
  }
  return problems;
}

function removeEmptyParents(top, file, keepDirs) {
  let dir = path.dirname(file);
  while (dir.startsWith(top) && dir !== top) {
    const rel = path.relative(top, dir).split(path.sep).join('/');
    if (keepDirs.has(rel)) return;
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
 * `fromTree`. Only paths that differ are written or removed; paths in `keep`
 * and nested repos are left alone. Directories in `keepDirs` are never
 * removed. The user's index and HEAD are not touched.
 */
export function applyTree(repo, fromTree, toTree, { changes, keep = new Set(), keepDirs = new Set() } = {}) {
  const todo = changes || actionable(diffTrees(repo, fromTree, toTree));

  // 1. Remove files that should not exist in the target. Done first so that a
  //    file can be replaced by a directory of the same name.
  for (const c of todo) {
    if (c.status !== 'D' || keep.has(c.path)) continue;
    const abs = path.join(repo.top, c.path);
    fs.rmSync(abs, { force: true });
    removeEmptyParents(repo.top, abs, keepDirs);
  }

  // 2. Write files that are new or changed, raw bytes and the right mode,
  //    using a private index loaded with the target tree.
  const write = todo.filter((c) => c.status !== 'D').map((c) => c.path);
  if (write.length) {
    fs.mkdirSync(repo.stateDir, { recursive: true });
    const tmp = path.join(repo.stateDir, `restore.${process.pid}.${crypto.randomBytes(4).toString('hex')}`);
    try {
      const env = { GIT_INDEX_FILE: tmp, ...RAW_ENV };
      git([...RAW_CONFIG, 'read-tree', toTree], { cwd: repo.top, env, shielded: true });
      // A directory that must become a file: plan() made sure it only holds
      // files that were just deleted, so it is empty now (or holds empty dirs).
      for (const p of write) {
        const abs = path.join(repo.top, p);
        const st = lstat(abs);
        if (st && st.isDirectory()) removeEmptyTree(abs);
      }
      git([...RAW_CONFIG, 'checkout-index', '-f', '-z', '--stdin'], {
        cwd: repo.top,
        env,
        shielded: true,
        input: write.join('\0') + '\0',
      });
    } finally {
      fs.rmSync(tmp, { force: true });
      fs.rmSync(`${tmp}.lock`, { force: true });
    }
  }
  return todo;
}

/** Remove a directory tree that contains only empty directories. Throws otherwise. */
function removeEmptyTree(abs) {
  for (const e of fs.readdirSync(abs, { withFileTypes: true })) {
    if (!e.isDirectory()) throw new Error(`refusing to remove ${abs}: it is not empty`);
    removeEmptyTree(path.join(abs, e.name));
  }
  fs.rmdirSync(abs);
}
