// R4-L2: moving data from the old name (agent-ctrlz) must never orphan a
// checkpoint: every ref update is checked, number clashes are renumbered,
// and the old folder is only moved once its refs are.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { makeRepo, write, read, g } from './helpers.js';
import { openRepo, listCheckpoints } from '../src/repo.js';
import { cmdUndo, cmdRedo } from '../src/commands.js';
import { turn, quiet } from './review/_util.js';

/** Move a repo's scratch-that refs (and, unless keepState, its folder) back to the old name. */
function toLegacy(dir, { keepState = false } = {}) {
  const repo = openRepo(dir);
  if (!keepState) fs.renameSync(repo.stateDir, path.join(repo.gitDir, 'agent-ctrlz'));
  let input = '';
  for (const line of g(dir, 'for-each-ref', '--format=%(objectname) %(refname)', 'refs/scratch-that/').trim().split('\n')) {
    if (!line) continue;
    const [sha, ref] = line.split(' ');
    input += `create ${ref.replace('refs/scratch-that/', 'refs/agent-ctrlz/')} ${sha}\ndelete ${ref} ${sha}\n`;
  }
  execFileSync('git', ['update-ref', '--stdin'], { cwd: dir, input });
}

const ids = (dir) => listCheckpoints(openRepo(dir)).map((cp) => cp.commit).sort();

test('migration: number clash with no new state folder renumbers the old checkpoints and their redo stack', async () => {
  const dir = makeRepo();
  write(dir, 'f.txt', 'v1\n');
  turn(dir, 't1', () => write(dir, 'f.txt', 'v2\n'));
  turn(dir, 't2', () => write(dir, 'f.txt', 'v3\n'));
  assert.equal((await quiet(() => cmdUndo({ cwd: dir, yes: true }))).code, 0);
  assert.equal(read(dir, 'f.txt'), 'v2\n');
  const old = ids(dir);
  toLegacy(dir);
  // The new name already wrote checkpoints 1 and 2 (then lost its folder).
  const tree = g(dir, 'write-tree').trim();
  const made = [];
  for (const n of [1, 2]) {
    const c = execFileSync('git', ['-c', 'user.name=a', '-c', 'user.email=a@b', 'commit-tree', tree], {
      cwd: dir,
      input: `scratch-that turn-start\n\n{"v":1,"kind":"turn-start","agent":"claude","prompt":"NEW ${n}"}\n`,
      encoding: 'utf8',
    }).trim();
    g(dir, 'update-ref', `refs/scratch-that/main/0000000${n}`, c);
    made.push(c);
  }
  const all = made.concat(old).sort();
  assert.deepEqual(ids(dir), all, 'a checkpoint was orphaned');
  assert.equal(g(dir, 'for-each-ref', 'refs/agent-ctrlz/'), '');
  assert.equal(fs.existsSync(path.join(dir, '.git', 'agent-ctrlz')), false);
  // The pending redo still points at the right checkpoint.
  const r = await quiet(() => cmdRedo({ cwd: dir, yes: true }));
  assert.equal(r.code, 0, r.output);
  assert.equal(read(dir, 'f.txt'), 'v3\n');
});

test('migration: if moving the refs fails, the old folder stays and the move is tried again next time', () => {
  const dir = makeRepo();
  turn(dir, 't1', () => write(dir, 'a.txt', 'a\n'));
  const old = ids(dir);
  toLegacy(dir);
  // A stale lock on one target ref makes the transaction fail.
  const lock = path.join(dir, '.git', 'refs', 'scratch-that', 'main', '00000001.lock');
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  fs.writeFileSync(lock, '');
  openRepo(dir);
  assert.ok(fs.existsSync(path.join(dir, '.git', 'agent-ctrlz')), 'old folder moved although its refs were not');
  assert.notEqual(g(dir, 'for-each-ref', 'refs/agent-ctrlz/'), '');
  fs.rmSync(lock);
  assert.deepEqual(ids(dir), old);
  assert.equal(g(dir, 'for-each-ref', 'refs/agent-ctrlz/'), '');
  assert.equal(fs.existsSync(path.join(dir, '.git', 'agent-ctrlz')), false);
});

test('migration: an old copy still writing after the move is migrated again, without losing anything', () => {
  const dir = makeRepo();
  turn(dir, 't1', () => write(dir, 'a.txt', 'a\n'));
  for (let round = 0; round < 3; round++) {
    // The old tool makes its folder and a checkpoint numbered 1 again.
    fs.mkdirSync(path.join(dir, '.git', 'agent-ctrlz'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.git', 'agent-ctrlz', 'state.json'), '{"stack":[]}\n');
    const tree = g(dir, 'write-tree').trim();
    const c = execFileSync('git', ['-c', 'user.name=a', '-c', 'user.email=a@b', 'commit-tree', tree], {
      cwd: dir,
      input: `agent-ctrlz turn-start\n\n{"v":1,"kind":"turn-start","agent":"claude","prompt":"OLD ${round}"}\n`,
      encoding: 'utf8',
    }).trim();
    g(dir, 'update-ref', 'refs/agent-ctrlz/main/00000001', c);
    const want = g(dir, 'for-each-ref', 'refs/scratch-that/').trim().split('\n').length + 1;
    const now = listCheckpoints(openRepo(dir));
    assert.equal(now.length, want);
    assert.ok(now.some((cp) => cp.prompt === `OLD ${round}`));
    assert.equal(g(dir, 'for-each-ref', 'refs/agent-ctrlz/'), '');
    assert.equal(fs.existsSync(path.join(dir, '.git', 'agent-ctrlz')), false);
  }
});
