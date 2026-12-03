// An undo that fails or is killed at ANY point while it is changing files
// must never lose a file: every version that existed (before the undo, the
// target state, and a save made by another program at the moment it broke)
// must still be on disk or in a checkpoint, the next command must clean up
// what the broken run left behind, and redo/undo must then be exact.
//
// How: every fs call that changes something is counted from the moment the
// apply step starts; run N fails (an I/O error) or is killed (SIGKILL) at
// call N, for every N until a run gets through.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { makeRepo, write, g, tmpDir, ROOT } from './helpers.js';
import { openRepo, listCheckpoints } from '../src/repo.js';
import { cmdUndo, cmdRedo, cmdList } from '../src/commands.js';
import { turn, quiet } from './review/_util.js';

const T = { timeout: 900000, skip: process.platform === 'win32' };
const USER_SAVE = 'USER SAVED THIS WHILE UNDO WAS RUNNING\n';

/** Git blob id of some bytes. */
const blobSha = (buf) =>
  crypto.createHash('sha1').update(`blob ${buf.length}\0`).update(buf).digest('hex');

/** rel -> blob id of every file and symlink on disk (.git excluded). */
function disk(dir) {
  const m = new Map();
  const walk = (rel) => {
    for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
      if (e.name === '.git') continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      const abs = path.join(dir, r);
      const st = fs.lstatSync(abs);
      if (st.isDirectory()) walk(r);
      else if (st.isSymbolicLink()) m.set(r, `l${blobSha(fs.readlinkSync(abs, { encoding: 'buffer' }))}`);
      else m.set(r, `${st.mode & 0o100 ? 'x' : 'f'}${blobSha(fs.readFileSync(abs))}`);
    }
  };
  walk('');
  return m;
}

/** rel -> Set of blob ids found on disk or in any checkpoint. */
function everyVersion(dir) {
  const all = new Map();
  const add = (rel, sha) => {
    if (!all.has(rel)) all.set(rel, new Set());
    all.get(rel).add(sha);
  };
  for (const [rel, v] of disk(dir)) add(rel, v.slice(1));
  for (const cp of listCheckpoints(openRepo(dir))) {
    const out = g(dir, 'ls-tree', '-r', '-z', cp.tree);
    for (const rec of out.split('\0')) {
      if (!rec) continue;
      const tab = rec.indexOf('\t');
      add(rec.slice(tab + 1), rec.slice(0, tab).split(' ')[2]);
    }
  }
  return all;
}

/** A repo with one agent turn that touches every kind of change, plus a user edit after it. */
function fixture() {
  const dir = makeRepo();
  write(dir, 'notes.txt', 'v1\n');
  write(dir, 'data/a.txt', 'a1\n');
  write(dir, 'data/b.txt', 'b1\n');
  write(dir, 'thing', 'thing is a file\n');
  write(dir, 'run.sh', '#!/bin/sh\necho 1\n');
  fs.chmodSync(path.join(dir, 'run.sh'), 0o755);
  fs.symlinkSync('notes.txt', path.join(dir, 'link'));
  write(dir, 'folder/inner.txt', 'folder becomes a file\n');
  g(dir, 'add', '-A');
  g(dir, 'commit', '-qm', 'base');
  turn(dir, 'change everything', () => {
    write(dir, 'notes.txt', 'agent notes\n');
    fs.rmSync(path.join(dir, 'data/b.txt'));
    write(dir, 'data/a.txt', 'agent a\n');
    for (let i = 0; i < 4; i++) write(dir, `gen/f${i}.txt`, `generated ${i}\n`);
    fs.rmSync(path.join(dir, 'thing'));
    write(dir, 'thing/inside.txt', 'thing is a folder now\n');
    write(dir, 'run.sh', '#!/bin/sh\necho 2\n');
    fs.chmodSync(path.join(dir, 'run.sh'), 0o644);
    fs.rmSync(path.join(dir, 'link'));
    fs.symlinkSync('data/a.txt', path.join(dir, 'link'));
    fs.rmSync(path.join(dir, 'folder'), { recursive: true });
    write(dir, 'folder', 'now a file\n');
  });
  write(dir, 'data/a.txt', 'USER EDIT AFTER THE TURN\n'); // only in the undo's safety checkpoint
  return dir;
}

const MUTATORS = [
  'renameSync', 'linkSync', 'symlinkSync', 'rmSync', 'rmdirSync', 'unlinkSync', 'mkdirSync',
  'writeFileSync', 'copyFileSync', 'appendFileSync', 'chmodSync', 'openSync',
];

/**
 * Wrap the fs calls that change things. Counting starts when the apply step
 * makes its trash folder; `onHit(orig)` runs instead of call number `n`.
 */
function inject(n, onHit) {
  const orig = {};
  const st = { count: 0, hit: false, started: false };
  for (const name of MUTATORS) {
    orig[name] = fs[name];
    fs[name] = function (...args) {
      if (name === 'openSync' && !/[wa+]/.test(String(args[1] ?? 'r'))) return orig[name].apply(this, args);
      if (!st.started && name === 'mkdirSync' && String(args[0]).includes(`${path.sep}trash${path.sep}`)) st.started = true;
      if (st.started && !st.hit && ++st.count === n) {
        st.hit = true;
        return onHit(orig, name, args);
      }
      return orig[name].apply(this, args);
    };
  }
  st.restore = () => Object.assign(fs, orig);
  return st;
}

/** After a broken run: clean up, check nothing is lost, then check redo and undo are exact. */
async function checkAfterBreak(dir, { before, target, label }) {
  // The next command (any of them) saves what the broken run left in its trash.
  const l = await quiet(() => cmdList({ cwd: dir }));
  assert.equal(l.code, 0, `${label}: list\n${l.output}`);
  const repo = openRepo(dir);
  assert.equal(fs.existsSync(path.join(repo.stateDir, 'trash')), false, `${label}: trash left behind`);

  const versions = everyVersion(dir);
  const has = (rel, v) => versions.get(rel)?.has(v.slice(1));
  for (const [rel, v] of before) assert.ok(has(rel, v), `${label}: the pre-undo version of ${rel} is lost`);
  for (const [rel, v] of target) assert.ok(has(rel, v), `${label}: the target version of ${rel} is lost`);
  assert.ok(has('notes.txt', `f${blobSha(Buffer.from(USER_SAVE))}`), `${label}: the save made while undo ran is lost`);

  // Back to the state from before the undo, then undo again: both exact,
  // apart from notes.txt, which another program saved meanwhile.
  const strip = (m) => new Map([...m].filter(([rel]) => rel !== 'notes.txt'));
  if (JSON.stringify([...strip(disk(dir))]) !== JSON.stringify([...strip(before)])) {
    const r = await quiet(() => cmdRedo({ cwd: dir, yes: true }));
    assert.equal(r.code, 0, `${label}: redo\n${r.output}`);
  }
  assert.deepEqual(strip(disk(dir)), strip(before), `${label}: not back to the state before the undo`);
  const u = await quiet(() => cmdUndo({ cwd: dir, yes: true }));
  assert.equal(u.code, 0, `${label}: undo again\n${u.output}`);
  assert.deepEqual(disk(dir), target, `${label}: the second undo is not exact`);
}

function setup() {
  const template = fixture();
  const before = disk(template);
  // The target state: undo once in a copy.
  const probe = tmpDir();
  fs.cpSync(template, probe, { recursive: true, verbatimSymlinks: true });
  return { template, before, probe };
}

test('an undo that fails at any step of the apply loses nothing, and redo/undo stay exact', T, async () => {
  const { template, before, probe } = setup();
  const r0 = await quiet(() => cmdUndo({ cwd: probe, yes: true }));
  assert.equal(r0.code, 0, r0.output);
  const target = disk(probe);

  let n = 1;
  for (; n < 500; n++) {
    const dir = tmpDir();
    fs.cpSync(template, dir, { recursive: true, verbatimSymlinks: true });
    const st = inject(n, (orig) => {
      // Another program saves a file at the worst moment, then the call fails.
      orig.writeFileSync(path.join(dir, 'notes.txt'), USER_SAVE);
      throw Object.assign(new Error(`EIO: simulated failure at step ${n}`), { code: 'EIO' });
    });
    let r;
    try {
      r = await quiet(() => cmdUndo({ cwd: dir, yes: true }));
    } catch (e) {
      r = { code: 'threw', output: e.message };
    } finally {
      st.restore();
    }
    if (!st.hit) {
      assert.equal(r.code, 0, r.output);
      break;
    }
    await checkAfterBreak(dir, { before, target, label: `failure at step ${n}` });
  }
  assert.ok(n > 20, `only ${n - 1} steps were tested; the injection is not reaching the apply`);
});

test('an undo killed (SIGKILL) at any step of the apply loses nothing, and redo/undo stay exact', T, async () => {
  const { template, before, probe } = setup();
  const r0 = await quiet(() => cmdUndo({ cwd: probe, yes: true }));
  assert.equal(r0.code, 0, r0.output);
  const target = disk(probe);

  // The child runs the real undo with the same counter, and at step N saves
  // notes.txt (like an editor) and then kills itself.
  const script = path.join(tmpDir(), 'kill-at.mjs');
  fs.writeFileSync(
    script,
    `import fs from 'node:fs';
import path from 'node:path';
import { cmdUndo } from ${JSON.stringify(pathToFileURL(path.join(ROOT, 'src', 'commands.js')).href)};
const [dir, n] = [process.argv[2], Number(process.argv[3])];
const MUTATORS = ${JSON.stringify(MUTATORS)};
const orig = {};
let count = 0, started = false;
for (const name of MUTATORS) {
  orig[name] = fs[name];
  fs[name] = function (...args) {
    if (name === 'openSync' && !/[wa+]/.test(String(args[1] ?? 'r'))) return orig[name].apply(this, args);
    if (!started && name === 'mkdirSync' && String(args[0]).includes(path.sep + 'trash' + path.sep)) started = true;
    if (started && ++count === n) {
      orig.writeFileSync(path.join(dir, 'notes.txt'), ${JSON.stringify(USER_SAVE)});
      process.kill(process.pid, 'SIGKILL');
    }
    return orig[name].apply(this, args);
  };
}
process.exitCode = await cmdUndo({ cwd: dir, yes: true });
`,
  );
  let n = 1;
  for (; n < 500; n++) {
    const dir = tmpDir();
    fs.cpSync(template, dir, { recursive: true, verbatimSymlinks: true });
    const r = spawnSync(process.execPath, [script, dir, String(n)], { encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });
    if (r.signal !== 'SIGKILL') {
      assert.equal(r.status, 0, r.stdout + r.stderr);
      break;
    }
    await checkAfterBreak(dir, { before, target, label: `kill at step ${n}` });
  }
  assert.ok(n > 20, `only ${n - 1} steps were tested; the kill is not reaching the apply`);
});

test('a save that lands between moving a file aside and linking its old content in is kept, not replaced', T, async () => {
  const dir = makeRepo();
  write(dir, 'notes.txt', 'v1\n');
  turn(dir, 'edit notes', () => write(dir, 'notes.txt', 'agent\n'));
  // The editor saves just before undo links (or copies) the old content in.
  const real = { linkSync: fs.linkSync, copyFileSync: fs.copyFileSync };
  let fired = false;
  for (const name of Object.keys(real)) {
    fs[name] = function (src, dest, ...rest) {
      // dest is relative to the folder the apply has pinned (see Apply.pin).
      if (!fired && path.resolve(String(dest)) === path.join(dir, 'notes.txt')) {
        fired = true;
        fs.writeFileSync(dest, USER_SAVE);
      }
      return real[name].call(this, src, dest, ...rest);
    };
  }
  let r;
  try {
    r = await quiet(() => cmdUndo({ cwd: dir, yes: true }));
  } finally {
    Object.assign(fs, real);
  }
  assert.ok(fired);
  assert.equal(r.code, 0, r.output);
  assert.equal(fs.readFileSync(path.join(dir, 'notes.txt'), 'utf8'), 'v1\n');
  assert.match(r.output, /1 file\(s\) changed while this ran \(notes\.txt\)\. They were moved aside, not overwritten/);
  const versions = everyVersion(dir);
  assert.ok(versions.get('notes.txt').has(blobSha(Buffer.from(USER_SAVE))), 'the save was lost');
  const rescued = listCheckpoints(openRepo(dir)).filter((cp) => cp.kind === 'rescued');
  assert.equal(rescued.length, 1);
  assert.equal(g(dir, 'cat-file', 'blob', `${rescued[0].tree}:notes.txt`), USER_SAVE);
});
