// Independent review, round 3: new variants of the round-2 fixes, the final
// byte check (verifyRecoverable), false refusals in normal use.
// Rule under test: undo / redo / restore must never permanently lose user work.
// Tests named "R3-..." that fail show open findings (see agent-ctrlz.review3.md).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { makeRepo, write, read, exists, g, tree, tmpDir, cli, ROOT } from '../helpers.js';
import { openRepo, listCheckpoints, snapshot } from '../../src/repo.js';
import { plan, verifyRecoverable } from '../../src/restore.js';
import { cmdUndo } from '../../src/commands.js';
import { turn, undo, redo, quiet, readMaybe } from './_util.js';

const T = { timeout: 180000 };
const posix = process.platform !== 'win32';
const linux = process.platform === 'linux';
const nonRoot = posix && process.getuid?.() !== 0;

/** Is `content` at `rel` in the working tree or in any checkpoint? */
function recoverable(dir, rel, content) {
  if (readMaybe(dir, rel) === content) return true;
  return listCheckpoints(openRepo(dir)).some((cp) => {
    const r = spawnSync('git', ['cat-file', '-p', `${cp.tree}:${rel}`], { cwd: dir, encoding: 'utf8' });
    return r.status === 0 && r.stdout === content;
  });
}

/** Run cmdUndo, calling `during()` once, right after the plan is printed (the prompt window). */
async function undoWithEditDuringPrompt(dir, during, opts = {}) {
  let fired = false;
  return quiet(async () => {
    const w = process.stdout.write;
    process.stdout.write = (s) => {
      if (!fired && /will change/.test(String(s))) {
        fired = true;
        during();
      }
      return w(s);
    };
    try {
      return await cmdUndo({ cwd: dir, yes: true, ...opts });
    } finally {
      process.stdout.write = w;
    }
  });
}

/**
 * Run cmdUndo and call `during()` once, when undo deletes its first file under
 * `marker` (so: after the final byte check, while the apply is running).
 * undo's deletes go through fs.rmSync on the shared node:fs module object.
 */
async function undoWithWriteDuringApply(dir, marker, during) {
  const orig = fs.rmSync;
  let fired = false;
  fs.rmSync = function (p, o) {
    if (!fired && String(p).includes(marker)) {
      fired = true;
      during();
    }
    return orig.call(this, p, o);
  };
  try {
    return await quiet(() => cmdUndo({ cwd: dir, yes: true }));
  } catch (e) {
    return { code: 'threw', output: e.message };
  } finally {
    fs.rmSync = orig;
    assert.ok(fired, 'the apply never deleted a file under the marker');
  }
}

const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

/** sha256 + mode (or symlink target) of every file, .git excluded. */
function fingerprint(dir) {
  const m = {};
  const walk = (rel) => {
    for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
      if (e.name === '.git') continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      const abs = path.join(dir, r);
      const st = fs.lstatSync(abs);
      if (st.isDirectory()) walk(r);
      else if (st.isSymbolicLink()) m[r] = `link ${fs.readlinkSync(abs)}`;
      else m[r] = `${(st.mode & 0o111) ? 'x' : '-'} ${sha(fs.readFileSync(abs))}`;
    }
  };
  walk('');
  return m;
}

// ================================================================ the final check vs. the apply

test('R3-H1: a save landing after the final byte check, while undo is still deleting, is not lost', T, async () => {
  const dir = makeRepo();
  write(dir, 'notes.txt', 'v1\n');
  g(dir, 'add', '-A');
  g(dir, 'commit', '-qm', 'notes');
  turn(dir, 'generate files and edit notes', () => {
    for (let i = 0; i < 200; i++) write(dir, `gen/f${String(i).padStart(4, '0')}.txt`, `c${i}\n`);
    write(dir, 'notes.txt', 'agent\n');
  });
  // The editor saves notes.txt while undo is busy deleting gen/ (measured
  // window: ~20 ms for a 1-file undo, ~1.2 s with 20,000 deletes).
  const r = await undoWithWriteDuringApply(dir, `${path.sep}gen${path.sep}`, () =>
    write(dir, 'notes.txt', 'USER SAVED DURING UNDO\n'),
  );
  assert.ok(
    recoverable(dir, 'notes.txt', 'USER SAVED DURING UNDO\n'),
    `notes.txt was overwritten by undo and the saved text is in no checkpoint (exit ${r.code})`,
  );
});

test('R3-H1b: a file undo deletes, edited after the final byte check, is not lost', T, async () => {
  const dir = makeRepo();
  turn(dir, 'generate files', () => {
    for (let i = 0; i < 200; i++) write(dir, `gen/f${String(i).padStart(4, '0')}.txt`, `c${i}\n`);
  });
  const r = await undoWithWriteDuringApply(dir, `${path.sep}gen${path.sep}`, () =>
    write(dir, 'gen/f0199.txt', 'USER EDIT TO A FILE UNDO WILL DELETE\n'),
  );
  assert.ok(
    recoverable(dir, 'gen/f0199.txt', 'USER EDIT TO A FILE UNDO WILL DELETE\n'),
    `gen/f0199.txt was deleted by undo and the edit is in no checkpoint (exit ${r.code})`,
  );
});

test('R3: a folder of user files created after the final check where undo writes a file is not wiped', T, async () => {
  const dir = makeRepo();
  write(dir, 'report', 'r1\n');
  g(dir, 'add', '-A');
  g(dir, 'commit', '-qm', 'r');
  turn(dir, 'generate files, delete report', () => {
    for (let i = 0; i < 50; i++) write(dir, `gen/f${i}.txt`, `c${i}\n`);
    fs.rmSync(path.join(dir, 'report'));
  });
  await undoWithWriteDuringApply(dir, `${path.sep}gen${path.sep}`, () => write(dir, 'report/user.txt', 'USER DIR WORK\n'));
  assert.equal(readMaybe(dir, 'report/user.txt'), 'USER DIR WORK\n');
  // The stop is reported and redo puts the tree back.
  const r = await redo(dir);
  assert.equal(r.code, 0, r.output);
});

// ================================================================ R2-H1 variants (re-plan after the prompt)

test('R3 / R2-H1 variant: an ignored FILE created during the prompt at a parent path of a planned write', T, async () => {
  const dir = makeRepo();
  write(dir, 'out/result.txt', 'result v1\n');
  g(dir, 'add', '-A');
  g(dir, 'commit', '-qm', 'out');
  turn(dir, 'ignore out and delete it', () => {
    write(dir, '.gitignore', 'node_modules/\n*.log\nout\n');
    fs.rmSync(path.join(dir, 'out'), { recursive: true });
  });
  g(dir, 'rm', '-rq', '--cached', 'out'); // the user stops tracking it too
  // Undo plans "create out/result.txt". During the prompt a tool writes a
  // FILE called out (ignored), right where undo needs a folder.
  const r = await undoWithEditDuringPrompt(dir, () => write(dir, 'out', 'USER FILE NAMED out\n'));
  assert.ok(recoverable(dir, 'out', 'USER FILE NAMED out\n'), `the file "out" was lost (exit ${r.code})`);
});

test('R3 / R2-H1 variant: an ignored file created during the prompt inside a folder undo turns into a file', T, async () => {
  const dir = makeRepo();
  write(dir, 'thing', 'thing as a file\n');
  g(dir, 'add', '-A');
  g(dir, 'commit', '-qm', 'thing');
  turn(dir, 'thing becomes a folder; ignore *.tmp', () => {
    fs.rmSync(path.join(dir, 'thing'));
    write(dir, 'thing/a.txt', 'agent\n');
    write(dir, '.gitignore', 'node_modules/\n*.log\n*.tmp\n');
  });
  const r = await undoWithEditDuringPrompt(dir, () => write(dir, 'thing/user.tmp', 'USER TMP\n'));
  assert.equal(r.code, 1, r.output);
  assert.equal(readMaybe(dir, 'thing/user.tmp'), 'USER TMP\n');
  assert.equal(readMaybe(dir, 'thing/a.txt'), 'agent\n');
});

// ================================================================ R2-H2 variants (nested repos, unreadable paths)

test('R3 / R2-H2 variant: a nested repo that gets its first commit during the prompt keeps its files', T, async () => {
  const dir = makeRepo();
  turn(dir, 'agent makes a scratch repo', () => {
    write(dir, 'scratch/notes.txt', 'agent\n');
    g(path.join(dir, 'scratch'), 'init', '-q');
    write(dir, 'top.txt', 'top\n');
  });
  write(dir, 'scratch/notes.txt', 'USER NOTES\n');
  const r = await undoWithEditDuringPrompt(dir, () => {
    g(path.join(dir, 'scratch'), 'add', '-A');
    g(path.join(dir, 'scratch'), 'commit', '-qm', 'first');
  });
  assert.equal(read(dir, 'scratch/notes.txt'), 'USER NOTES\n', r.output);
  assert.equal(r.code, 1, 'the plan changed while it was on screen, so nothing should be applied');
});

test('R3 / R2-H2 variant: git init during the prompt in a folder undo writes into leaves the files alone', T, async () => {
  const dir = makeRepo();
  write(dir, 'lib/a.js', 'v1\n');
  turn(dir, 'edit lib', () => write(dir, 'lib/a.js', 'agent\n'));
  write(dir, 'lib/a.js', 'USER\n');
  const r = await undoWithEditDuringPrompt(dir, () => g(path.join(dir, 'lib'), 'init', '-q'));
  assert.equal(read(dir, 'lib/a.js'), 'USER\n', r.output);
});

test('R3 / R2-H2 variant: a folder with a .git FILE (gitdir pointer) counts as a nested repo', T, async () => {
  const dir = makeRepo();
  turn(dir, 'edit sub', () => {
    write(dir, 'sub/x.txt', 'agent\n');
    write(dir, 'top.txt', 't\n');
  });
  write(dir, 'sub/.git', 'gitdir: ../.git/modules/sub\n');
  const r = await undo(dir);
  assert.equal(r.code, 0, r.output);
  assert.equal(read(dir, 'sub/x.txt'), 'agent\n');
  assert.match(r.output, /sub\/x\.txt\s+\(inside the nested git repo sub\)/);
  assert.equal(exists(dir, 'top.txt'), false);
});

test('R3 / R2-H2 variant: files in a folder git cannot list (mode 0300) are never overwritten unsaved', { ...T, skip: !nonRoot }, async () => {
  const dir = makeRepo();
  write(dir, 'data/a.txt', 'v1\n');
  write(dir, 'data/c.txt', 'c1\n');
  turn(dir, 'edit a, delete c', () => {
    write(dir, 'data/a.txt', 'agent\n');
    fs.rmSync(path.join(dir, 'data/c.txt'));
  });
  write(dir, 'data/a.txt', 'USER-A\n');
  write(dir, 'data/c.txt', 'USER-C\n'); // new file, never in a snapshot
  fs.chmodSync(path.join(dir, 'data'), 0o300); // write + search, no listing
  let r;
  try {
    r = await undo(dir);
  } catch (e) {
    r = { code: 'threw', output: e.message };
  } finally {
    fs.chmodSync(path.join(dir, 'data'), 0o755);
  }
  assert.ok(recoverable(dir, 'data/a.txt', 'USER-A\n'), `USER-A lost (exit ${r.code})`);
  assert.ok(recoverable(dir, 'data/c.txt', 'USER-C\n'), `USER-C lost (exit ${r.code})`);
});

test('R3 / R2-H2 variant: a folder with no permissions at all (mode 000) loses nothing', { ...T, skip: !nonRoot }, async () => {
  const dir = makeRepo();
  write(dir, 'data/a.txt', 'v1\n');
  turn(dir, 'edit a', () => write(dir, 'data/a.txt', 'agent\n'));
  write(dir, 'data/a.txt', 'USER-A\n');
  fs.chmodSync(path.join(dir, 'data'), 0o000);
  try {
    await undo(dir);
  } catch {
    /* refusing or stopping is fine */
  } finally {
    fs.chmodSync(path.join(dir, 'data'), 0o755);
  }
  assert.ok(recoverable(dir, 'data/a.txt', 'USER-A\n'));
});

// ================================================================ R2-M1 variants (locks, signals)

test('R3 / R2-M1 variant: SIGKILL in the middle of the deletes, then redo right away restores every byte', { ...T, skip: !posix }, async () => {
  const dir = makeRepo();
  const before = fingerprint(dir);
  turn(dir, 'generate', () => {
    for (let i = 0; i < 6000; i++) write(dir, `gen/f${String(i).padStart(5, '0')}.txt`, `c${i}\n`);
    write(dir, 'src/app.js', 'agent\n');
  });
  const after = fingerprint(dir);
  const p = spawn(process.execPath, [path.join(ROOT, 'bin', 'agent-ctrlz.js'), 'undo', '--yes'], {
    cwd: dir,
    stdio: 'ignore',
    detached: true,
  });
  let killedMidway = false;
  await new Promise((resolve) => {
    const iv = setInterval(() => {
      if (!fs.existsSync(path.join(dir, 'gen/f00000.txt'))) {
        clearInterval(iv);
        killedMidway = fs.existsSync(path.join(dir, 'gen/f05999.txt'));
        try {
          process.kill(-p.pid, 'SIGKILL');
        } catch {
          /* gone */
        }
      }
    }, 1);
    p.on('exit', () => {
      clearInterval(iv);
      resolve();
    });
  });
  assert.ok(killedMidway, 'the kill did not land in the middle of the deletes; rerun');
  assert.notDeepEqual(fingerprint(dir), before, 'the undo was not interrupted');
  const r = cli(['redo', '--yes'], { cwd: dir });
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(fingerprint(dir), after);
  const r2 = cli(['undo', '--yes'], { cwd: dir });
  assert.equal(r2.code, 0, r2.stderr);
  assert.deepEqual(fingerprint(dir), before);
});

function procStartOf(pid) {
  const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
  return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
}

test('R3 / R2-M1 variant: a lock whose PID now belongs to another live process does not block', { ...T, skip: !linux }, async () => {
  const dir = makeRepo();
  turn(dir, 'x', () => write(dir, 'x.txt', 'x\n'));
  const repo = openRepo(dir);
  const other = spawn('sleep', ['60'], { stdio: 'ignore' });
  try {
    fs.mkdirSync(repo.stateDir, { recursive: true });
    const real = procStartOf(other.pid);
    fs.writeFileSync(
      path.join(repo.stateDir, 'apply.lock'),
      JSON.stringify({ pid: other.pid, start: String(Number(real) - 1000), time: Date.now() }),
    );
    const r = await undo(dir);
    assert.equal(r.code, 0, r.output);
    assert.equal(exists(dir, 'x.txt'), false);
    assert.equal(fs.existsSync(path.join(repo.stateDir, 'apply.lock')), false);
  } finally {
    other.kill();
  }
});

test('R3 / R2-M1 variant: a lock held by a live process with the same start time still blocks', { ...T, skip: !linux }, async () => {
  const dir = makeRepo();
  turn(dir, 'x', () => write(dir, 'x.txt', 'x\n'));
  const repo = openRepo(dir);
  const other = spawn('sleep', ['60'], { stdio: 'ignore' });
  try {
    fs.mkdirSync(repo.stateDir, { recursive: true });
    fs.writeFileSync(
      path.join(repo.stateDir, 'apply.lock'),
      JSON.stringify({ pid: other.pid, start: procStartOf(other.pid), time: Date.now() }),
    );
    const r = cli(['undo', '--yes'], { cwd: dir });
    assert.equal(r.code, 1, r.stdout + r.stderr);
    assert.match(r.stderr, /another agent-ctrlz undo\/redo\/restore is running/);
    assert.match(r.stderr, /delete .*apply\.lock/);
    assert.equal(read(dir, 'x.txt'), 'x\n');
  } finally {
    other.kill();
  }
});

// ================================================================ R2-M2 variants (worktrees)

test('R3 / R2-M2 variant: worktree deleted with rm -rf then re-added (add -f, or prune + add) starts empty', T, async () => {
  const dir = makeRepo();
  const base = tmpDir();
  for (const how of ['add -f', 'prune']) {
    const wt = path.join(base, `feature-${how.replace(/\W/g, '')}`);
    g(dir, 'worktree', 'add', '-q', '-b', `a-${how.replace(/\W/g, '')}`, wt);
    turn(wt, 'old worktree turn', () => write(wt, 'old.txt', 'old\n'));
    const k1 = openRepo(wt).refPrefix;
    fs.rmSync(wt, { recursive: true, force: true });
    if (how === 'prune') {
      g(dir, 'worktree', 'prune');
      g(dir, 'worktree', 'add', '-q', '-b', `b-${how.replace(/\W/g, '')}`, wt);
    } else {
      g(dir, 'worktree', 'add', '-f', '-q', '-b', `b-${how.replace(/\W/g, '')}`, wt);
    }
    write(wt, 'mine.txt', 'mine\n');
    assert.notEqual(openRepo(wt).refPrefix, k1, how);
    const r = await undo(wt);
    assert.equal(r.code, 1, how);
    assert.match(r.output, /No checkpoints yet/, how);
    assert.equal(read(wt, 'mine.txt'), 'mine\n');
  }
});

// ================================================================ verifyRecoverable

/** A copy of `treeId` with `edits` applied: { path: blobSha | null (remove) }. */
function editTree(dir, treeId, edits) {
  const idx = path.join(tmpDir(), 'idx');
  const env = { ...process.env, GIT_INDEX_FILE: idx };
  const run = (args) => execFileSync('git', args, { cwd: dir, env, encoding: 'utf8' });
  run(['read-tree', treeId]);
  for (const [p, blob] of Object.entries(edits)) {
    if (blob === null) run(['update-index', '--force-remove', '--', p]);
    else run(['update-index', '--add', '--cacheinfo', `100644,${blob},${p}`]);
  }
  return run(['write-tree']).trim();
}

test('R3: verifyRecoverable reports every way the safety checkpoint can differ from disk', T, async () => {
  const dir = makeRepo();
  write(dir, 'a.txt', 'aaa\n');
  write(dir, 'dir/b.txt', 'bbb\n');
  if (posix) fs.symlinkSync('a.txt', path.join(dir, 'link'));
  turn(dir, 'edit everything', () => {
    write(dir, 'a.txt', 'agent a\n');
    write(dir, 'dir/b.txt', 'agent b\n');
    write(dir, 'new.txt', 'agent new\n');
    if (posix) {
      fs.rmSync(path.join(dir, 'link'));
      fs.symlinkSync('dir/b.txt', path.join(dir, 'link'));
    }
  });
  const repo = openRepo(dir);
  const target = listCheckpoints(repo).find((c) => c.kind === 'turn-start').tree;
  const snap = snapshot(repo);
  const p = plan(repo, snap.tree, target);
  assert.deepEqual(verifyRecoverable(repo, snap.tree, p), [], 'a good checkpoint must pass');

  const staleBlob = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: dir, input: 'stale\n', encoding: 'utf8' }).trim();
  // Wrong bytes for a file that will be overwritten.
  let bad = editTree(dir, snap.tree, { 'a.txt': staleBlob });
  assert.deepEqual(verifyRecoverable(repo, bad, p), ['a.txt (changed after it was saved)']);
  // A file that will be deleted is missing from the checkpoint.
  bad = editTree(dir, snap.tree, { 'new.txt': null });
  assert.deepEqual(verifyRecoverable(repo, bad, p), ['new.txt (not in the safety checkpoint)']);
  // A file in a sub folder, and a symlink whose target differs.
  if (posix) {
    bad = editTree(dir, snap.tree, { 'dir/b.txt': staleBlob, link: staleBlob });
    assert.deepEqual(verifyRecoverable(repo, bad, p).sort(), ['dir/b.txt (changed after it was saved)', 'link (changed after it was saved)']);
  }
  // An empty checkpoint: every existing file the plan touches is reported.
  const empty = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
  assert.equal(verifyRecoverable(repo, empty, p).length, p.changes.filter((c) => exists(dir, c.path)).length);
  // A folder now sits where the plan writes a file: everything inside is checked.
  fs.rmSync(path.join(dir, 'a.txt'));
  write(dir, 'a.txt/inner.txt', 'USER\n');
  assert.deepEqual(verifyRecoverable(repo, snap.tree, p), ['a.txt/inner.txt (not in the safety checkpoint)']);
});

test('R3: undo refuses when the safety checkpoint is corrupt (git shim swaps in stale bytes)', { ...T, skip: !posix }, async () => {
  const dir = makeRepo();
  write(dir, 'notes.txt', 'v1\n');
  turn(dir, 'edit notes', () => write(dir, 'notes.txt', 'agent\n'));
  write(dir, 'notes.txt', 'USER WORK\n');
  const staleBlob = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: dir, input: 'agent\n', encoding: 'utf8' }).trim();
  // Every snapshot write-tree records notes.txt as the stale blob.
  const shim = tmpDir();
  const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  fs.writeFileSync(
    path.join(shim, 'git'),
    `#!/bin/sh\ncase "$*" in *write-tree*) [ -n "$GIT_INDEX_FILE" ] && "${realGit}" update-index --cacheinfo 100644,${staleBlob},notes.txt;; esac\nexec "${realGit}" "$@"\n`,
  );
  fs.chmodSync(path.join(shim, 'git'), 0o755);
  const oldPath = process.env.PATH;
  process.env.PATH = `${shim}${path.delimiter}${oldPath}`;
  let r;
  try {
    r = await undo(dir);
  } finally {
    process.env.PATH = oldPath;
  }
  assert.equal(r.code, 1, r.output);
  assert.match(r.output, /notes\.txt \(changed after it was saved\)/);
  assert.equal(read(dir, 'notes.txt'), 'USER WORK\n');
});

test('R3: undo refuses when git trusted a stale stat cache (trustctime=false, checkStat=minimal)', { ...T, skip: !posix }, async () => {
  const dir = makeRepo();
  g(dir, 'config', 'core.trustctime', 'false');
  g(dir, 'config', 'core.checkStat', 'minimal');
  write(dir, 'notes.txt', 'orig\n');
  const past = new Date(Date.now() - 3600 * 1000);
  turn(dir, 'edit notes', () => {
    write(dir, 'notes.txt', 'AAAA\n');
    fs.utimesSync(path.join(dir, 'notes.txt'), past, past);
  });
  snapshot(openRepo(dir)); // refresh the private index after the mtime change
  // Same size, same mtime: git trusts its cache and snapshots the old bytes.
  const fd = fs.openSync(path.join(dir, 'notes.txt'), 'r+');
  fs.writeSync(fd, 'BBBB\n', 0);
  fs.closeSync(fd);
  fs.utimesSync(path.join(dir, 'notes.txt'), past, past);
  const r = await undo(dir);
  assert.ok(recoverable(dir, 'notes.txt', 'BBBB\n'), `BBBB was lost (exit ${r.code})\n${r.output}`);
});

// ================================================================ false refusals in normal use

test('R3: plain undo/redo over every kind of file never refuses and is byte-exact', T, async () => {
  const dir = makeRepo();
  const big = crypto.randomBytes(3 * 1024 * 1024 + 17);
  const states = [fingerprint(dir)];
  const turns = [
    () => {
      write(dir, 'crlf.txt', 'a\r\nb\r\n');
      fs.writeFileSync(path.join(dir, 'big.bin'), big);
      write(dir, 'empty.txt', '');
      write(dir, 'spaced name/ünïcödé file.md', 'hi\n');
    },
    () => {
      fs.chmodSync(path.join(dir, 'crlf.txt'), 0o755);
      if (posix) fs.symlinkSync('big.bin', path.join(dir, 'ln'));
      const b2 = Buffer.from(big);
      b2[1024 * 1024 + 3] ^= 0xff; // one byte past the first 1 MB read
      fs.writeFileSync(path.join(dir, 'big.bin'), b2);
      fs.rmSync(path.join(dir, 'empty.txt'));
    },
    () => {
      fs.rmSync(path.join(dir, 'spaced name'), { recursive: true });
      write(dir, 'spaced name', 'now a file\n');
      if (posix) {
        fs.rmSync(path.join(dir, 'ln'));
        write(dir, 'ln/inside.txt', 'link became a dir\n');
      }
      write(dir, 'src/app.js', 'x'.repeat(5000));
    },
  ];
  for (const [i, edit] of turns.entries()) {
    turn(dir, `turn ${i}`, edit);
    states.push(fingerprint(dir));
  }
  for (let k = 2; k >= 0; k--) {
    const r = await undo(dir, null);
    assert.equal(r.code, 0, r.output);
    assert.deepEqual(fingerprint(dir), states[k], `undo to state ${k}`);
  }
  for (let k = 1; k <= 3; k++) {
    const r = await redo(dir);
    assert.equal(r.code, 0, r.output);
    assert.deepEqual(fingerprint(dir), states[k], `redo to state ${k}`);
  }
});

test('R3-L1: a sha256 repository can be snapshotted, undone and redone', { ...T, todo: 'R3-L1: GIT_ATTR_SOURCE is the sha1 empty tree, which a sha256 repo rejects' }, async () => {
  const dir = tmpDir();
  const r0 = spawnSync('git', ['init', '-q', '--object-format=sha256', dir]);
  if (r0.status !== 0) return; // git too old for sha256
  write(dir, 'a.txt', 'v1\n');
  turn(dir, 'edit', () => {
    write(dir, 'a.txt', 'agent\n');
    write(dir, 'b.txt', 'new\n');
  });
  let r = await undo(dir);
  assert.equal(r.code, 0, r.output);
  assert.equal(read(dir, 'a.txt'), 'v1\n');
  assert.equal(exists(dir, 'b.txt'), false);
  r = await redo(dir);
  assert.equal(r.code, 0, r.output);
  assert.equal(read(dir, 'a.txt'), 'agent\n');
});

test('R3-M1: a global git attributes file (~/.config/git/attributes) does not make undo refuse forever', { ...T, skip: !posix }, async () => {
  const home = tmpDir();
  fs.mkdirSync(path.join(home, 'git'), { recursive: true });
  fs.writeFileSync(path.join(home, 'git', 'attributes'), '*.txt text\n');
  const old = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = home;
  try {
    const dir = makeRepo();
    write(dir, 'win.txt', 'line1\r\nline2\r\n');
    turn(dir, 'edit win', () => write(dir, 'win.txt', 'agent\r\nline2\r\n'));
    const r = await undo(dir);
    assert.equal(r.code, 0, `undo refused for a CRLF file (and will refuse every time):\n${r.output}`);
    assert.equal(read(dir, 'win.txt'), 'line1\r\nline2\r\n');
  } finally {
    if (old === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = old;
  }
});
