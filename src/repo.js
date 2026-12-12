import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { git, gitRaw, gitAtLeast, RAW_CONFIG } from './git.js';
import { caseInsensitive, renamedByCase } from './names.js';

export const REF_ROOT = 'refs/scratch-that';
export const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const EMPTY_TREE_SHA256 = '6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321';

/** The empty tree's id in this repo's object format (sha1 or sha256). */
export function emptyTree(repo) {
  return repo.objectFormat === 'sha256' ? EMPTY_TREE_SHA256 : EMPTY_TREE;
}

/**
 * Environment for commands that hash working-tree files: read attributes
 * from the empty tree instead of the in-tree .gitattributes files
 * (GIT_ATTR_SOURCE, git 2.41+; see https://git-scm.com/docs/git), and skip
 * the system-wide $(prefix)/etc/gitattributes (GIT_ATTR_NOSYSTEM).
 */
export function rawEnv(repo) {
  return { GIT_ATTR_SOURCE: emptyTree(repo), GIT_ATTR_NOSYSTEM: '1' };
}

const ATTRS = ['text', 'eol', 'crlf', 'filter', 'ident', 'working-tree-encoding'];

/** Does this attributes file hold any rule (not just blank lines and comments)? */
function hasRules(file) {
  try {
    return fs.readFileSync(file, 'utf8').split('\n').some((l) => l.trim() && !l.trim().startsWith('#'));
  } catch {
    return false;
  }
}

/**
 * Attribute rules git still applies when hashing files, which the settings
 * above can't switch off: $GIT_DIR/info/attributes always, and in-tree
 * .gitattributes on git before 2.41. When there are any, every file they
 * convert (line endings, filters, ident, encoding) is stored again with its
 * raw bytes. `run` runs git with the snapshot's index.
 */
function storeRawWhereAttributesApply(repo, run) {
  const listed = run(['ls-files', '-s', '-z']);
  if (listed.status !== 0) throw new Error(`git ls-files failed: ${listed.stderr.trim()}`);
  const entries = new Map();
  for (const rec of listed.stdout.split('\0')) {
    if (!rec) continue;
    const tab = rec.indexOf('\t');
    const [mode, sha] = rec.slice(0, tab).split(' ');
    entries.set(rec.slice(tab + 1), { mode, sha });
  }
  const inTree = !gitAtLeast(2, 41) && [...entries.keys()].some((p) => path.posix.basename(p) === '.gitattributes');
  if (!inTree && !hasRules(path.join(repo.commonDir, 'info', 'attributes'))) return;
  const files = [...entries].filter(([p, e]) => (e.mode === '100644' || e.mode === '100755') && !p.includes('\n'));
  if (!files.length) return;
  const attrs = run(['check-attr', '-z', '--stdin', ...ATTRS], { input: `${files.map(([p]) => p).join('\0')}\0` });
  if (attrs.status !== 0) throw new Error(`git check-attr failed: ${attrs.stderr.trim()}`);
  const touched = new Set();
  const parts = attrs.stdout.split('\0');
  for (let i = 0; i + 2 < parts.length; i += 3) {
    if (parts[i + 2] !== 'unspecified' && parts[i + 2] !== 'unset') touched.add(parts[i]);
  }
  if (!touched.size) return;
  const list = [...touched];
  const hashed = run(['hash-object', '-w', '--no-filters', '--stdin-paths'], { input: `${list.join('\n')}\n` });
  if (hashed.status !== 0) throw new Error(`git hash-object failed: ${hashed.stderr.trim()}`);
  const ids = hashed.stdout.trim().split('\n');
  let input = '';
  list.forEach((p, i) => {
    const e = entries.get(p);
    if (ids[i] && ids[i] !== e.sha) input += `${e.mode} ${ids[i]}\t${p}\0`;
  });
  if (!input) return;
  const u = run(['update-index', '-z', '--index-info'], { input });
  if (u.status !== 0) throw new Error(`git update-index failed: ${u.stderr.trim()}`);
}

export class NotARepoError extends Error {}

/**
 * Find the git work tree that contains `dir`.
 * Returns null when `dir` is not inside a git work tree. Other git failures
 * (for example "dubious ownership") are thrown with git's own message.
 */
export function findRepo(dir) {
  const r = gitRaw(
    ['rev-parse', '--show-toplevel', '--absolute-git-dir', '--git-common-dir', '--show-object-format'],
    { cwd: dir },
  );
  if (r.status !== 0) {
    if (/not a git repository|must be run in a work tree|this operation must be run in a work tree/i.test(r.stderr)) {
      return null;
    }
    if (!fs.existsSync(dir)) return null;
    throw new Error(r.stderr.trim() || `git rev-parse failed in ${dir}`);
  }
  const [top, gitDir, commonRaw, format] = r.stdout.trim().split('\n');
  if (!top || !gitDir) return null;
  const commonDir = path.resolve(dir, commonRaw);
  // Linked worktrees share refs with the main repo, so each gets its own
  // namespace. The main work tree uses "main"; a linked one uses
  // "wt-<name>-<hash of its worktree id>", which cannot collide with "main"
  // or with another worktree whose name differs only by punctuation. The
  // worktree id (the folder name under .git/worktrees) survives `git worktree move`.
  const isLinked = path.resolve(gitDir) !== path.resolve(commonDir);
  const stateDir = path.join(gitDir, 'scratch-that');
  migrateLegacy(top, gitDir, stateDir, isLinked ? sanitize(path.basename(gitDir)) : null);
  let key = 'main';
  if (isLinked) {
    // The worktree id is reused if a worktree is removed and re-added under
    // the same name, so add a random id kept in the worktree's own git dir
    // (deleted with the worktree, kept by `git worktree move`).
    const id = path.basename(gitDir);
    key = `wt-${sanitize(id)}-${worktreeInstanceId(stateDir)}`;
  }
  return {
    top,
    gitDir,
    commonDir,
    // git before 2.25 echoes the unknown option back: those are sha1 repos.
    objectFormat: format === 'sha256' ? 'sha256' : 'sha1',
    key,
    refPrefix: `${REF_ROOT}/${key}/`,
    stateDir,
    statePath: path.join(stateDir, 'state.json'),
    privateIndex: path.join(stateDir, 'private-index'),
  };
}

export function openRepo(dir) {
  const repo = findRepo(dir);
  if (!repo) {
    throw new NotARepoError(
      `${dir} is not inside a git repository.\n` +
        'scratch-that stores checkpoints as git objects, so it needs a git repo.\n' +
        'Run `git init` here first (you do not need to commit anything).',
    );
  }
  return repo;
}

// scratch-that was called agent-ctrlz before its first release. Data from
// that name is moved over the first time a repo is opened.
const LEGACY = 'agent-ctrlz';

/** refname -> object id for every ref under `prefix`. */
function refsUnder(top, prefix) {
  const r = gitRaw(['for-each-ref', '--format=%(objectname) %(refname)', prefix], { cwd: top });
  if (r.status !== 0) return null;
  const m = new Map();
  for (const line of r.stdout.split('\n')) {
    const sp = line.indexOf(' ');
    if (sp > 0) m.set(line.slice(sp + 1), line.slice(0, sp));
  }
  return m;
}

/**
 * Move every ref under `from` to `to` (both end in '/') in one update-ref
 * transaction, which applies all or nothing and whose status is checked.
 * Checkpoint numbers are kept unless one is already taken under `to` (both
 * names wrote checkpoints): then all the moved ones are numbered after the
 * newest one already there, in their old order, so none is dropped or
 * overwritten. Retried if another process changed the refs meanwhile.
 * Returns { ok, seqMap: Map(oldSeq -> newSeq) }.
 */
function moveRefs(top, from, to) {
  for (let attempt = 0; attempt < 10; attempt++) {
    const old = refsUnder(top, from);
    const have = refsUnder(top, to);
    if (!old || !have) return { ok: false, seqMap: new Map() };
    if (!old.size) return { ok: true, seqMap: new Map() };
    const numbered = [];
    const named = [];
    for (const [ref, sha] of old) {
      const tail = ref.slice(from.length);
      const seq = parseSeq(ref, from);
      if (seq !== null && !tail.includes('/')) numbered.push({ ref, sha, seq });
      else named.push({ ref, sha, tail });
    }
    numbered.sort((a, b) => a.seq - b.seq);
    let max = 0;
    for (const ref of have.keys()) {
      const seq = parseSeq(ref, to);
      if (seq !== null && seq > max) max = seq;
    }
    const clash = numbered.some((x) => have.has(`${to}${String(x.seq).padStart(8, '0')}`));
    const seqMap = new Map();
    let input = '';
    numbered.forEach((x, i) => {
      const seq = clash ? max + i + 1 : x.seq;
      seqMap.set(x.seq, seq);
      input += `create ${to}${String(seq).padStart(8, '0')} ${x.sha}\ndelete ${x.ref} ${x.sha}\n`;
    });
    for (const x of named) {
      let name = `${to}${x.tail}`;
      for (let k = 1; have.has(name); k++) name = `${to}${x.tail}-${LEGACY}-${k}`;
      input += `create ${name} ${x.sha}\ndelete ${x.ref} ${x.sha}\n`;
    }
    const r = gitRaw(['update-ref', '--stdin'], { cwd: top, input });
    if (r.status === 0) return { ok: true, seqMap };
    // Another process moved them, or made a checkpoint with a number planned
    // here: look again.
  }
  return { ok: false, seqMap: new Map() };
}

function readWorktreeId(dir) {
  try {
    const id = fs.readFileSync(path.join(dir, 'worktree-id'), 'utf8').trim();
    return /^[0-9a-f]{12}$/.test(id) ? id : null;
  } catch {
    return null;
  }
}

/** Renumber the redo stack of a state.json whose checkpoints were renumbered. */
function renumberState(file, seqMap) {
  if (!seqMap.size || [...seqMap].every(([a, b]) => a === b)) return;
  try {
    const s = JSON.parse(fs.readFileSync(file, 'utf8'));
    const fix = (v) => (seqMap.has(v) ? seqMap.get(v) : v);
    for (const e of Array.isArray(s.stack) ? s.stack : []) {
      e.savedSeq = fix(e.savedSeq);
      e.targetSeq = fix(e.targetSeq);
    }
    fs.writeFileSync(file, `${JSON.stringify(s, null, 2)}\n`);
  } catch {
    /* no state, or unreadable: nothing to renumber */
  }
}

/**
 * refs/agent-ctrlz/* -> refs/scratch-that/*, then .git/agent-ctrlz ->
 * .git/scratch-that. The folder is moved only once every ref is moved, so if
 * moving the refs fails, all of this runs again the next time.
 * `linkedId`: the sanitized worktree id of a linked worktree, else null.
 */
function migrateLegacy(top, gitDir, stateDir, linkedId) {
  const old = path.join(gitDir, LEGACY);
  if (!fs.existsSync(old)) return;
  const all = refsUnder(top, `refs/${LEGACY}/`);
  if (!all) return;
  // One move per namespace (main, and one per linked worktree).
  const spaces = new Set();
  let ok = true;
  for (const ref of all.keys()) {
    const rest = ref.slice(`refs/${LEGACY}/`.length);
    spaces.add(rest.includes('/') ? `${rest.slice(0, rest.indexOf('/'))}/` : '');
  }
  const maps = new Map();
  for (const ns of spaces) {
    const m = moveRefs(top, `refs/${LEGACY}/${ns}`, `${REF_ROOT}/${ns}`);
    ok = ok && m.ok;
    maps.set(ns, m.seqMap);
  }
  if (!ok) return;
  const oldId = readWorktreeId(old);
  const myMap = maps.get(linkedId ? `wt-${linkedId}-${oldId}/` : 'main/') || new Map();
  if (fs.existsSync(stateDir)) {
    // Both names have state here. The new one wins; a linked worktree whose
    // old id differs gets its old checkpoints moved under its current id.
    const newId = readWorktreeId(stateDir);
    if (linkedId && oldId && newId && oldId !== newId) {
      const m = moveRefs(top, `${REF_ROOT}/wt-${linkedId}-${oldId}/`, `${REF_ROOT}/wt-${linkedId}-${newId}/`);
      if (!m.ok) return;
    }
    let dest = path.join(stateDir, `legacy-${LEGACY}`);
    for (let k = 1; fs.existsSync(dest); k++) dest = path.join(stateDir, `legacy-${LEGACY}-${k}`);
    try {
      fs.renameSync(old, dest);
    } catch {
      /* another process moved it first */
    }
    return;
  }
  renumberState(path.join(old, 'state.json'), myMap);
  try {
    fs.renameSync(old, stateDir);
  } catch {
    /* another process moved it first */
  }
}

function worktreeInstanceId(stateDir) {
  const file = path.join(stateDir, 'worktree-id');
  try {
    const id = fs.readFileSync(file, 'utf8').trim();
    if (/^[0-9a-f]{12}$/.test(id)) return id;
  } catch {
    /* not created yet */
  }
  fs.mkdirSync(stateDir, { recursive: true });
  try {
    fs.writeFileSync(file, `${crypto.randomBytes(6).toString('hex')}\n`, { flag: 'wx' });
  } catch (e) {
    if (e.code !== 'EEXIST') throw e; // another process made it first
  }
  return fs.readFileSync(file, 'utf8').trim();
}

/** Remove temp index files left by killed runs (dead pid, or over an hour old). */
function sweepTemp(repo) {
  let names = [];
  try {
    names = fs.readdirSync(repo.stateDir);
  } catch {
    return;
  }
  for (const n of names) {
    const m = /^(?:index|restore|rescue-index)\.(\d+)\.[0-9a-f]+(?:\.lock)?$/.exec(n);
    if (!m) continue;
    const pid = Number(m[1]);
    if (pid === process.pid) continue;
    let dead = false;
    try {
      process.kill(pid, 0);
    } catch (e) {
      dead = e.code === 'ESRCH';
    }
    let old = false;
    try {
      old = Date.now() - fs.statSync(path.join(repo.stateDir, n)).mtimeMs > 3600 * 1000;
    } catch {
      continue;
    }
    if (dead || old) fs.rmSync(path.join(repo.stateDir, n), { force: true });
  }
}

function sanitize(s) {
  return s.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 40) || 'wt';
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

// Paths git refuses to add. Each is excluded and the add is retried, so one
// odd folder (a nested repo with no commits, an unreadable file) can't stop
// every checkpoint.
const SKIP_PATTERNS = [
  /error: '(.+?)\/?' does not have a commit checked out/,
  /error: open\("(.+?)"\): Permission denied/,
  /error: unable to index file '?(.+?)'?$/m,
  /error: read error while indexing (.+?):/,
  /warning: could not open directory '(.+?)\/?': Permission denied/,
  /fatal: pathspec '(.+?)' is beyond a symbolic link/,
  /fatal: Pathspec '(.+?)' is in submodule '.+?'/,
];

function lsFiles(cwd, env) {
  const out = git(['ls-files', '-z'], { cwd, env });
  return out.split('\0').filter(Boolean);
}

function isFileOrLink(abs) {
  try {
    const st = fs.lstatSync(abs);
    return !st.isDirectory();
  } catch {
    return false;
  }
}

/**
 * Write the current state of the working tree into the object database.
 * Returns { tree, emptyDirs, skipped }.
 *
 * What is captured: every file git would add (tracked + untracked, minus
 * .gitignore'd ones), PLUS every path that was in a previous snapshot or is
 * tracked in the user's index, even if it is ignored now, PLUS `forcePaths`.
 * So a .gitignore change can never make a file drop out of the snapshots.
 *
 * How: a private index (GIT_INDEX_FILE) that scratch-that keeps across runs in
 * .git/scratch-that/, so the user's index, HEAD and branches are never touched,
 * stat data from earlier runs keeps this fast, and the user's
 * assume-unchanged / skip-worktree flags don't hide files. File bytes are
 * stored raw (see RAW_CONFIG).
 */
export function snapshot(repo, { forcePaths = [] } = {}) {
  sweepTemp(repo);
  const tmp = tmpIndexPath(repo);
  const env = { GIT_INDEX_FILE: tmp, ...rawEnv(repo) };
  const run = (args, opts = {}) => gitRaw([...RAW_CONFIG, ...args], { cwd: repo.top, env, ...opts });
  const skipped = [];
  try {
    const seed = (fromPrivate) => {
      cleanupIndex(tmp);
      if (!fromPrivate) return;
      try {
        const st = fs.statSync(repo.privateIndex);
        fs.copyFileSync(repo.privateIndex, tmp);
        // Keep the original mtime. Git's "racy clean" check compares each
        // entry's mtime with the index file's own mtime; a fresh mtime on the
        // copy would make git trust stale stat data and miss same-size edits
        // made within the same second.
        fs.utimesSync(tmp, st.atime, st.mtime);
      } catch {
        /* first run: start empty */
      }
    };

    // git add with retries that exclude paths git can't add.
    const addWithSkips = (baseArgs, input) => {
      for (let i = 0; i < 100; i++) {
        const excludes = skipped.map((p) => `:(exclude,literal)${p}`);
        const args = input === undefined ? [...baseArgs, '--', '.', ...excludes] : baseArgs;
        const r = run(args, input === undefined ? {} : { input });
        if (r.status === 0) return r;
        const found = SKIP_PATTERNS.map((re) => r.stderr.match(re)).find(Boolean);
        const bad = found && found[1].replace(/\/$/, '');
        if (!bad || skipped.includes(bad)) return r;
        skipped.push(bad);
        if (input !== undefined) {
          input = input
            .split('\0')
            .filter((p) => p && p !== bad && !p.startsWith(`${bad}/`))
            .join('\0');
          if (!input) return { status: 0, stdout: '', stderr: '' };
          input += '\0';
        }
      }
      return { status: 1, stderr: 'too many unreadable paths' };
    };

    // On a case-insensitive disk, git keeps the name it first saw for a file
    // (with core.ignorecase) or sees both names (without it). Either way a
    // rename by case only (Readme.md -> README.md, Docs/ -> docs/) would not
    // be recorded, so undo could not put the old name back. Drop those
    // entries first: `git add --all` then adds them under their name now.
    const ci = caseInsensitive(repo.top);
    const dropRenamedByCase = () => {
      const ls = run(['ls-files', '-z']);
      if (ls.status !== 0) return; // a damaged index: the add below fails and starts again from empty
      const stale = renamedByCase(repo.top, ls.stdout.split('\0').filter(Boolean));
      if (stale.length) run(['update-index', '-z', '--force-remove', '--stdin'], { input: `${stale.join('\0')}\0` });
    };

    let ok = false;
    let lastErr = '';
    for (const fromPrivate of [true, false]) {
      seed(fromPrivate);
      if (ci && fromPrivate) dropRenamedByCase();
      const r = addWithSkips(['add', '--all']);
      if (r.status === 0) {
        ok = true;
        break;
      }
      lastErr = r.stderr; // a damaged private index: retry from empty
    }
    if (!ok) throw new Error(`could not snapshot the working tree: ${lastErr.trim()}`);

    // Paths the user tracks (even if they match .gitignore) and forced paths.
    const have = new Set(lsFiles(repo.top, env));
    const userTracked = lsFiles(repo.top, {}); // the user's real index, read only
    const extra = [...new Set([...userTracked, ...forcePaths])].filter(
      (p) =>
        !have.has(p) &&
        !skipped.some((s) => p === s || p.startsWith(`${s}/`)) &&
        isFileOrLink(path.join(repo.top, p)),
    );
    if (extra.length) {
      const r = addWithSkips(['add', '--force', '--pathspec-from-file=-', '--pathspec-file-nul'], `${extra.join('\0')}\0`);
      if (r.status !== 0) throw new Error(`could not snapshot ignored paths: ${r.stderr.trim()}`);
    }

    storeRawWhereAttributesApply(repo, run);

    const w = run(['write-tree']);
    if (w.status !== 0) throw new Error(`git write-tree failed: ${w.stderr.trim()}`);

    // Empty directories git can't store, so undo knows not to remove them.
    const o = run(['ls-files', '--others', '--directory', '--exclude-standard', '-z']);
    const emptyDirs = o.status === 0
      ? o.stdout.split('\0').filter((p) => p.endsWith('/')).map((p) => p.slice(0, -1)).slice(0, 2000)
      : [];

    // Keep the updated index (and its stat cache) for next time.
    try {
      fs.renameSync(tmp, repo.privateIndex);
    } catch {
      /* another run won the race; fine */
    }
    return { tree: w.stdout.trim(), emptyDirs, skipped };
  } finally {
    cleanupIndex(tmp);
  }
}

/** Tree id of the current working tree (see snapshot). */
export function snapshotTree(repo, opts) {
  return snapshot(repo, opts).tree;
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
 * Record a checkpoint. `snap` (a snapshot() result, or a bare tree id) may be
 * passed in when it was already computed.
 * meta: { kind, agent, session, turn, prompt, ... }
 */
export function createCheckpoint(repo, meta, snap = snapshot(repo)) {
  const tree = typeof snap === 'string' ? snap : snap.tree;
  const record = {
    v: 1,
    time: new Date().toISOString(),
    top: repo.top,
    ...meta,
  };
  if (typeof snap === 'object' && snap.emptyDirs && snap.emptyDirs.length) record.emptyDirs = snap.emptyDirs;
  if (typeof snap === 'object' && snap.skipped && snap.skipped.length) record.skipped = snap.skipped;
  if (typeof record.prompt === 'string' && record.prompt.length > MAX_PROMPT) {
    record.prompt = `${record.prompt.slice(0, MAX_PROMPT)}…`;
  }
  const subject = `scratch-that ${record.kind}${record.agent ? ` (${record.agent})` : ''}`;
  const message = `${subject}\n\n${JSON.stringify(record)}\n`;
  // No parent: each checkpoint stands alone, so pruning a ref really frees it.
  const commit = git(['commit-tree', '--no-gpg-sign', tree], {
    cwd: repo.top,
    input: message,
    shielded: true,
  }).trim();

  // Allocate the next sequence number. update-ref with an empty old value
  // refuses to overwrite, so two hooks racing cannot clobber each other.
  let seq = nextSeq(repo);
  let last = '';
  for (let i = 0; i < 50; i++, seq++) {
    const ref = `${repo.refPrefix}${String(seq).padStart(8, '0')}`;
    const r = gitRaw(['update-ref', ref, commit, ''], { cwd: repo.top, shielded: true });
    if (r.status === 0) return { seq, ref, commit, tree, ...record };
    last = r.stderr.trim();
    // Taken by another process: try the next number. Anything else (a full
    // disk, permissions) is reported as it is.
    if (gitRaw(['rev-parse', '-q', '--verify', ref], { cwd: repo.top }).status !== 0) {
      throw new Error(`could not save a checkpoint: ${last || 'git update-ref failed'}${diskFullHint(repo)}`);
    }
  }
  throw new Error(`could not allocate a checkpoint ref${last ? ` (${last})` : ''}`);
}

/** ' (no space left ...)' when the disk holding .git is (nearly) out of space or inodes, else ''. */
function diskFullHint(repo) {
  try {
    const st = fs.statfsSync(repo.gitDir);
    if (st.bavail * st.bsize < 1024 * 1024 || (st.files > 0 && st.ffree < 100)) {
      return ' (no space left: the disk that holds .git is full or out of inodes)';
    }
  } catch {
    /* unknown */
  }
  return '';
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
