import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { makeRepo, write, read, exists, g, userGitState, tree, tmpDir } from './helpers.js';
import { openRepo, findRepo, snapshotTree, listCheckpoints, createCheckpoint, EMPTY_TREE } from '../src/repo.js';
import { handleHook } from '../src/hook.js';
import { cmdUndo, cmdRedo, cmdRestore, cmdPrune } from '../src/commands.js';
import { buildTurns } from '../src/turns.js';

// Silence command output during tests.
const quiet = async (fn) => {
  const o = process.stdout.write;
  const e = process.stderr.write;
  process.stdout.write = () => true;
  process.stderr.write = () => true;
  try {
    return await fn();
  } finally {
    process.stdout.write = o;
    process.stderr.write = e;
  }
};

let promptCounter = 0;
/** Simulate one agent turn: start hook, edits, stop hook. */
function turn(dir, prompt, edits, { agent = 'claude', session = 'sess-1' } = {}) {
  const id = `p-${++promptCounter}`;
  const base = { session_id: session, prompt_id: id, cwd: dir, transcript_path: '/tmp/t.jsonl', permission_mode: 'default' };
  handleHook(agent, { ...base, hook_event_name: 'UserPromptSubmit', prompt });
  edits();
  handleHook(agent, { ...base, hook_event_name: 'Stop', stop_hook_active: false });
}

// n omitted = step back one turn from where we are; n given = before turn #n.
const undo = (dir, n) => quiet(() => cmdUndo({ cwd: dir, n, yes: true }));
const redo = (dir) => quiet(() => cmdRedo({ cwd: dir, yes: true }));

test('snapshot includes untracked files, skips ignored ones, leaves index/HEAD alone', () => {
  const dir = makeRepo();
  write(dir, 'staged.txt', 'staged\n');
  g(dir, 'add', 'staged.txt');
  write(dir, 'untracked.txt', 'u\n');
  write(dir, 'node_modules/big.js', 'ignored\n');
  write(dir, 'debug.log', 'ignored\n');
  const before = userGitState(dir);
  const repo = openRepo(dir);
  const t = snapshotTree(repo);
  const files = g(dir, 'ls-tree', '-r', '--name-only', t).trim().split('\n').sort();
  assert.deepEqual(files, ['.gitignore', 'README.md', 'src/app.js', 'staged.txt', 'untracked.txt']);
  assert.deepEqual(userGitState(dir), before);
});

test('snapshot sees a same-size edit made in the same second (racy git)', () => {
  const dir = makeRepo();
  // Make the stat check deterministic: compare only mtime (seconds) and size.
  g(dir, 'config', 'core.checkStat', 'minimal');
  g(dir, 'config', 'core.trustctime', 'false');
  const T = new Date((Math.floor(Date.now() / 1000) - 100) * 1000);
  const file = path.join(dir, 'src/app.js');
  fs.utimesSync(file, T, T);
  const repo = openRepo(dir);
  const t1 = snapshotTree(repo); // private index now caches app.js at mtime T
  // The private index was written in the same second as the file: git must
  // treat the entry as "racily clean" and re-read the file, not trust stat.
  fs.utimesSync(repo.privateIndex, T, T);
  write(dir, 'src/app.js', 'console.log("v2");\n'); // same length as v1
  fs.utimesSync(file, T, T); // same second too
  const t2 = snapshotTree(repo);
  assert.notEqual(t1, t2, 'same-size, same-second edit was missed');
  assert.match(g(dir, 'cat-file', '-p', `${t2}:src/app.js`), /v2/);
});

test('works in a repo with no commits yet, and an empty one', () => {
  const dir = makeRepo({ commit: false });
  const repo = openRepo(dir);
  assert.notEqual(snapshotTree(repo), EMPTY_TREE);
  const empty = tmpDir();
  g(empty, 'init', '-q');
  assert.equal(snapshotTree(openRepo(empty)), EMPTY_TREE);
});

test('findRepo returns null outside git', () => {
  assert.equal(findRepo(tmpDir()), null);
});

test('checkpoints live under refs/scratch-that and keep metadata', () => {
  const dir = makeRepo();
  const repo = openRepo(dir);
  const cp = createCheckpoint(repo, { kind: 'turn-start', agent: 'claude', prompt: 'multi\nline "quoted" prompt' });
  assert.match(cp.ref, /^refs\/scratch-that\/main\/\d{8}$/);
  const [listed] = listCheckpoints(repo);
  assert.equal(listed.prompt, 'multi\nline "quoted" prompt');
  assert.equal(listed.kind, 'turn-start');
  assert.equal(listed.tree, cp.tree);
  // Not visible as a branch, not in HEAD's history.
  assert.equal(g(dir, 'branch', '--list').trim(), '* main');
  assert.doesNotMatch(g(dir, 'log', '--format=%s', 'HEAD'), /scratch-that/);
  // Snapshot commits have no parents, so pruning a ref frees its objects.
  assert.equal(g(dir, 'rev-list', '--parents', '-n', '1', cp.commit).trim(), cp.commit);
});

test('undo restores create / modify / delete exactly and leaves git state untouched', async () => {
  const dir = makeRepo();
  write(dir, 'staged.txt', 'staged\n');
  g(dir, 'add', 'staged.txt');
  write(dir, 'notes.txt', 'my untracked notes\n');
  const gitBefore = userGitState(dir);
  const filesBefore = tree(dir);

  turn(dir, 'refactor app', () => {
    write(dir, 'src/app.js', 'console.log("v2 - much longer now");\n'); // modify tracked
    fs.rmSync(path.join(dir, 'README.md')); // delete tracked
    fs.rmSync(path.join(dir, 'notes.txt')); // delete untracked
    write(dir, 'src/new/helper.js', 'export {}\n'); // create in new dir
    write(dir, 'node_modules/pkg/index.js', 'x'); // ignored: must survive undo
    write(dir, 'build.log', 'log'); // ignored
  });

  const code = await undo(dir);
  assert.equal(code, 0);
  const after = tree(dir);
  // Ignored files the agent created are left alone (we never saw them).
  assert.equal(after['node_modules/pkg/index.js'], 'x');
  assert.equal(after['build.log'], 'log');
  delete after['node_modules/pkg/index.js'];
  delete after['build.log'];
  assert.deepEqual(after, filesBefore);
  assert.equal(exists(dir, 'src/new'), false, 'empty directory left behind');
  assert.deepEqual(userGitState(dir), gitBefore);
});

test('undo n, repeated undo, redo, and new turns after an undo', async () => {
  const dir = makeRepo();
  const s0 = tree(dir);
  turn(dir, 'one', () => write(dir, 'a.txt', '1\n'));
  const s1 = tree(dir);
  turn(dir, 'two', () => write(dir, 'a.txt', '22\n'));
  const s2 = tree(dir);
  turn(dir, 'three', () => {
    write(dir, 'a.txt', '333\n');
    write(dir, 'b.txt', 'b\n');
  });
  const s3 = tree(dir);

  // undo 3 = before turn "one"
  await undo(dir, 3);
  assert.deepEqual(tree(dir), s0);
  await redo(dir);
  assert.deepEqual(tree(dir), s3);

  // Repeated undo walks back one turn at a time, redo walks forward.
  await undo(dir);
  assert.deepEqual(tree(dir), s2);
  await undo(dir);
  assert.deepEqual(tree(dir), s1);
  await redo(dir);
  assert.deepEqual(tree(dir), s2);
  await redo(dir);
  assert.deepEqual(tree(dir), s3);
  assert.equal(await redo(dir), 1, 'nothing left to redo');

  // After an undo, a new turn starts a fresh line; undo goes to before it.
  await undo(dir);
  assert.deepEqual(tree(dir), s2);
  turn(dir, 'four', () => write(dir, 'c.txt', 'c\n'));
  await undo(dir);
  assert.deepEqual(tree(dir), s2);
  // The undone turn "three" is still reachable: before-undo state was checkpointed.
  const repo = openRepo(dir);
  const saved = listCheckpoints(repo).filter((c) => c.kind === 'undo');
  assert.ok(saved.some((c) => c.tree === snapshotTreeOf(dir, s3)));
});

// Helper: tree id of a known file map, by writing it and snapshotting in a scratch repo.
function snapshotTreeOf(_dir, files) {
  const scratch = tmpDir();
  g(scratch, 'init', '-q');
  for (const [f, content] of Object.entries(files)) write(scratch, f, content);
  return snapshotTree(openRepo(scratch));
}

test('undo handles file <-> directory swaps, exec bit and symlinks', { skip: process.platform === 'win32' }, async () => {
  const dir = makeRepo();
  write(dir, 'thing', 'i am a file\n');
  write(dir, 'run.sh', '#!/bin/sh\necho hi\n');
  fs.chmodSync(path.join(dir, 'run.sh'), 0o755);
  fs.symlinkSync('README.md', path.join(dir, 'link'));
  const before = tree(dir);

  turn(dir, 'swap', () => {
    fs.rmSync(path.join(dir, 'thing'));
    write(dir, 'thing/inside.txt', 'now a dir\n');
    fs.chmodSync(path.join(dir, 'run.sh'), 0o644);
    fs.rmSync(path.join(dir, 'link'));
    write(dir, 'link', 'now a regular file\n');
  });
  await undo(dir);
  assert.deepEqual(tree(dir), before);
  assert.ok(fs.statSync(path.join(dir, 'run.sh')).mode & 0o100, 'exec bit restored');
  assert.ok(fs.lstatSync(path.join(dir, 'link')).isSymbolicLink());

  await redo(dir);
  assert.equal(read(dir, 'thing/inside.txt'), 'now a dir\n');
  assert.equal(read(dir, 'link'), 'now a regular file\n');
});

test('undo without --yes and without a terminal changes nothing', async () => {
  const dir = makeRepo();
  turn(dir, 'x', () => write(dir, 'x.txt', 'x\n'));
  const before = tree(dir);
  const code = await quiet(() => cmdUndo({ cwd: dir, n: 1, yes: false }));
  assert.equal(code, 1);
  assert.deepEqual(tree(dir), before);
  const dry = await quiet(() => cmdUndo({ cwd: dir, n: 1, yes: true, dryRun: true }));
  assert.equal(dry, 0);
  assert.deepEqual(tree(dir), before);
});

test('restore <id> goes to any checkpoint, and redo reverses it', async () => {
  const dir = makeRepo();
  turn(dir, 'one', () => write(dir, 'a.txt', '1\n'));
  const s1 = tree(dir);
  turn(dir, 'two', () => write(dir, 'a.txt', '2\n'));
  const s2 = tree(dir);
  const repo = openRepo(dir);
  const endOfOne = listCheckpoints(repo).find((c) => c.kind === 'turn-end');
  await quiet(() => cmdRestore({ cwd: dir, id: endOfOne.seq, yes: true }));
  assert.deepEqual(tree(dir), s1);
  await redo(dir);
  assert.deepEqual(tree(dir), s2);
});

test('turns pair start/end by turn id, even when two sessions interleave', () => {
  const cps = [
    { seq: 1, kind: 'turn-start', session: 'A', turn: 'a1', agent: 'claude', tree: 'T1' },
    { seq: 2, kind: 'turn-start', session: 'B', turn: 'b1', agent: 'codex', tree: 'T2' },
    { seq: 3, kind: 'turn-end', session: 'A', turn: 'a1', agent: 'claude', tree: 'T3' },
    { seq: 4, kind: 'turn-end', session: 'B', turn: 'b1', agent: 'codex', tree: 'T4' },
    { seq: 5, kind: 'turn-start', session: 'A', turn: 'a2', agent: 'claude', tree: 'T5' },
    // a2 interrupted (no Stop), then a3 starts
    { seq: 6, kind: 'turn-start', session: 'A', turn: 'a3', agent: 'claude', tree: 'T6' },
  ];
  const turns = buildTurns(cps, 'CUR');
  assert.deepEqual(
    turns.map((t) => [t.number, t.start.turn, t.afterTree]),
    [
      [1, 'a3', 'CUR'],
      [2, 'a2', 'T6'],
      [3, 'b1', 'T4'],
      [4, 'a1', 'T3'],
    ],
  );
});

test('prune keeps the newest N turns and anything redo still needs', async () => {
  const dir = makeRepo();
  for (let i = 1; i <= 6; i++) turn(dir, `t${i}`, () => write(dir, 'n.txt', `${i}\n`));
  const repo = openRepo(dir);
  assert.equal(listCheckpoints(repo).length, 12);
  // Not confirmed and no terminal: nothing deleted.
  assert.equal(await quiet(() => cmdPrune({ cwd: dir, keep: 2 })), 1);
  assert.equal(listCheckpoints(repo).length, 12);
  await quiet(() => cmdPrune({ cwd: dir, keep: 2, yes: true }));
  const left = listCheckpoints(repo);
  assert.equal(left.length, 4);
  assert.deepEqual(
    left.filter((c) => c.kind === 'turn-start').map((c) => c.prompt),
    ['t5', 't6'],
  );
  // Undo still works on what is left.
  await undo(dir);
  assert.equal(read(dir, 'n.txt'), '5\n');
});

test('hooks in a non-git folder do nothing and do not throw', () => {
  const dir = tmpDir();
  const r = handleHook('claude', { hook_event_name: 'UserPromptSubmit', cwd: dir, prompt: 'x' });
  assert.equal(r, null);
  assert.equal(exists(dir, '.git'), false);
});

test('linked worktrees get their own checkpoint namespace', () => {
  const dir = makeRepo();
  const wt = path.join(tmpDir(), 'wt');
  g(dir, 'worktree', 'add', '-q', wt, '-b', 'feature');
  const main = openRepo(dir);
  const linked = openRepo(wt);
  assert.equal(main.key, 'main');
  assert.notEqual(linked.key, 'main');
  createCheckpoint(linked, { kind: 'turn-start', prompt: 'in worktree' });
  assert.equal(listCheckpoints(main).length, 0);
  assert.equal(listCheckpoints(linked).length, 1);
});

test('data saved under the old name (.git/agent-ctrlz, refs/agent-ctrlz) is moved over and still works', async () => {
  const dir = makeRepo();
  turn(dir, 'edit app', () => write(dir, 'src/app.js', 'agent\n'));
  const repo = openRepo(dir);
  const before = listCheckpoints(repo).map((cp) => [cp.seq, cp.commit]);
  assert.ok(before.length >= 2);
  // Put everything back where agent-ctrlz kept it.
  fs.renameSync(repo.stateDir, path.join(repo.gitDir, 'agent-ctrlz'));
  let input = '';
  for (const line of g(dir, 'for-each-ref', '--format=%(objectname) %(refname)', 'refs/scratch-that/').trim().split('\n')) {
    const [sha, ref] = line.split(' ');
    input += `create ${ref.replace('refs/scratch-that/', 'refs/agent-ctrlz/')} ${sha}\ndelete ${ref} ${sha}\n`;
  }
  execFileSync('git', ['update-ref', '--stdin'], { cwd: dir, input });
  assert.equal(g(dir, 'for-each-ref', 'refs/scratch-that/'), '');

  const moved = openRepo(dir);
  assert.deepEqual(listCheckpoints(moved).map((cp) => [cp.seq, cp.commit]), before);
  assert.equal(g(dir, 'for-each-ref', 'refs/agent-ctrlz/'), '');
  assert.equal(fs.existsSync(path.join(repo.gitDir, 'agent-ctrlz')), false);
  assert.ok(fs.existsSync(path.join(moved.stateDir, 'private-index')));
  assert.equal(await quiet(() => cmdUndo({ cwd: dir, yes: true })), 0);
  assert.equal(read(dir, 'src/app.js'), 'console.log("v1");\n');
});
