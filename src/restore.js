import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { git, gitRaw } from './git.js';
import { createCheckpoint, emptyTree } from './repo.js';
import { procStart, stillRunning } from './proc.js';
import { caseInsensitive, nameOnDisk } from './names.js';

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

/** Changes that scratch-that will act on (nested repositories are skipped). */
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
    try {
      walk(repo.top, p, inside);
    } catch (e) {
      blocked.push({ path: p, reason: `is a folder that can't be read (${e.code || e.message}), so it can't be replaced`, forceable: false });
      continue;
    }
    const nestedRepo = inside.find((e) => e.nestedRepo);
    if (nestedRepo) {
      blocked.push({
        path: p,
        reason: `is a folder holding a nested git repo (${nestedRepo.path}); scratch-that never touches nested repos`,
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
  blocked.push(...unwritable(repo, changes, keep, deleteSet));
  return { changes, keep, nested, excluded, forcePaths: [...new Set(forcePaths)], blocked };
}

/**
 * Folders the plan has to change something in that this user can't write
 * to (or enter). Refusing up front beats stopping half way through.
 */
function unwritable(repo, changes, keep, deleteSet) {
  const checked = new Map();
  const bad = [];
  const canWrite = (rel) => {
    if (!checked.has(rel)) {
      let ok = true;
      try {
        fs.accessSync(path.join(repo.top, rel), fs.constants.W_OK | fs.constants.X_OK);
      } catch {
        ok = false;
      }
      checked.set(rel, ok);
      if (!ok) bad.push({ path: rel || '.', reason: "is a folder you can't write to, so files in it can't be changed", forceable: false });
    }
    return checked.get(rel);
  };
  const touched = [
    ...changes.filter((c) => !(c.status === 'D' && keep.has(c.path))).map((c) => c.path),
    ...deleteSet,
  ];
  for (const p of new Set(touched)) {
    // The nearest folder that exists above the path: files are removed from
    // it, or new files and folders made in it.
    let dir = path.posix.dirname(p);
    for (;;) {
      const rel = dir === '.' ? '' : dir;
      const st = lstat(path.join(repo.top, rel));
      if (st && st.isDirectory()) {
        canWrite(rel);
        break;
      }
      if (!rel) break;
      dir = path.posix.dirname(dir);
    }
  }
  return bad;
}

const algoOf = (repo) => (repo.objectFormat === 'sha256' ? 'sha256' : 'sha1');

// One read buffer shared by every hash, so checking 20,000 files doesn't
// allocate 20,000 buffers.
const READ_BUF = Buffer.alloc(1024 * 1024);

/**
 * Git object id of a file or symlink's current bytes, hashed raw (as
 * `git hash-object --no-filters` would). null if it changed while being read
 * or isn't a regular file or symlink.
 */
export function blobId(abs, algo) {
  const st = fs.lstatSync(abs);
  const h = crypto.createHash(algo);
  if (st.isSymbolicLink()) {
    const data = fs.readlinkSync(abs, { encoding: 'buffer' });
    h.update(`blob ${data.length}\0`);
    h.update(data);
    return h.digest('hex');
  }
  if (!st.isFile()) return null; // a FIFO or socket: never open it (it could block)
  const fd = fs.openSync(abs, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    h.update(`blob ${size}\0`);
    let total = 0;
    for (;;) {
      const n = fs.readSync(fd, READ_BUF, 0, READ_BUF.length, null);
      if (!n) break;
      total += n;
      h.update(READ_BUF.subarray(0, n)); // update() copies, so reusing READ_BUF is safe
    }
    if (total !== size) return null; // changed while reading
    return h.digest('hex');
  } finally {
    fs.closeSync(fd);
  }
}

/** Every entry of a tree, recursively: Map path -> { mode, type, sha, size }. */
export function treeEntries(repo, tree, { sizes = false } = {}) {
  const args = ['ls-tree', '-r', '-z', '--full-tree'];
  if (sizes) args.push('-l');
  const out = git([...args, tree], { cwd: repo.top });
  const m = new Map();
  for (const rec of out.split('\0')) {
    if (!rec) continue;
    const tab = rec.indexOf('\t');
    const [mode, type, sha, size] = rec.slice(0, tab).split(/ +/);
    m.set(rec.slice(tab + 1), { mode, type, sha, size: sizes ? Number(size) : undefined });
  }
  return m;
}

/** Does the file or symlink at `abs` hold exactly the content of tree entry `entry`? */
function sameAs(abs, entry, algo) {
  if (!entry) return false;
  try {
    const st = fs.lstatSync(abs);
    if (st.isSymbolicLink() !== (entry.mode === '120000')) return false;
    return blobId(abs, algo) === entry.sha;
  } catch {
    return false;
  }
}

/**
 * The last check before anything is written or deleted: every existing file
 * the plan touches must have exactly its current bytes stored in `savedTree`
 * (the safety checkpoint). Returns a list of problems; empty means safe.
 */
export function verifyRecoverable(repo, savedTree, p) {
  let algo = repo.objectFormat ? algoOf(repo) : null;
  if (!algo) {
    const fmt = gitRaw(['rev-parse', '--show-object-format'], { cwd: repo.top });
    algo = fmt.status === 0 && fmt.stdout.trim() === 'sha256' ? 'sha256' : 'sha1';
  }
  const saved = treeEntries(repo, savedTree);
  const problems = [];
  const ci = caseInsensitive(repo.top);
  const listing = new Map();
  const seen = new Set();
  const check = (asked, fromDisk = false) => {
    // On a case-insensitive disk, what is there may have another case
    // (Notes.md for notes.md): check that file, under its own name.
    const rel = ci && !fromDisk ? nameOnDisk(repo.top, asked, listing) : asked;
    if (!rel) return;
    if (rel !== asked) {
      if (seen.has(rel)) return;
      seen.add(rel);
    }
    const abs = path.join(repo.top, rel);
    const st = lstat(abs);
    if (!st) return; // nothing there to lose
    if (st.isDirectory()) {
      const inside = [];
      walk(repo.top, rel, inside);
      for (const e of inside) {
        if (e.nestedRepo) problems.push(`${e.path} (a nested git repo)`);
        else check(e.path, true);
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

// Trash folders of applies running in this process (so recovery skips them).
const ACTIVE = new Set();

// link() can fail like this on file systems without hard links, or when .git
// is on another file system than the work tree; then copy instead.
const NO_LINK = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'EXDEV', 'ENOSYS', 'EMLINK', 'EACCES']);
// Blobs above this size are streamed from git straight into their file.
const BIG_BLOB = 64 * 1024 * 1024;

/**
 * One undo / redo / restore being applied. Nothing is ever written over or
 * deleted in place:
 *   - Every file or symlink that has to go (deleted, or replaced by new
 *     content) is first renamed into .git/scratch-that/trash/<op>/files/. A
 *     rename is atomic, so a program saving the file at that moment either
 *     saved before it (and its bytes are in the trash) or saves after it (and
 *     its file is simply new, left alone or moved aside like any other).
 *   - The moved copy is then hashed. Only if it matches the safety checkpoint
 *     byte for byte is it deleted. Otherwise it is kept and, at the end, saved
 *     as a "rescued" checkpoint.
 *   - New content is written to a staging folder first (straight from git's
 *     object store, raw bytes), then hard-linked into place. link() never
 *     replaces an existing file: if something appeared at the path meanwhile,
 *     it is moved aside (and kept if it isn't saved) and the link is retried.
 *   - If the process is killed part way, the trash folder is still there; the
 *     next undo/redo/restore/list saves whatever is in it (recoverInterrupted).
 */
class Apply {
  constructor(repo, savedTree, targetTree) {
    this.repo = repo;
    this.algo = algoOf(repo);
    this.savedTree = savedTree;
    this.targetTree = targetTree;
    this.saved = treeEntries(repo, savedTree);
    this.id = `${Date.now().toString(36)}-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
    this.dir = path.join(repo.stateDir, 'trash', this.id);
    this.rescued = []; // [{ rel, file }] kept because they don't match the safety checkpoint
    this.skipped = []; // [{ path, reason }]
    this.touched = false; // has the work tree been changed yet?
    this.okDirs = new Set(); // work tree folders checked to be real folders
    this.trashDirs = new Set();
    this.n = 0;
    fs.mkdirSync(path.join(this.dir, 'stage'), { recursive: true });
    fs.writeFileSync(
      path.join(this.dir, 'op.json'),
      `${JSON.stringify({ pid: process.pid, start: procStart(process.pid), savedTree, targetTree, time: new Date().toISOString() })}\n`,
    );
    ACTIVE.add(this.id);
  }

  abs(rel) {
    return path.join(this.repo.top, ...rel.split('/'));
  }

  skip(rel, reason) {
    this.skipped.push({ path: rel, reason });
  }

  /**
   * Write the target content of every path in `writes` to the staging folder.
   * Runs before anything in the work tree changes, so a git error or a full
   * disk here leaves the work tree untouched. Returns Map rel -> { file } or
   * { link: Buffer }.
   */
  stage(writes) {
    const staged = new Map();
    if (!writes.length) return staged;
    const entries = treeEntries(this.repo, this.targetTree, { sizes: true });
    const bySha = new Map();
    for (const rel of writes) {
      const e = entries.get(rel);
      if (!e || e.type !== 'blob') throw new Error(`${rel} is not a file in the target checkpoint`);
      if (!bySha.has(e.sha)) bySha.set(e.sha, { size: e.size, items: [] });
      bySha.get(e.sha).items.push({ rel, mode: e.mode });
    }
    const stageFile = (mode) => ({
      file: path.join(this.dir, 'stage', String(this.n++)),
      mode: mode === '100755' ? 0o777 : 0o666, // the umask applies, as with git checkout
    });
    const writeAll = (items, data) => {
      for (const it of items) {
        if (it.mode === '120000') {
          staged.set(it.rel, { link: Buffer.from(data) });
        } else {
          const s = stageFile(it.mode);
          fs.writeFileSync(s.file, data, { flag: 'wx', mode: s.mode });
          staged.set(it.rel, { file: s.file });
        }
      }
    };
    let batch = [];
    let batchBytes = 0;
    const flush = () => {
      if (!batch.length) return;
      // cat-file --batch prints raw blob bytes: no filters, no line-ending changes.
      const buf = git(['cat-file', '--batch'], {
        cwd: this.repo.top,
        input: `${batch.join('\n')}\n`,
        encoding: 'buffer',
        maxBuffer: batchBytes + batch.length * 200 + 1024 * 1024,
        shielded: true,
      });
      let pos = 0;
      for (const sha of batch) {
        const nl = buf.indexOf(10, pos);
        const [id, type, size] = buf.toString('utf8', pos, nl).split(' ');
        if (id !== sha || type !== 'blob') throw new Error(`git cat-file could not read ${sha} (${type || 'missing'})`);
        const start = nl + 1;
        writeAll(bySha.get(sha).items, buf.subarray(start, start + Number(size)));
        pos = start + Number(size) + 1;
      }
      batch = [];
      batchBytes = 0;
    };
    for (const [sha, { size, items }] of bySha) {
      if (size > BIG_BLOB && items.every((it) => it.mode !== '120000')) {
        this.stageBig(sha, size, items, stageFile, staged);
        continue;
      }
      if (batch.length && batchBytes + size > BIG_BLOB) flush();
      batch.push(sha);
      batchBytes += size;
    }
    flush();
    return staged;
  }

  stageBig(sha, size, items, stageFile, staged) {
    let first = null;
    for (const it of items) {
      const s = stageFile(it.mode);
      if (!first) {
        const fd = fs.openSync(s.file, 'wx', s.mode);
        try {
          git(['cat-file', 'blob', sha], { cwd: this.repo.top, stdio: ['ignore', fd, 'pipe'], shielded: true });
          if (fs.fstatSync(fd).size !== size) throw new Error(`git cat-file wrote the wrong size for ${sha}`);
        } finally {
          fs.closeSync(fd);
        }
        first = s.file;
      } else {
        fs.copyFileSync(first, s.file, fs.constants.COPYFILE_EXCL);
        fs.chmodSync(s.file, s.mode & ~process.umask());
      }
      staged.set(it.rel, { file: s.file });
    }
  }

  /** A free spot in the trash for `rel`. */
  slotFor(rel) {
    for (let k = 0; ; k++) {
      const base = path.join(this.dir, k ? `files.${k}` : 'files');
      const file = path.join(base, ...rel.split('/'));
      if (lstat(file)) continue; // already used by an earlier move in this run
      const parent = path.dirname(file);
      if (!this.trashDirs.has(parent)) {
        try {
          fs.mkdirSync(parent, { recursive: true });
        } catch (e) {
          if (e.code === 'EEXIST' || e.code === 'ENOTDIR') continue;
          throw e;
        }
        this.trashDirs.add(parent);
      }
      if (lstat(parent)?.isDirectory()) return { rel, file };
    }
  }

  /**
   * Make the work tree folder `relDir` ('' = the top) the current directory
   * of this process, and check that it is the real folder: every folder from
   * the top down to it is a real folder (no symlinks), and the folder the
   * process is now in is that same folder (device and inode). Every rename,
   * link and mkdir after this uses a name relative to it, so a folder swapped
   * for a symlink (or moved) after the check can't redirect them outside the
   * work tree: they still land in the folder that was checked.
   * Returns 'ok', 'missing', 'not-dir' or 'link'.
   */
  pin(relDir) {
    const top = this.repo.top;
    const abs = relDir ? this.abs(relDir) : top;
    try {
      process.chdir(abs);
    } catch (e) {
      if (e.code === 'ENOENT') return 'missing';
      if (e.code === 'ENOTDIR') return 'not-dir';
      throw e;
    }
    let st = fs.statSync(top);
    let cur = top;
    for (const part of relDir ? relDir.split('/') : []) {
      cur = path.join(cur, part);
      st = lstat(cur);
      if (!st) return 'missing';
      if (st.isSymbolicLink()) return 'link';
      if (!st.isDirectory()) return 'not-dir';
    }
    const here = fs.statSync('.');
    if (here.dev !== st.dev || here.ino !== st.ino) return 'link';
    return 'ok';
  }

  /** pin(), with a skip recorded for `rel` when the folder isn't the real one. */
  pinFor(rel, relDir) {
    const where = this.pin(relDir);
    if (where === 'link') this.skip(rel, `${relDir || '.'} is no longer the folder it was (replaced by a link or moved while this ran), so nothing was done through it`);
    else if (where === 'not-dir') this.skip(rel, 'a folder above it was replaced by a file while this ran');
    return where;
  }

  /**
   * Move the file or symlink `name` (in the pinned folder; `rel` is its path
   * in the work tree) into the trash. Returns its slot, or null if it was gone.
   */
  displace(rel, name) {
    const slot = this.slotFor(rel);
    try {
      fs.renameSync(name, slot.file);
    } catch (e) {
      if (e.code === 'ENOENT') return null;
      if (e.code !== 'EXDEV') throw e;
      // .git is on another file system: park it next to the original instead
      // (recorded first, so an interrupted run can still find it).
      const side = `.${name}.scratch-that-${this.id}-${this.n++}`;
      fs.appendFileSync(path.join(this.dir, 'aside'), `${rel}\0${path.join(path.dirname(this.abs(rel)), side)}\0`);
      try {
        fs.renameSync(name, side);
      } catch (e2) {
        if (e2.code === 'ENOENT') return null;
        throw e2;
      }
      slot.file = path.join(path.dirname(this.abs(rel)), side);
      slot.local = side; // valid while the same folder is pinned
    }
    this.touched = true;
    return slot;
  }

  /** A moved file: delete it if the safety checkpoint has exactly its bytes, else keep it. */
  settle(slot) {
    const file = slot.local || slot.file;
    if (sameAs(file, this.saved.get(slot.rel), this.algo)) fs.rmSync(file, { force: true });
    else this.keep(slot);
    delete slot.local;
  }

  /**
   * Keep a moved file: it is saved as a rescued checkpoint at the end. A file
   * parked beside the original (EXDEV) is stored in git right now, by its
   * name in the pinned folder: its absolute path may no longer reach it by
   * the end (the folder moved, or swapped for a symlink). The parked file
   * itself stays until that checkpoint exists.
   */
  keep(slot) {
    if (slot.local) {
      try {
        Object.assign(slot, this.store(slot.local), { stored: true });
      } catch {
        /* saved by its absolute path at the end, as before */
      }
    }
    this.rescued.push(slot);
  }

  /** Write the file or symlink `name` in the pinned folder to git: { sha, mode }. */
  store(name) {
    const st = fs.lstatSync(name);
    if (st.isSymbolicLink()) {
      const sha = git(['hash-object', '-w', '--stdin'], {
        cwd: this.repo.top,
        input: fs.readlinkSync(name, { encoding: 'buffer' }),
        shielded: true,
      }).trim();
      return { sha, mode: '120000' };
    }
    if (!st.isFile()) throw new Error(`${name} is not a file`);
    const { O_RDONLY, O_NOFOLLOW = 0, O_NONBLOCK = 0 } = fs.constants;
    const fd = fs.openSync(name, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    try {
      const fst = fs.fstatSync(fd);
      if (!fst.isFile()) throw new Error(`${name} is not a file`);
      // The open file is git's stdin: streamed, so a large file is fine.
      const sha = git(['hash-object', '-w', '--no-filters', '--stdin'], {
        cwd: this.repo.top,
        stdio: [fd, 'pipe', 'pipe'],
        shielded: true,
      }).trim();
      return { sha, mode: fst.mode & 0o111 ? '100755' : '100644' };
    } finally {
      fs.closeSync(fd);
    }
  }

  /** Put a moved file back as `name` in the pinned folder, never over something new. */
  putBack(slot, name) {
    const local = slot.local;
    const file = local || slot.file;
    delete slot.local;
    try {
      const st = fs.lstatSync(file);
      if (st.isSymbolicLink()) fs.symlinkSync(fs.readlinkSync(file, { encoding: 'buffer' }), name);
      else fs.linkSync(file, name);
      fs.rmSync(file, { force: true });
      return;
    } catch {
      /* try a rename below */
    }
    try {
      if (!lstat(name)) {
        fs.renameSync(file, name);
        return;
      }
    } catch {
      /* keep it */
    }
    // Couldn't put it back: keep it, it gets saved.
    slot.local = local;
    this.keep(slot);
    delete slot.local;
  }

  /** Remove the folders above `rel` that are now empty, except `keepDirs`. */
  removeEmptyParents(rel, keepDirs) {
    let dir = path.posix.dirname(rel);
    while (dir !== '.' && !keepDirs.has(dir)) {
      const parent = path.posix.dirname(dir);
      if (this.pin(parent === '.' ? '' : parent) !== 'ok') break;
      try {
        fs.rmdirSync(path.posix.basename(dir));
      } catch {
        break; // not empty (or already gone)
      }
      this.okDirs.delete(dir);
      dir = parent;
    }
  }

  /** Remove the work tree folder `rel` if it holds only empty folders. Throws otherwise. */
  removeEmptyTree(rel) {
    if (this.pin(rel) !== 'ok') throw new Error(`${rel} is no longer the folder it was`);
    for (const e of fs.readdirSync('.', { withFileTypes: true })) {
      if (!e.isDirectory()) throw new Error(`refusing to remove ${rel}: it is not empty`);
      this.removeEmptyTree(`${rel}/${e.name}`);
    }
    const parent = path.posix.dirname(rel);
    if (this.pin(parent === '.' ? '' : parent) !== 'ok') throw new Error(`${parent} is no longer the folder it was`);
    fs.rmdirSync(path.posix.basename(rel));
    this.okDirs.delete(rel);
  }

  remove(rel, keepDirs) {
    const dir = path.posix.dirname(rel);
    const where = this.pinFor(rel, dir === '.' ? '' : dir);
    if (where !== 'ok') return; // 'missing': already gone; otherwise pinFor recorded the skip
    const name = path.posix.basename(rel);
    const st = lstat(name);
    if (!st || st.isDirectory()) return; // gone, or a folder made here since: left alone
    const slot = this.displace(rel, name);
    if (slot) this.settle(slot);
    this.removeEmptyParents(rel, keepDirs);
  }

  /**
   * Make every parent of `rel` a folder. Something in the way (made since
   * the checks) is moved aside first. Each folder is made from its own
   * checked parent; `okDirs` only remembers which ones exist, and the caller
   * pins the last one, which checks the whole chain again.
   */
  makeParents(rel) {
    const parts = rel.split('/');
    let cur = '';
    for (let i = 0; i < parts.length - 1; i++) {
      const parent = cur;
      cur = cur ? `${cur}/${parts[i]}` : parts[i];
      if (this.okDirs.has(cur)) continue;
      if (this.pinFor(rel, parent) !== 'ok') return false;
      const name = parts[i];
      let st = lstat(name);
      if (st && !st.isDirectory()) {
        const slot = this.displace(cur, name);
        if (slot) this.settle(slot);
        st = lstat(name);
      }
      if (!st) {
        try {
          fs.mkdirSync(name);
          this.touched = true;
        } catch (e) {
          if (e.code !== 'EEXIST') throw e;
        }
        st = lstat(name);
      }
      if (!st || !st.isDirectory()) {
        this.skip(rel, `${cur} could not be made a folder`);
        return false;
      }
      this.okDirs.add(cur);
    }
    return true;
  }

  /** Pin the folder `rel` goes in, making it first if needed. */
  pinParent(rel) {
    const dir = path.posix.dirname(rel);
    const relDir = dir === '.' ? '' : dir;
    for (let tries = 0; tries < 2; tries++) {
      if (!this.makeParents(rel)) return false;
      const where = this.pin(relDir);
      if (where === 'ok') return true;
      if (where === 'link') {
        this.pinFor(rel, relDir); // records the skip
        return false;
      }
      // A folder remembered as made was removed or replaced by a file since:
      // forget the chain and make it again (once).
      for (const d of [...this.okDirs]) if (relDir === d || relDir.startsWith(`${d}/`)) this.okDirs.delete(d);
    }
    this.skip(rel, `${relDir} could not be made a folder`);
    return false;
  }

  put(rel, src) {
    if (!this.pinParent(rel)) return;
    const name = path.posix.basename(rel);
    let st = lstat(name);
    if (st && st.isDirectory()) {
      // A folder that becomes a file. plan() made sure everything in it was
      // deleted above, so it holds at most empty folders now.
      try {
        this.removeEmptyTree(rel);
      } catch {
        return this.skip(rel, 'a folder with files in it is there now');
      }
      if (!this.pinParent(rel)) return;
      st = lstat(name);
      if (st) return this.skip(rel, 'something was made at this path while this ran');
    }
    const old = st ? this.displace(rel, name) : null;
    try {
      this.place(rel, name, src);
    } catch (e) {
      if (old) this.putBack(old, name);
      throw e;
    }
    if (old) this.settle(old);
  }

  /** Create `name` in the pinned folder from staged content, never replacing an existing file. */
  place(rel, name, src) {
    for (let i = 0; ; i++) {
      try {
        if (src.link) fs.symlinkSync(src.link, name);
        else this.linkIn(src.file, name);
        this.touched = true;
        return;
      } catch (e) {
        if (e.code !== 'EEXIST' || i >= 5) throw e;
        // Something was saved at this path a moment ago: move it aside
        // (it is kept unless its bytes are saved), then try again.
        const st = lstat(name);
        if (st && st.isDirectory()) return this.skip(rel, 'a folder was made at this path while this ran');
        const slot = st ? this.displace(rel, name) : null;
        if (slot) this.settle(slot);
      }
    }
  }

  linkIn(stageFile, name) {
    if (!this.copyOnly) {
      try {
        fs.linkSync(stageFile, name);
        return;
      } catch (e) {
        if (!NO_LINK.has(e.code)) throw e;
        this.copyOnly = true;
      }
    }
    // COPYFILE_EXCL: fails with EEXIST instead of replacing.
    fs.copyFileSync(stageFile, name, fs.constants.COPYFILE_EXCL);
  }

  /**
   * Save anything kept, then remove this run's trash folder. If something
   * kept could not be saved, the trash folder stays, so the next command
   * tries again (recoverInterrupted); nothing in it is deleted.
   */
  finish(meta) {
    const res = this.rescued.length ? saveRescued(this.repo, this.savedTree, this.rescued, meta) : { checkpoints: [], saved: [], unsaved: [] };
    if (!res.unsaved.length) {
      fs.rmSync(this.dir, { recursive: true, force: true });
      try {
        fs.rmdirSync(path.dirname(this.dir));
      } catch {
        /* other runs' folders are still there */
      }
    }
    return res;
  }
}

/**
 * Make the working tree match `toTree`, given that it currently matches
 * `fromTree` (the safety checkpoint, just saved). Only paths that differ are
 * written or removed; paths in `keep` and nested repos are left alone.
 * Directories in `keepDirs` are never removed. The user's index and HEAD are
 * not touched. See class Apply for how nothing is ever lost.
 *
 * Returns { rescued: [paths saved in `checkpoints`], unsaved: [{ rel, file }],
 * skipped: [{ path, reason }], checkpoints }. `unsaved` are files that changed
 * while this ran and could not be saved: they are left where they are.
 * On failure throws, with err.touched (false: the work tree was not changed)
 * and err.result.
 */
export function applyTree(repo, fromTree, toTree, { changes, keep = new Set(), keepDirs = new Set(), meta = {} } = {}) {
  const todo = (changes || actionable(diffTrees(repo, fromTree, toTree))).filter(
    (c) => !(c.status === 'D' && keep.has(c.path)),
  );
  const op = new Apply(repo, fromTree, toTree);
  // The apply moves the process from folder to folder (see Apply.pin); put it
  // back where it was afterwards.
  let cwd = null;
  try {
    cwd = process.cwd();
  } catch {
    /* the current folder was deleted */
  }
  try {
    return runApply(op, todo, keepDirs, meta);
  } finally {
    ACTIVE.delete(op.id);
    for (const d of [cwd, repo.top]) {
      try {
        if (d) process.chdir(d);
        break;
      } catch {
        /* try the next */
      }
    }
  }
}

function runApply(op, todo, keepDirs, meta) {
  const deletes = todo.filter((c) => c.status === 'D').map((c) => c.path).sort();
  const writes = todo.filter((c) => c.status !== 'D').map((c) => c.path).sort();
  let failure = null;
  try {
    const staged = op.stage(writes);
    // Deletes first, so a file can be replaced by a folder of the same name.
    for (const rel of deletes) op.remove(rel, keepDirs);
    for (const rel of writes) op.put(rel, staged.get(rel));
  } catch (e) {
    failure = e;
  }
  // finish() runs git, and saves files by absolute path: leave the work tree.
  try {
    process.chdir(op.repo.top);
  } catch {
    /* the paths it uses are absolute */
  }
  let saved = { checkpoints: [], saved: [], unsaved: [] };
  try {
    saved = op.finish(meta);
  } catch (e) {
    const msg = `could not save the files that changed while this ran (${e.message}). They are kept in ${op.dir}`;
    if (failure) failure.message += `; also ${msg}`;
    else failure = new Error(msg);
  }
  const result = { rescued: saved.saved, unsaved: saved.unsaved, skipped: op.skipped, checkpoints: saved.checkpoints };
  if (failure) {
    failure.touched = op.touched;
    failure.result = result;
    throw failure;
  }
  return result;
}

/**
 * Save files kept aside as one or more "rescued" checkpoints: `baseTree`
 * (the safety checkpoint) with each kept file's raw bytes in place. A path
 * kept twice (moved aside, then something new saved there and moved aside
 * too) goes into a second checkpoint, so no version is dropped. So does a
 * path kept together with a path inside it (w and w/made.txt): git can't
 * hold a file and a folder of the same name in one tree.
 *
 * A kept copy is deleted only once its path and bytes are checked to be in
 * a checkpoint made here, and only if it still holds those bytes. Anything
 * else stays where it is and is listed in `unsaved`.
 *
 * Returns { checkpoints, saved: [paths], unsaved: [{ rel, file }] }.
 */
export function saveRescued(repo, baseTree, slots, meta = {}) {
  const base = baseTree || emptyTree(repo);
  const algo = algoOf(repo);
  let baseEntries = new Map();
  try {
    baseEntries = treeEntries(repo, base);
  } catch {
    /* unreadable base: the kept files alone */
  }
  const records = [];
  const plain = [];
  const slotOf = new Map(); // record -> the slot it came from
  for (const s of slots) {
    if (s.stored) {
      records.push(s); // already stored in git while its folder was pinned (Apply.keep)
      slotOf.set(s, s);
      // Still reachable here but written to since: save those bytes too.
      if (!lstat(s.file) || sameAs(s.file, s, algo)) continue;
    }
    const st = lstat(s.file);
    if (!st) continue;
    if (st.isSymbolicLink()) {
      const sha = git(['hash-object', '-w', '--stdin'], {
        cwd: repo.top,
        input: fs.readlinkSync(s.file, { encoding: 'buffer' }),
        shielded: true,
      }).trim();
      const r = { ...s, stored: false, mode: '120000', sha };
      records.push(r);
      slotOf.set(r, s);
    } else if (st.isFile()) {
      plain.push({ rec: { ...s, stored: false, mode: st.mode & 0o111 ? '100755' : '100644' }, slot: s });
    }
  }
  for (let i = 0; i < plain.length; i += 200) {
    const chunk = plain.slice(i, i + 200);
    // --no-filters: the bytes exactly as they are, whatever the attributes say.
    const ids = git(['hash-object', '-w', '--no-filters', '--', ...chunk.map((p) => p.rec.file)], {
      cwd: repo.top,
      shielded: true,
    })
      .trim()
      .split('\n');
    chunk.forEach((p, j) => {
      const r = { ...p.rec, sha: ids[j] };
      records.push(r);
      slotOf.set(r, p.slot);
    });
  }
  const zero = '0'.repeat(algo === 'sha256' ? 64 : 40);
  const checkpoints = [];
  const inCheckpoint = new Set(); // records whose path and bytes are in a checkpoint made here
  let left = records;
  while (left.length) {
    // One checkpoint can hold each path once, and never a path together with
    // a path inside it (a file `w` and `w/made.txt`): the index would keep
    // only one of them. Anything that clashes waits for the next checkpoint.
    const now = [];
    const later = [];
    const taken = new Set(); // paths in `now`
    const folders = new Set(); // every folder above a path in `now`
    for (const r of left) {
      const parts = r.rel.split('/');
      const above = parts.slice(1).map((_, k) => parts.slice(0, k + 1).join('/'));
      if (taken.has(r.rel) || folders.has(r.rel) || above.some((a) => taken.has(a))) {
        later.push(r);
        continue;
      }
      now.push(r);
      taken.add(r.rel);
      for (const a of above) folders.add(a);
    }
    const idx = path.join(repo.stateDir, `rescue-index.${process.pid}.${crypto.randomBytes(4).toString('hex')}`);
    let tree;
    try {
      const env = { GIT_INDEX_FILE: idx };
      git(['read-tree', base], { cwd: repo.top, env, shielded: true });
      let input = '';
      for (const r of now) {
        // A kept file replaces whatever the base has at a parent path or below it.
        const parts = r.rel.split('/');
        for (let k = 1; k < parts.length; k++) {
          const p = parts.slice(0, k).join('/');
          if (baseEntries.has(p)) input += `0 ${zero}\t${p}\0`;
        }
        for (const key of baseEntries.keys()) if (key.startsWith(`${r.rel}/`)) input += `0 ${zero}\t${key}\0`;
        input += `${r.mode} ${r.sha}\t${r.rel}\0`;
      }
      git(['update-index', '-z', '--index-info'], { cwd: repo.top, env, input, shielded: true });
      tree = git(['write-tree'], { cwd: repo.top, env, shielded: true }).trim();
    } finally {
      fs.rmSync(idx, { force: true });
      fs.rmSync(`${idx}.lock`, { force: true });
    }
    // Check, don't assume: each kept file must be in the tree by its path.
    const written = treeEntries(repo, tree);
    const there = now.filter((r) => {
      const e = written.get(r.rel);
      return e && e.sha === r.sha && e.mode === r.mode;
    });
    if (there.length) {
      checkpoints.push(
        createCheckpoint(
          repo,
          { kind: 'rescued', agent: 'scratch-that', note: meta.note || 'files that changed while undo/redo/restore ran', paths: there.map((r) => r.rel).slice(0, 100) },
          tree,
        ),
      );
      for (const r of there) inCheckpoint.add(r);
    }
    left = later;
  }
  // Delete a kept copy only if the bytes it holds now are in a checkpoint
  // made above (it may have been written to since it was hashed).
  const byFile = new Map();
  for (const r of records) {
    if (!byFile.has(r.file)) byFile.set(r.file, []);
    byFile.get(r.file).push(r);
  }
  const unsaved = [];
  for (const [file, rs] of byFile) {
    if (!lstat(file)) {
      // Out of reach now (its folder moved): fine if its bytes are saved.
      if (!rs.some((r) => inCheckpoint.has(r))) unsaved.push({ rel: rs[0].rel, file });
      continue;
    }
    if (rs.some((r) => inCheckpoint.has(r) && sameAs(file, { mode: r.mode, sha: r.sha }, algo))) fs.rmSync(file, { force: true });
    else unsaved.push({ rel: rs[0].rel, file });
  }
  const savedSlots = new Set([...inCheckpoint].map((r) => slotOf.get(r)));
  return { checkpoints, saved: slots.filter((s) => savedSlots.has(s)).map((s) => s.rel), unsaved };
}

function listTrash(base, rel, out) {
  let entries = [];
  try {
    entries = fs.readdirSync(path.join(base, rel), { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const child = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) listTrash(base, child, out);
    else out.push({ rel: child, file: path.join(base, child) });
  }
}

/**
 * An undo/redo/restore that was killed part way leaves its trash folder
 * behind. Files in it whose bytes are in that run's safety checkpoint are
 * deleted; anything else is saved as a "rescued" checkpoint. Call only while
 * holding the apply lock. Returns [{ id, kept, checkpoints, unsaved }]; a
 * trash folder with anything unsaved stays, to be tried again next time.
 */
export function recoverInterrupted(repo) {
  const root = path.join(repo.stateDir, 'trash');
  let names = [];
  try {
    names = fs.readdirSync(root);
  } catch {
    return [];
  }
  const algo = algoOf(repo);
  const found = [];
  for (const name of names) {
    const dir = path.join(root, name);
    let info = {};
    try {
      info = JSON.parse(fs.readFileSync(path.join(dir, 'op.json'), 'utf8'));
    } catch {
      /* killed before op.json was written: nothing was moved yet */
    }
    if (ACTIVE.has(name)) continue;
    if (info.pid && info.pid !== process.pid && stillRunning(info.pid, info.start)) continue;
    const slots = [];
    let subs = [];
    try {
      subs = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const sub of subs) if (/^files(\.\d+)?$/.test(sub)) listTrash(path.join(dir, sub), '', slots);
    try {
      const parts = fs.readFileSync(path.join(dir, 'aside'), 'utf8').split('\0');
      for (let i = 0; i + 1 < parts.length; i += 2) if (lstat(parts[i + 1])) slots.push({ rel: parts[i], file: parts[i + 1] });
    } catch {
      /* none parked beside the originals */
    }
    let saved = new Map();
    try {
      if (info.savedTree) saved = treeEntries(repo, info.savedTree);
    } catch {
      /* keep everything */
    }
    const kept = slots.filter((s) => {
      if (!sameAs(s.file, saved.get(s.rel), algo)) return true;
      fs.rmSync(s.file, { force: true });
      return false;
    });
    const res = kept.length
      ? saveRescued(repo, info.savedTree, kept, { note: `files left by an interrupted undo/redo/restore (${name})` })
      : { checkpoints: [], saved: [], unsaved: [] };
    if (!res.unsaved.length) fs.rmSync(dir, { recursive: true, force: true });
    found.push({ id: name, kept: res.saved, checkpoints: res.checkpoints, unsaved: res.unsaved });
  }
  try {
    fs.rmdirSync(root);
  } catch {
    /* not empty */
  }
  return found;
}
