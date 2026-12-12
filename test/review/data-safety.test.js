// Independent review: adversarial data-safety tests.
// Rule under test: undo (and the redo that follows it) must never lose work.
// Any content that existed in the working tree just before an undo must still
// be recoverable afterwards (in the tree, or via redo / restore).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeRepo, write, read, exists, g, tree, userGitState } from '../helpers.js';
import { openRepo, listCheckpoints, snapshotTree } from '../../src/repo.js';
import { cmdUndo } from '../../src/commands.js';
import { turn, undo, redo, restore, readMaybe, quiet } from './_util.js';

test('review: user edits made AFTER the agent turn are reverted by undo but come back with redo', async () => {
  const dir = makeRepo();
  turn(dir, 'agent edit', () => write(dir, 'src/app.js', 'console.log("agent");\n'));
  // The user keeps working after the turn ended.
  write(dir, 'mine.txt', 'hand-written notes\n');
  write(dir, 'README.md', '# demo\nuser line\n');
  const r = await undo(dir);
  assert.equal(r.code, 0);
  // Undo rewinds the whole tree, including the user's own later edits...
  assert.equal(exists(dir, 'mine.txt'), false);
  // ...and the plan must at least have listed them.
  assert.match(r.output, /delete\s+mine\.txt/);
  assert.match(r.output, /restore\s+README\.md/);
  // ...but they are recoverable.
  await redo(dir);
  assert.equal(read(dir, 'mine.txt'), 'hand-written notes\n');
  assert.equal(read(dir, 'README.md'), '# demo\nuser line\n');
});

test('review: undo after the agent adds a path to .gitignore must not destroy the newer content of that file', async () => {
  const dir = makeRepo();
  write(dir, 'notes.txt', 'v1\n'); // untracked, not ignored: in the turn-start snapshot
  turn(dir, 'ignore txt files', () => {
    write(dir, '.gitignore', 'node_modules/\n*.log\n*.txt\n');
  });
  // After the turn, notes.txt is now ignored. The user keeps editing it.
  write(dir, 'notes.txt', 'v2 - important work\n');
  await undo(dir);
  await redo(dir);
  // After undo + redo the user's v2 must still exist somewhere.
  const now = readMaybe(dir, 'notes.txt');
  const repo = openRepo(dir);
  const inAnyCheckpoint = listCheckpoints(repo).some((cp) => {
    const r = g(dir, 'ls-tree', cp.tree, 'notes.txt').trim();
    if (!r) return false;
    return g(dir, 'cat-file', '-p', `${cp.tree}:notes.txt`) === 'v2 - important work\n';
  });
  assert.ok(now === 'v2 - important work\n' || inAnyCheckpoint, `user content lost; notes.txt is now ${JSON.stringify(now)}`);
});

test('review: undo after the agent un-ignores a file must not delete that (previously ignored) file', async () => {
  const dir = makeRepo();
  write(dir, 'secrets.log', 'API_KEY=abc\n'); // ignored by *.log
  turn(dir, 'stop ignoring logs', () => {
    write(dir, '.gitignore', 'node_modules/\n');
  });
  const r = await undo(dir);
  assert.equal(r.code, 0);
  // README: "Files ignored by .gitignore are not touched."
  assert.equal(readMaybe(dir, 'secrets.log'), 'API_KEY=abc\n', 'ignored file was deleted by undo');
});

test('review: replacing a directory with a file must not wipe ignored files inside that directory', async () => {
  const dir = makeRepo();
  write(dir, 'data', 'plain file\n');
  turn(dir, 'make data a folder', () => {
    fs.rmSync(path.join(dir, 'data'));
    write(dir, 'data/rows.csv', 'a,b\n');
  });
  // User (or a build) drops an ignored file in the new folder.
  write(dir, 'data/run.log', 'precious ignored log\n');
  const r = await undo(dir);
  // Builder change: refusing (exit 1, pointing at --force) is the agreed fix.
  assert.ok(r.code === 0 || /--force/.test(r.output), r.output);
  // README: "Files ignored by .gitignore are not touched." The undo should
  // refuse or skip, not silently delete data/run.log.
  const survived = readMaybe(dir, 'data/run.log');
  assert.equal(survived, 'precious ignored log\n', 'ignored file inside the directory was deleted');
});

test('review: a nested git repo must never be wiped when a file replaces its parent directory', async () => {
  const dir = makeRepo();
  write(dir, 'vendor', 'placeholder\n');
  turn(dir, 'vendor a lib', () => {
    fs.rmSync(path.join(dir, 'vendor'));
    fs.mkdirSync(path.join(dir, 'vendor/lib'), { recursive: true });
    g(path.join(dir, 'vendor/lib'), 'init', '-q');
    write(dir, 'vendor/lib/code.js', 'nested work\n');
    g(path.join(dir, 'vendor/lib'), 'add', '-A');
    g(path.join(dir, 'vendor/lib'), 'commit', '-q', '-m', 'nested');
  });
  write(dir, 'vendor/lib/uncommitted.js', 'not committed in nested repo\n');
  await undo(dir);
  // README: "Nested git repos and submodules are skipped."
  assert.equal(readMaybe(dir, 'vendor/lib/uncommitted.js'), 'not committed in nested repo\n', 'nested repo was wiped');
});

test('review: a nested git repo with no commits must not break checkpoints for the whole repo', () => {
  const dir = makeRepo();
  fs.mkdirSync(path.join(dir, 'scratch'));
  g(path.join(dir, 'scratch'), 'init', '-q'); // e.g. the agent ran `git init` in a subfolder
  write(dir, 'scratch/file.txt', 'x\n');
  const repo = openRepo(dir);
  assert.doesNotThrow(() => snapshotTree(repo));
});

test('review: an unreadable file must not break checkpoints for the whole repo', { skip: process.getuid?.() === 0 }, () => {
  const dir = makeRepo();
  write(dir, 'locked.txt', 'nope\n');
  fs.chmodSync(path.join(dir, 'locked.txt'), 0o000);
  try {
    assert.doesNotThrow(() => snapshotTree(openRepo(dir)));
  } finally {
    fs.chmodSync(path.join(dir, 'locked.txt'), 0o644);
  }
});

test('review: edits made while the undo confirmation is pending are not lost', async () => {
  // applyPlan snapshots the tree in load(), then waits for the y/N prompt, then
  // applies. Anything written during the wait is neither in the safety
  // checkpoint nor kept. Simulated by editing between load and apply: we call
  // cmdUndo with yes:true but monkeypatch confirm timing by editing inside a
  // stdout write hook (the plan is printed between load() and applyTree()).
  const dir = makeRepo();
  turn(dir, 'agent edit', () => write(dir, 'src/app.js', 'console.log("agent");\n'));
  const o = process.stdout.write;
  const e = process.stderr.write;
  let edited = false;
  process.stdout.write = (s) => {
    if (!edited && /will change/.test(String(s))) {
      edited = true;
      write(dir, 'src/app.js', 'console.log("typed while prompt was open");\n');
    }
    return true;
  };
  process.stderr.write = () => true;
  try {
    await cmdUndo({ cwd: dir, n: 1, yes: true });
  } finally {
    process.stdout.write = o;
    process.stderr.write = e;
  }
  assert.ok(edited);
  const repo = openRepo(dir);
  const saved = listCheckpoints(repo).some((cp) => {
    try {
      return /typed while prompt was open/.test(g(dir, 'cat-file', '-p', `${cp.tree}:src/app.js`));
    } catch {
      return false;
    }
  });
  assert.ok(saved || /typed while/.test(read(dir, 'src/app.js')), 'edit made during the confirmation window was lost');
});

test('review: interrupted undo (killed after deletions, before writes) can be recovered with redo', { skip: process.platform === 'win32' }, async () => {
  const dir = makeRepo();
  write(dir, 'keep.txt', 'v1\n');
  turn(dir, 'two changes', () => {
    write(dir, 'added.txt', 'agent file\n');
    write(dir, 'keep.txt', 'v2\n');
  });
  const before = tree(dir);
  // Simulate a failure in the write step: every hard link into the work tree
  // fails with an I/O error. (Updated by the builder in round 4: undo no
  // longer runs git checkout-index, it links staged files into place. Since
  // R4-L1 it links by a name relative to the folder it is in, hence resolve.)
  const realLink = fs.linkSync;
  fs.linkSync = function (src, dest) {
    const d = path.resolve(String(dest));
    if (d.startsWith(dir) && !d.includes(`${path.sep}.git${path.sep}`)) {
      throw Object.assign(new Error('EIO: simulated crash'), { code: 'EIO' });
    }
    return realLink.call(this, src, dest);
  };
  let threw = false;
  try {
    await quiet(() => cmdUndo({ cwd: dir, n: 1, yes: true }));
  } catch {
    threw = true;
  } finally {
    fs.linkSync = realLink;
  }
  assert.ok(threw, 'expected the undo to fail half way');
  assert.equal(exists(dir, 'added.txt'), false, 'deletions ran before the failing write');
  assert.equal(read(dir, 'keep.txt'), 'v2\n');
  const r = await redo(dir);
  assert.equal(r.code, 0);
  assert.deepEqual(tree(dir), before);
});

test('review: undo during a merge conflict leaves the conflicted index and MERGE_HEAD alone', async () => {
  const dir = makeRepo();
  g(dir, 'checkout', '-q', '-b', 'other');
  write(dir, 'src/app.js', 'console.log("other");\n');
  g(dir, 'commit', '-qam', 'other');
  g(dir, 'checkout', '-q', 'main');
  write(dir, 'src/app.js', 'console.log("main");\n');
  g(dir, 'commit', '-qam', 'main');
  try {
    g(dir, 'merge', 'other');
  } catch {
    /* conflict expected */
  }
  assert.ok(exists(dir, '.git/MERGE_HEAD'));
  const gitBefore = userGitState(dir);
  const unmergedBefore = g(dir, 'ls-files', '-u');
  assert.ok(unmergedBefore.trim());
  const conflicted = read(dir, 'src/app.js');
  turn(dir, 'resolve it', () => write(dir, 'src/app.js', 'console.log("resolved");\n'));
  const r = await undo(dir);
  assert.equal(r.code, 0);
  assert.equal(read(dir, 'src/app.js'), conflicted);
  assert.ok(exists(dir, '.git/MERGE_HEAD'));
  assert.equal(g(dir, 'ls-files', '-u'), unmergedBefore);
  assert.deepEqual(userGitState(dir), gitBefore);
});

test('review: undo mid-rebase and on a detached HEAD leaves HEAD and rebase state alone', async () => {
  const dir = makeRepo();
  write(dir, 'b.txt', '1\n');
  g(dir, 'add', '-A');
  g(dir, 'commit', '-qm', 'two');
  g(dir, 'checkout', '-q', '--detach', 'HEAD~1');
  const head = g(dir, 'rev-parse', 'HEAD');
  turn(dir, 'detached edit', () => write(dir, 'README.md', '# changed on detached head\n'));
  assert.equal((await undo(dir)).code, 0);
  assert.equal(read(dir, 'README.md'), '# demo\n');
  assert.equal(g(dir, 'rev-parse', 'HEAD'), head);
  // Interactive-style rebase stopped for edit.
  g(dir, 'checkout', '-q', 'main');
  // `sed -i.bak` (suffix attached) works with both GNU and BSD (macOS) sed.
  g(dir, '-c', 'sequence.editor=sed -i.bak s/^pick/edit/', 'rebase', '-q', '-i', 'HEAD~1');
  const gitDir = g(dir, 'rev-parse', '--absolute-git-dir').trim();
  assert.ok(fs.existsSync(path.join(gitDir, 'rebase-merge')));
  turn(dir, 'rebase edit', () => write(dir, 'b.txt', '2\n'));
  assert.equal((await undo(dir)).code, 0);
  assert.equal(read(dir, 'b.txt'), '1\n');
  assert.ok(fs.existsSync(path.join(gitDir, 'rebase-merge')), 'rebase state was lost');
});
