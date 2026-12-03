import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { git, gitRaw, gitAtLeast, RAW_CONFIG } from './git.js';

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
  migrateLegacy(top, gitDir, stateDir);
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

function migrateLegacy(top, gitDir, stateDir) {
  const old = path.join(gitDir, LEGACY);
  if (!fs.existsSync(old)) return;
  // Checkpoint refs: refs/agent-ctrlz/* -> refs/scratch-that/*, in one
  // transaction (update-ref --stdin applies all or nothing).
  const r = gitRaw(['for-each-ref', '--format=%(objectname) %(refname)', `refs/${LEGACY}/`], { cwd: top });
  let input = '';
  for (const line of (r.status === 0 ? r.stdout : '').split('\n')) {
    const sp = line.indexOf(' ');
    if (sp < 0) continue;
    const [sha, ref] = [line.slice(0, sp), line.slice(sp + 1)];
    input += `create ${REF_ROOT}/${ref.slice(`refs/${LEGACY}/`.length)} ${sha}\ndelete ${ref} ${sha}\n`;
  }
  if (input) gitRaw(['update-ref', '--stdin'], { cwd: top, input });
  // State (redo stack, private index, worktree id, backups).
  try {
    if (!fs.existsSync(stateDir)) fs.renameSync(old, stateDir);
    else fs.renameSync(old, path.join(stateDir, `legacy-${LEGACY}`));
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

    let ok = false;
    let lastErr = '';
    for (const fromPrivate of [true, false]) {
      seed(fromPrivate);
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
  for (let i = 0; i < 50; i++, seq++) {
    const ref = `${repo.refPrefix}${String(seq).padStart(8, '0')}`;
    const ok = git(['update-ref', ref, commit, ''], { cwd: repo.top, allowFail: true, shielded: true });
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
