// Round-5 independent review tests (scratch-that, commit c2c41b6).
// Focus: the new "pin the folder, act by relative name" apply step (R4-L1),
// the stopped-run record (R4-L3), and the migration renumbering (R4-L2).
// Oracles: nothing outside the work tree changes (files, folders, empty
// folders, modes), and every version of every file stays on disk or in a
// checkpoint.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { makeRepo, write, g, tmpDir, ROOT } from '../helpers.js';
import { cmdUndo, cmdRedo, cmdList, cmdRestore } from '../../src/commands.js';
import { openRepo, listCheckpoints } from '../../src/repo.js';
import { turn, quiet } from './_util.js';
import { disk, sameMap, copyRepo, MUTATORS, killScript, runKill, assertNothingLost } from './round4-harness.js';

const T = { timeout: 1800000, skip: process.platform === 'win32' };

/** Everything under `dir`, folders (also empty ones) included, with modes. */
function fullTree(dir) {
  const m = new Map();
  const walk = (rel) => {
    for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      const abs = path.join(dir, r);
      const st = fs.lstatSync(abs);
      if (st.isDirectory()) {
        m.set(`${r}/`, `d${st.mode & 0o7777}:${st.ino}`);
        walk(r);
      } else if (st.isSymbolicLink()) m.set(r, `l${fs.readlinkSync(abs)}`);
      else m.set(r, `f${st.mode & 0o7777}:${st.ino}:${fs.readFileSync(abs, 'hex')}`);
    }
  };
  walk('');
  return m;
}

function stepper(n, onStep) {
  const orig = {};
  const st = { count: 0, hit: false, started: false };
  for (const name of MUTATORS) {
    orig[name] = fs[name];
    fs[name] = function (...args) {
      if (name === 'openSync' && !/[wa+]/.test(String(args[1] ?? 'r'))) return orig[name].apply(this, args);
      if (!st.started && name === 'mkdirSync' && String(args[0]).includes(`${path.sep}trash${path.sep}`)) st.started = true;
      if (st.started && !st.hit && ++st.count === n) {
        st.hit = true;
        onStep(orig);
      }
      return orig[name].apply(this, args);
    };
  }
  st.restore = () => Object.assign(fs, orig);
  return st;
}

// An outside folder shaped like what undo/redo will touch: same file names,
// and EMPTY folders with the names undo would rmdir (removeEmptyParents /
// removeEmptyTree), so an rmdir through a symlink would show.
function outsideFolder() {
  const o = tmpDir('outside5-');
  for (const rel of ['a.txt', 'b.txt', 'made.txt', 'thing', 'inner/x.txt']) write(o, rel, `OUTSIDE ${rel}\n`);
  for (const d of ['agentdir', 'agentdir/deeper', 'emptyme']) fs.mkdirSync(path.join(o, d), { recursive: true });
  return o;
}

// The same names, but every one an empty folder tree: catches an rmdir (of
// the folder-to-file step or the empty-parent clean-up) done through a link.
function outsideDirs() {
  const o = tmpDir('outside5d-');
  for (const d of ['thing', 'inner', 'agentdir/deeper', 'made.txt', 'emptyme']) fs.mkdirSync(path.join(o, d), { recursive: true });
  return o;
}

function fixture() {
  const dir = makeRepo();
  write(dir, 'w/a.txt', 'a1\n');
  write(dir, 'w/b.txt', 'b1\n');
  write(dir, 'w/thing', 'thing is a file\n');
  write(dir, 'keep/k.txt', 'k\n');
  // keep/ (never changed by the agent) is shaped like the outside folder, so
  // an action through a relative link w -> keep would show there.
  for (const rel of ['a.txt', 'b.txt', 'made.txt', 'thing', 'inner/x.txt']) write(dir, `keep/${rel}`, `KEEP ${rel}\n`);
  g(dir, 'add', '-A');
  for (const d of ['agentdir', 'agentdir/deeper', 'emptyme']) fs.mkdirSync(path.join(dir, 'keep', d), { recursive: true });
  g(dir, 'commit', '-qm', 'base');
  turn(dir, 'agent', () => {
    write(dir, 'w/a.txt', 'agent a\n');
    fs.rmSync(path.join(dir, 'w/b.txt'));
    write(dir, 'w/made.txt', 'agent made\n');
    write(dir, 'w/agentdir/deeper/z.txt', 'agent nested\n');
    fs.rmSync(path.join(dir, 'w/thing'));
    write(dir, 'w/thing/inner/x.txt', 'thing became a folder\n');
    // An empty folder (in no checkpoint) left inside: undo's folder-to-file
    // step has to remove it (removeEmptyTree).
    fs.mkdirSync(path.join(dir, 'w/thing/emptysub'));
  });
  return dir;
}

// ---------------------------------------------------------------- R4-L1 sweeps

for (const op of ['undo', 'redo']) {
  for (const how of ['outside', 'outside-dirs', 'relative-inside']) {
    test(`R5: w/ swapped for a symlink (${how}) at every step of ${op}: nothing outside w/ changes (files, empty folders, modes), nothing lost`, T, async () => {
      const template = fixture();
      const before = disk(template);
      let undone = null;
      if (op === 'redo') {
        undone = copyRepo(template, tmpDir());
        assert.equal((await quiet(() => cmdUndo({ cwd: undone, yes: true }))).code, 0);
      }
      const start = op === 'redo' ? undone : template;
      const preOp = disk(start);
      let n = 1;
      for (; n < 600; n++) {
        const dir = copyRepo(start, tmpDir());
        const outside = how === 'outside' ? outsideFolder() : how === 'outside-dirs' ? outsideDirs() : null;
        const targetBefore = fullTree(outside || path.join(dir, 'keep'));
        const st = stepper(n, (orig) => {
          try {
            orig.renameSync(path.join(dir, 'w'), path.join(dir, 'w.moved'));
            orig.symlinkSync(outside || 'keep', path.join(dir, 'w'));
          } catch {
            /* w/ isn't there at this step */
          }
        });
        let r;
        try {
          r = await quiet(() => (op === 'undo' ? cmdUndo : cmdRedo)({ cwd: dir, yes: true }));
        } catch (e) {
          r = { code: 'threw', output: e.stack };
        } finally {
          st.restore();
        }
        const label = `${op}/${how}, step ${n}`;
        assert.ok(sameMap(fullTree(outside || path.join(dir, 'keep')), targetBefore), `${label}: changed something through the link\n${r.output}`);
        if (!st.hit) {
          assert.equal(r.code, 0, r.output);
          break;
        }
        assert.notEqual(r.code, 'threw', `${label}: threw\n${r.output}`);
        // Let the next command clean up, then check nothing is lost.
        await quiet(() => cmdList({ cwd: dir }));
        assertNothingLost(assert, dir, { 'pre-op': preOp, ...(op === 'undo' ? {} : { 'pre-undo': before }) }, label);
      }
      assert.ok(n > 15, `only ${n - 1} steps reached`);
    });
  }
}

// The window between chdir() and the checks: the folder is a symlink to an
// outside folder when the process changes into it, and swapped back to the
// real folder before the lstat walk. Only the device/inode comparison in
// pin() catches this.
test('R5: w/ is a symlink at the moment of chdir and a real folder again right after: nothing is done in the outside folder', T, async () => {
  const dir = fixture();
  const outside = outsideFolder();
  const outsideBefore = fullTree(outside);
  const realChdir = process.chdir;
  let fired = 0;
  process.chdir = function (d) {
    if (fired < 3 && String(d) === path.join(dir, 'w')) {
      fired++;
      fs.renameSync(path.join(dir, 'w'), path.join(dir, 'w.real'));
      fs.symlinkSync(outside, path.join(dir, 'w'));
      try {
        return realChdir.call(this, d);
      } finally {
        fs.unlinkSync(path.join(dir, 'w'));
        fs.renameSync(path.join(dir, 'w.real'), path.join(dir, 'w'));
      }
    }
    return realChdir.call(this, d);
  };
  let r;
  try {
    r = await quiet(() => cmdUndo({ cwd: dir, yes: true }));
  } finally {
    process.chdir = realChdir;
  }
  assert.ok(fired > 0, 'never changed into w/');
  assert.ok(sameMap(fullTree(outside), outsideBefore), `undo acted inside the outside folder\n${r.output}`);
  assert.match(r.output, /is no longer the folder it was/);
});

// ---------------------------------------------------------------- R4-L3: stopped runs

async function stoppedUndo() {
  const template = fixture();
  const before = disk(template);
  const probe = copyRepo(template, tmpDir());
  assert.equal((await quiet(() => cmdUndo({ cwd: probe, yes: true }))).code, 0);
  const target = disk(probe);
  const kill = path.join(tmpDir(), 'kill.mjs');
  fs.writeFileSync(kill, killScript(ROOT));
  for (let n = 1; n < 400; n++) {
    const d = copyRepo(template, tmpDir());
    assert.equal(runKill(kill, d, n, 'undo', `${path.sep}trash${path.sep}`), 'killed');
    if (!sameMap(disk(d), before) && !sameMap(disk(d), target)) return { dir: d, before, target, kill, template };
  }
  throw new Error('no half-applied kill point');
}

test('R5: a stopped undo, then `restore <id>` of another checkpoint, then redo: back to exactly the state before the stopped undo', T, async () => {
  const { dir, before } = await stoppedUndo();
  const cps = listCheckpoints(openRepo(dir));
  const first = cps[0]; // the oldest checkpoint (turn start)
  const r1 = await quiet(() => cmdRestore({ cwd: dir, id: first.seq, yes: true }));
  assert.equal(r1.code, 0, r1.output);
  const r2 = await quiet(() => cmdRedo({ cwd: dir, yes: true }));
  assert.equal(r2.code, 0, r2.output);
  assert.ok(sameMap(disk(dir), before), `redo did not return to the pre-undo state\n${r2.output}`);
  assert.doesNotMatch((await quiet(() => cmdList({ cwd: dir }))).output, /stopped part way/);
});

test('R5: undo killed, then redo killed part way, then redo: exactly the state before the undo; nothing lost', T, async () => {
  const { dir: d0, before, target, kill } = await stoppedUndo();
  let checked = 0;
  for (let m = 1; m < 400; m++) {
    const d = copyRepo(d0, tmpDir());
    // list first, so recovery of the first kill is done outside the counted steps
    await quiet(() => cmdList({ cwd: d }));
    const res = runKill(kill, d, m, 'redo', `${path.sep}trash${path.sep}`);
    if (res !== 'killed') break;
    const l = await quiet(() => cmdList({ cwd: d }));
    if (!/A redo was stopped part way/.test(l.output)) {
      // Killed after the redo was done and recorded (closing snapshot): must be exact already.
      assert.ok(sameMap(disk(d), before), `redo kill ${m}: no "stopped" message but the redo is not done\n${l.output}`);
      assertNothingLost(assert, d, { before, target }, `redo kill ${m}`);
      continue;
    }
    const r = await quiet(() => cmdRedo({ cwd: d, yes: true }));
    assert.equal(r.code, 0, `redo kill ${m}\n${l.output}\n${r.output}`);
    assert.ok(sameMap(disk(d), before), `redo kill ${m}: final redo is not the pre-undo state\n${l.output}\n${r.output}`);
    assertNothingLost(assert, d, { before, target }, `redo kill ${m}`);
    checked++;
  }
  assert.ok(checked >= 5, `only ${checked} redo kill points`); // the count depends on the machine (10 on GitHub runners, more locally); every point reached is checked above
});

test('R5: an apply that fails before changing anything leaves no "stopped part way" record', T, async () => {
  const dir = fixture();
  const before = disk(dir);
  // Fail while staging (writeFileSync into the stage folder).
  const orig = fs.writeFileSync;
  fs.writeFileSync = function (p, ...rest) {
    if (String(p).includes(`${path.sep}stage${path.sep}`)) throw Object.assign(new Error('ENOSPC: simulated'), { code: 'ENOSPC' });
    return orig.call(this, p, ...rest);
  };
  let r;
  try {
    r = await quiet(() => cmdUndo({ cwd: dir, yes: true }));
  } finally {
    fs.writeFileSync = orig;
  }
  assert.equal(r.code, 1, r.output);
  assert.match(r.output, /Nothing changed/);
  assert.ok(sameMap(disk(dir), before));
  const l = await quiet(() => cmdList({ cwd: dir }));
  assert.doesNotMatch(l.output, /stopped part way/, l.output);
  const state = JSON.parse(fs.readFileSync(path.join(openRepo(dir).stateDir, 'state.json'), 'utf8'));
  assert.equal(state.applying, undefined);
});

/** Is process `pid` stopped (state T)? /proc on Linux, ps elsewhere (macOS). Throws if it is gone. */
function isStopped(pid) {
  if (fs.existsSync('/proc/self/stat')) {
    return /^\S+\s+\S+\s+T/.test(fs.readFileSync(`/proc/${pid}/stat`, 'utf8').replace(/\(.*\)/, 'x'));
  }
  const r = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' });
  if (r.status !== 0 || !r.stdout.trim()) throw new Error(`process ${pid} is gone`);
  return /^T/.test(r.stdout.trim());
}

test('R5: an undo that is paused (SIGSTOP), not dead, is not reported as stopped; once killed it is', T, async () => {
  const template = fixture();
  const dir = copyRepo(template, tmpDir());
  // Child that stops itself at apply step 6.
  const script = path.join(tmpDir(), 'pause.mjs');
  fs.writeFileSync(
    script,
    `import fs from 'node:fs';
import { cmdUndo } from ${JSON.stringify(new URL(`file://${path.join(ROOT, 'src', 'commands.js')}`).href)};
const MUT = ${JSON.stringify(MUTATORS)};
let started = false, count = 0;
for (const name of MUT) { const o = fs[name]; fs[name] = function (...a) {
  if (name === 'openSync' && !/[wa+]/.test(String(a[1] ?? 'r'))) return o.apply(this, a);
  if (!started && name === 'mkdirSync' && String(a[0]).includes('/trash/')) started = true;
  if (started && ++count === 6) process.kill(process.pid, 'SIGSTOP');
  return o.apply(this, a); }; }
process.stdout.write = () => true; process.stderr.write = () => true;
process.exitCode = await cmdUndo({ cwd: process.argv[2], yes: true });
`,
  );
  const child = spawn(process.execPath, [script, dir], { stdio: 'ignore' });
  const dead = new Promise((r) => child.on('exit', r));
  try {
    // Wait until it is stopped.
    let stopped = false;
    for (let i = 0; i < 600 && !stopped; i++) {
      await new Promise((r) => setTimeout(r, 100));
      try {
        stopped = isStopped(child.pid);
      } catch {
        break;
      }
    }
    assert.ok(stopped, 'child never stopped');
    const l1 = spawnSync(process.execPath, [path.join(ROOT, 'bin', 'scratch-that.js'), 'list'], { cwd: dir, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });
    assert.doesNotMatch(l1.stdout + l1.stderr, /stopped part way/, 'a running (paused) undo was reported as stopped');
  } finally {
    try {
      process.kill(child.pid, 'SIGKILL');
    } catch {
      /* gone */
    }
    await dead;
  }
  const l2 = spawnSync(process.execPath, [path.join(ROOT, 'bin', 'scratch-that.js'), 'list'], { cwd: dir, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });
  assert.match(l2.stdout + l2.stderr, /An undo was stopped part way/);
});

// ---------------------------------------------------------------- R4-L2: migration renumbering

test('R5: migration with a clash keeps every old checkpoint visible, none overwritten, and `restore` of a renumbered one is exact', T, async () => {
  const dir = makeRepo();
  turn(dir, 'new 1', () => write(dir, 'n1.txt', 'n1\n'));
  turn(dir, 'new 2', () => write(dir, 'n2.txt', 'n2\n'));
  const newCps = listCheckpoints(openRepo(dir)).map((c) => c.commit);
  // Three old-name checkpoints numbered 1..3 (clash with 1..N), each a distinct tree.
  const olds = [];
  for (let i = 1; i <= 3; i++) {
    write(dir, `old${i}.txt`, `old ${i}\n`);
    g(dir, 'add', `old${i}.txt`);
    const tree = g(dir, 'write-tree').trim();
    const msg = `agent-ctrlz turn-start\n\n{"v":1,"kind":"turn-start","agent":"claude","prompt":"OLD ${i}","session":"o","turn":"o${i}"}\n`;
    const c = spawnSync('git', ['-c', 'user.name=a', '-c', 'user.email=a@b', 'commit-tree', tree], { cwd: dir, input: msg, encoding: 'utf8' }).stdout.trim();
    g(dir, 'update-ref', `refs/agent-ctrlz/main/0000000${i}`, c);
    olds.push({ c, tree });
  }
  g(dir, 'reset', '-q', '--hard');
  for (let i = 1; i <= 3; i++) fs.rmSync(path.join(dir, `old${i}.txt`), { force: true });
  fs.mkdirSync(path.join(dir, '.git', 'agent-ctrlz'));
  fs.writeFileSync(path.join(dir, '.git', 'agent-ctrlz', 'state.json'), '{"stack":[]}\n');
  const cps = listCheckpoints(openRepo(dir));
  const commits = cps.map((c) => c.commit);
  for (const c of newCps) assert.ok(commits.includes(c), 'a new-name checkpoint was lost');
  for (const o of olds) assert.ok(commits.includes(o.c), 'an old-name checkpoint was lost');
  assert.equal(new Set(cps.map((c) => c.seq)).size, cps.length, 'duplicate numbers');
  assert.equal(g(dir, 'for-each-ref', 'refs/agent-ctrlz/'), '');
  // Old ones keep their order.
  const seqOf = (c) => cps.find((x) => x.commit === c).seq;
  assert.ok(seqOf(olds[0].c) < seqOf(olds[1].c) && seqOf(olds[1].c) < seqOf(olds[2].c));
  const r = await quiet(() => cmdRestore({ cwd: dir, id: seqOf(olds[1].c), yes: true }));
  assert.equal(r.code, 0, r.output);
  assert.equal(fs.readFileSync(path.join(dir, 'old2.txt'), 'utf8'), 'old 2\n');
});

// .git on another file system (EXDEV: the file is parked beside the original
// as .<name>.scratch-that-…), a save lands just before it is moved, and the
// folder is swapped for a symlink right after: is the parked file saved?
test('R5-L1: EXDEV park + an editor save + folder swapped for a symlink: the saved bytes end up in a checkpoint or are reported', T, async () => {
  const dir = fixture();
  const outside = outsideFolder();
  const outsideBefore = fullTree(outside);
  const realRename = fs.renameSync;
  let phase = 0;
  fs.renameSync = function (from, to) {
    const f = String(from);
    const t = String(to);
    if (path.isAbsolute(t) && t.includes(`${path.sep}trash${path.sep}`) && !path.isAbsolute(f)) {
      if (f === 'a.txt' && phase === 0) {
        phase = 1;
        fs.writeFileSync('a.txt.tmp', 'USER SAVE JUST BEFORE THE MOVE\n');
        realRename.call(this, 'a.txt.tmp', 'a.txt');
      }
      throw Object.assign(new Error('EXDEV: simulated'), { code: 'EXDEV' });
    }
    const r = realRename.call(this, from, to);
    if (phase === 1 && f === 'a.txt' && t.startsWith('.a.txt.scratch-that-')) {
      phase = 2;
      realRename.call(this, path.join(dir, 'w'), path.join(dir, 'w.moved'));
      fs.symlinkSync(outside, path.join(dir, 'w'));
    }
    return r;
  };
  let r;
  try {
    r = await quiet(() => cmdUndo({ cwd: dir, yes: true }));
  } finally {
    fs.renameSync = realRename;
  }
  assert.equal(phase, 2, 'the scenario did not happen');
  assert.ok(sameMap(fullTree(outside), outsideBefore), `changed the outside folder\n${r.output}`);
  await quiet(() => cmdList({ cwd: dir }));
  const v = new Map();
  for (const cp of listCheckpoints(openRepo(dir))) {
    const blob = spawnSync('git', ['show', `${cp.tree}:w/a.txt`], { cwd: dir, encoding: 'utf8' }).stdout;
    v.set(cp.seq, blob);
  }
  const inCheckpoint = [...v.values()].includes('USER SAVE JUST BEFORE THE MOVE\n');
  const parked = fs.readdirSync(path.join(dir, 'w.moved')).filter((n) => n.includes('scratch-that'));
  assert.ok(inCheckpoint, `the user's save is in no checkpoint (left on disk as w.moved/${parked.join(', ')}, output:\n${r.output})`);
});

// The same EXDEV park + editor save, with the folder left where it is: the
// save is in a rescued checkpoint, reported, and no parked file is left.
// Then the same again, with the parked file written to after it was stored
// (a program still holding it open): those later bytes are saved too.
for (const late of [false, true]) {
  test(`R5-L1: EXDEV park + an editor save${late ? ' + a later write to the parked file' : ''}, folder not moved: saved, reported, nothing parked left`, T, async () => {
    const dir = fixture();
    const parkedDir = path.join(dir, 'w');
    const realRename = fs.renameSync;
    const realLink = fs.linkSync;
    let phase = 0;
    fs.renameSync = function (from, to) {
      const f = String(from);
      const t = String(to);
      if (path.isAbsolute(t) && t.includes(`${path.sep}trash${path.sep}`) && !path.isAbsolute(f)) {
        if (f === 'a.txt' && phase === 0) {
          phase = 1;
          fs.writeFileSync('a.txt.tmp', 'USER SAVE JUST BEFORE THE MOVE\n');
          realRename.call(this, 'a.txt.tmp', 'a.txt');
        }
        throw Object.assign(new Error('EXDEV: simulated'), { code: 'EXDEV' });
      }
      const r = realRename.call(this, from, to);
      if (phase === 1 && f === 'a.txt' && t.startsWith('.a.txt.scratch-that-')) phase = 2;
      return r;
    };
    // A later step of the same apply (b.txt is linked in after a.txt is done).
    fs.linkSync = function (from, to) {
      if (late && phase === 2 && String(to) === 'b.txt') {
        phase = 3;
        const parked = fs.readdirSync(parkedDir).filter((n) => n.startsWith('.a.txt.scratch-that-'));
        assert.equal(parked.length, 1);
        fs.writeFileSync(path.join(parkedDir, parked[0]), 'WRITTEN AFTER IT WAS PARKED\n');
      }
      return realLink.call(this, from, to);
    };
    let r;
    try {
      r = await quiet(() => cmdUndo({ cwd: dir, yes: true }));
    } finally {
      fs.renameSync = realRename;
      fs.linkSync = realLink;
    }
    assert.equal(phase, late ? 3 : 2, 'the scenario did not happen');
    assert.equal(r.code, 0, r.output);
    assert.match(r.output, /changed while this ran/);
    assert.equal(fs.readFileSync(path.join(dir, 'w/a.txt'), 'utf8'), 'a1\n');
    const versions = new Set();
    for (const cp of listCheckpoints(openRepo(dir))) {
      versions.add(spawnSync('git', ['show', `${cp.tree}:w/a.txt`], { cwd: dir, encoding: 'utf8' }).stdout);
    }
    const want = late ? 'WRITTEN AFTER IT WAS PARKED\n' : 'USER SAVE JUST BEFORE THE MOVE\n';
    assert.ok(versions.has(want), `${JSON.stringify(want)} is in no checkpoint\n${r.output}`);
    const left = fs.readdirSync(parkedDir).filter((n) => n.includes('scratch-that'));
    assert.deepEqual(left, [], 'a parked file was left behind');
  });
}

test('R5: after a successful undo, nothing is reported as stopped and a second undo steps one more turn back', T, async () => {
  const dir = makeRepo();
  turn(dir, 'first', () => write(dir, 'one.txt', '1\n'));
  turn(dir, 'second', () => write(dir, 'two.txt', '2\n'));
  const u1 = await quiet(() => cmdUndo({ cwd: dir, yes: true }));
  assert.equal(u1.code, 0, u1.output);
  assert.doesNotMatch((await quiet(() => cmdList({ cwd: dir }))).output, /stopped part way/);
  assert.ok(fs.existsSync(path.join(dir, 'one.txt')) && !fs.existsSync(path.join(dir, 'two.txt')));
  const u2 = await quiet(() => cmdUndo({ cwd: dir, yes: true }));
  assert.equal(u2.code, 0, u2.output);
  assert.ok(!fs.existsSync(path.join(dir, 'one.txt')), `second undo did not step back again\n${u2.output}`);
  const r = await quiet(() => cmdRedo({ cwd: dir, yes: true }));
  assert.equal(r.code, 0, r.output);
  assert.doesNotMatch((await quiet(() => cmdList({ cwd: dir }))).output, /stopped part way/);
  assert.ok(fs.existsSync(path.join(dir, 'one.txt')) && !fs.existsSync(path.join(dir, 'two.txt')));
});
