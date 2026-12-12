// R6-M1 / R6-L1: files kept aside while an undo/redo/restore runs are saved
// as "rescued" checkpoints. Git can't hold a file `w` and a file `w/x` in one
// tree, so a kept path and a kept path inside it must go into different
// checkpoints; and a kept copy is deleted only once its bytes are checked to
// be in a checkpoint. Anything that can't be saved is left in place and the
// output says so, instead of claiming it was saved.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { makeRepo, write, g, tmpDir } from './helpers.js';
import { openRepo, listCheckpoints, snapshot } from '../src/repo.js';
import { saveRescued } from '../src/restore.js';
import { cmdUndo, cmdList } from '../src/commands.js';
import { turn, quiet } from './review/_util.js';

const T = { timeout: 600000, skip: process.platform === 'win32' };
const posix = process.platform !== 'win32';
const blob = (buf) => crypto.createHash('sha1').update(`blob ${buf.length}\0`).update(buf).digest('hex');
const inTrash = (p) => path.isAbsolute(p) && p.includes(`${path.sep}trash${path.sep}`);

/** Every (path, blob id, mode) stored in any checkpoint. */
function inCheckpoints(dir) {
  const have = new Set();
  for (const cp of listCheckpoints(openRepo(dir))) {
    for (const rec of g(dir, 'ls-tree', '-r', '-z', cp.tree).split('\0')) {
      if (!rec) continue;
      const tab = rec.indexOf('\t');
      const [mode, , sha] = rec.slice(0, tab).split(' ');
      have.add(`${rec.slice(tab + 1)} ${sha} ${mode}`);
    }
  }
  return have;
}

// ------------------------------------------------------------------ generated

/** Small seeded PRNG (mulberry32), so a failing case can be rerun. */
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test('saveRescued, generated: kept paths that are folders of each other (w, w/x, w/x/y), repeats, links and exec files are each saved under their own path, and only then deleted', T, () => {
  const dir = makeRepo();
  const repo = openRepo(dir);
  snapshot(repo); // makes scratch-that's state folder, as the safety checkpoint does
  const names = ['w', 'x', 'y'];
  let cases = 0;
  for (let seed = 1; seed <= 40; seed++) {
    const rand = rng(seed);
    const pick = (a) => a[Math.floor(rand() * a.length)];
    const randPath = () => Array.from({ length: 1 + Math.floor(rand() * 3) }, () => pick(names)).join('/');
    // A base tree (the "safety checkpoint") with files at some of these paths.
    const placed = [];
    let info = '';
    for (let i = 0; i < 4; i++) {
      const p = randPath();
      if (placed.some((q) => q === p || q.startsWith(`${p}/`) || p.startsWith(`${q}/`))) continue;
      placed.push(p);
      const sha = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: dir, input: `base ${p}\n`, encoding: 'utf8' }).trim();
      info += `100644 ${sha}\t${p}\0`;
    }
    const env = { ...process.env, GIT_INDEX_FILE: path.join(tmpDir('idx-'), 'index') };
    execFileSync('git', ['update-index', '-z', '--index-info'], { cwd: dir, env, input: info });
    const baseTree = execFileSync('git', ['write-tree'], { cwd: dir, env, encoding: 'utf8' }).trim();
    // Kept copies: 2 to 6 of them, any path (repeats and nesting allowed).
    const keepDir = tmpDir('kept-');
    const slots = [];
    const want = [];
    const n = 2 + Math.floor(rand() * 5);
    for (let i = 0; i < n; i++) {
      const rel = randPath();
      const file = path.join(keepDir, String(i));
      const kind = pick(['file', 'file', 'exec', 'link']);
      if (kind === 'link') {
        const target = `../target-${seed}-${i}`;
        fs.symlinkSync(target, file);
        want.push(`${rel} ${blob(Buffer.from(target))} 120000`);
      } else {
        const text = Buffer.from(`kept ${seed}/${i} at ${rel}\n`);
        fs.writeFileSync(file, text, { mode: kind === 'exec' ? 0o755 : 0o644 });
        fs.chmodSync(file, kind === 'exec' ? 0o755 : 0o644);
        want.push(`${rel} ${blob(text)} ${kind === 'exec' ? '100755' : '100644'}`);
      }
      slots.push({ rel, file });
    }
    const before = listCheckpoints(repo).length;
    const res = saveRescued(repo, baseTree, slots, { note: `seed ${seed}` });
    const have = inCheckpoints(dir);
    for (const w of want) assert.ok(have.has(w), `seed ${seed}: ${w} is in no checkpoint (kept: ${slots.map((s) => s.rel).join(', ')})`);
    assert.deepEqual(res.unsaved, [], `seed ${seed}`);
    assert.deepEqual([...res.saved].sort(), slots.map((s) => s.rel).sort(), `seed ${seed}: saved list`);
    assert.equal(listCheckpoints(repo).length - before, res.checkpoints.length);
    for (const s of slots) assert.equal(fs.lstatSync(s.file, { throwIfNoEntry: false }), undefined, `seed ${seed}: ${s.file} not deleted`);
    // Each checkpoint is the base with its kept files in place: nothing else of the base is lost.
    for (const cp of res.checkpoints) {
      const files = g(dir, 'ls-tree', '-r', '--name-only', cp.tree).trim().split('\n');
      for (const p of placed) {
        const shadowed = files.some((f) => f === p || f.startsWith(`${p}/`) || p.startsWith(`${f}/`));
        assert.ok(shadowed, `seed ${seed}: base file ${p} missing from checkpoint ${cp.seq}`);
      }
    }
    if (new Set(slots.map((s) => s.rel)).size < slots.length || slots.some((a) => slots.some((b) => b.rel.startsWith(`${a.rel}/`)))) cases++;
  }
  assert.ok(cases >= 10, `only ${cases} seeds had a repeat or a nested pair`);
});

// --------------------------------------------- the reviewer's repro, generated

// Folder -> file undo at several depths. While undo runs, a program saves the
// deepest file just as undo moves it, and writes a file at one of its parent
// folders just as undo puts the file there: both are kept, and both must be
// in a checkpoint (before the fix one was dropped and its copy deleted).
for (const depth of [1, 2, 3]) {
  for (let at = 0; at < depth; at++) {
    const parts = ['thing', 'inner', 'deeper'].slice(0, depth);
    const leafRel = `w/${parts.join('/')}/x.txt`;
    const intruderRel = `w/${parts.slice(0, at + 1).join('/')}`;
    test(`R6-M1 variant: ${leafRel} saved as undo moves it, and a file written at ${intruderRel} as undo makes it: both in a checkpoint, and the output says so`, T, async () => {
      const dir = makeRepo();
      // Before the turn: each level is a file named like the folder below it would be.
      write(dir, intruderRel, 'was a file\n');
      write(dir, 'w/other.txt', 'other\n');
      g(dir, 'add', '-A');
      turn(dir, 'turn the file into folders', () => {
        fs.rmSync(path.join(dir, intruderRel));
        write(dir, leafRel, 'agent wrote this\n');
      });
      const leafName = 'x.txt';
      const intruderName = path.posix.basename(intruderRel);
      let saved = false;
      let made = false;
      const rn = fs.renameSync;
      const ln = fs.linkSync;
      fs.renameSync = function (from, to) {
        if (String(from) === leafName && inTrash(String(to)) && !saved) {
          saved = true;
          fs.writeFileSync(leafName, 'USER SAVE\n');
        }
        return rn.call(this, from, to);
      };
      fs.linkSync = function (from, to) {
        if (String(to) === intruderName && !made) {
          made = true;
          fs.writeFileSync(intruderName, 'ANOTHER PROGRAM\n');
        }
        return ln.call(this, from, to);
      };
      let r;
      try {
        r = await quiet(() => cmdUndo({ cwd: dir, yes: true }));
      } finally {
        fs.renameSync = rn;
        fs.linkSync = ln;
      }
      assert.ok(saved && made, `the scenario did not happen\n${r.output}`);
      const have = inCheckpoints(dir);
      assert.ok(have.has(`${leafRel} ${blob(Buffer.from('USER SAVE\n'))} 100644`), `the save is in no checkpoint\n${r.output}`);
      assert.ok(have.has(`${intruderRel} ${blob(Buffer.from('ANOTHER PROGRAM\n'))} 100644`), `the other program's file is in no checkpoint\n${r.output}`);
      assert.match(r.output, /2 file\(s\) changed while this ran/);
      assert.match(r.output, /saved as checkpoint \d+, \d+/);
      assert.doesNotMatch(r.output, /could not be saved/);
      assert.equal(fs.existsSync(path.join(openRepo(dir).stateDir, 'trash')), false, 'trash folder left behind');
    });
  }
}

// ------------------------------------------------- the output tells the truth

test('a kept file that does not end up in the rescued checkpoint is not deleted, the output says so, and the next command saves it', { ...T, skip: !posix }, async () => {
  const dir = makeRepo();
  write(dir, 'notes.txt', 'v1\n');
  turn(dir, 'edit', () => write(dir, 'notes.txt', 'agent\n'));
  // A git that leaves notes.txt out of every rescued checkpoint's tree.
  const shim = tmpDir();
  const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  fs.writeFileSync(
    path.join(shim, 'git'),
    `#!/bin/sh\ncase "$GIT_INDEX_FILE" in *rescue-index*) case "$*" in *write-tree*) "${realGit}" update-index --force-remove notes.txt;; esac;; esac\nexec "${realGit}" "$@"\n`,
  );
  fs.chmodSync(path.join(shim, 'git'), 0o755);
  let saved = false;
  const rn = fs.renameSync;
  fs.renameSync = function (from, to) {
    if (String(from) === 'notes.txt' && inTrash(String(to)) && !saved) {
      saved = true;
      fs.writeFileSync('notes.txt', 'USER SAVE\n');
    }
    return rn.call(this, from, to);
  };
  const oldPath = process.env.PATH;
  process.env.PATH = `${shim}${path.delimiter}${oldPath}`;
  let r;
  let again;
  try {
    r = await quiet(() => cmdUndo({ cwd: dir, yes: true }));
    fs.renameSync = rn;
    // The next command, with git still broken: tried again, still kept.
    again = await quiet(() => cmdList({ cwd: dir }));
  } finally {
    process.env.PATH = oldPath;
    fs.renameSync = rn;
  }
  assert.ok(saved, 'the scenario did not happen');
  const userSave = blob(Buffer.from('USER SAVE\n'));
  assert.equal([...inCheckpoints(dir)].some((k) => k.includes(userSave)), false, 'the shim did not work');
  assert.equal(r.code, 1, r.output);
  assert.doesNotMatch(r.output, /changed while this ran \(notes\.txt\)\. They were moved aside, not overwritten, and saved/, r.output);
  assert.match(r.output, /1 file\(s\) changed while this ran and could not be saved as a checkpoint/);
  const at = /notes\.txt {2}\(at (.*)\)/.exec(r.output);
  assert.ok(at, r.output);
  assert.equal(fs.readFileSync(at[1], 'utf8'), 'USER SAVE\n', 'the save was deleted');
  assert.match(again.output, /1 file\(s\) changed while this ran and could not be saved/, again.output);
  assert.equal(fs.readFileSync(at[1], 'utf8'), 'USER SAVE\n', 'the save was deleted by the next command');
  // With a working git, the next command saves it and cleans up.
  const l = await quiet(() => cmdList({ cwd: dir }));
  assert.match(l.output, /saved as checkpoint/);
  assert.ok([...inCheckpoints(dir)].some((k) => k === `notes.txt ${userSave} 100644`), l.output);
  assert.equal(fs.existsSync(path.join(openRepo(dir).stateDir, 'trash')), false);
});

test('a kept copy written to after it was saved is not deleted: its newer bytes are reported and saved next time', T, () => {
  const dir = makeRepo();
  const repo = openRepo(dir);
  const base = snapshot(repo).tree;
  const keepDir = tmpDir('kept-');
  const file = path.join(keepDir, 'k');
  fs.writeFileSync(file, 'first\n');
  // hash-object runs, then the file is written before the copy is deleted.
  const realRm = fs.rmSync;
  fs.rmSync = function (p, o) {
    if (String(p).includes('rescue-index.') && !String(p).endsWith('.lock') && fs.existsSync(file)) fs.writeFileSync(file, 'second\n');
    return realRm.call(this, p, o);
  };
  let res;
  try {
    res = saveRescued(repo, base, [{ rel: 'k.txt', file }]);
  } finally {
    fs.rmSync = realRm;
  }
  assert.equal(fs.readFileSync(file, 'utf8'), 'second\n', 'the newer bytes were deleted');
  assert.deepEqual(res.unsaved, [{ rel: 'k.txt', file }]);
  assert.ok(inCheckpoints(dir).has(`k.txt ${blob(Buffer.from('first\n'))} 100644`));
});

// A git that changes what a rescued checkpoint's tree holds for `k.txt`:
// leaves it out, or stores it with another mode. Either way it is not saved
// as it was, so it must be reported, never deleted. The copy may also be out
// of reach by then (its folder moved): it is still reported.
for (const how of ['left out', 'another mode', 'left out, copy out of reach']) {
  test(`saveRescued: a kept file the checkpoint tree doesn't hold as it was (${how}) is listed as unsaved, not deleted`, { ...T, skip: !posix }, () => {
    const dir = makeRepo();
    const repo = openRepo(dir);
    const base = snapshot(repo).tree;
    const keepDir = tmpDir('kept-');
    const file = path.join(keepDir, 'k');
    fs.writeFileSync(file, 'kept bytes\n');
    const sha = execFileSync('git', ['hash-object', '-w', file], { cwd: dir, encoding: 'utf8' }).trim();
    const slot = how.includes('reach')
      ? { rel: 'k.txt', file: path.join(keepDir, 'moved-away', 'k'), stored: true, sha, mode: '100644' }
      : { rel: 'k.txt', file };
    const shim = tmpDir();
    const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
    const change =
      how === 'another mode'
        ? `s=$("${realGit}" ls-files -s -- k.txt | cut -d' ' -f2); "${realGit}" update-index --cacheinfo "100755,$s,k.txt"`
        : `"${realGit}" update-index --force-remove k.txt`;
    fs.writeFileSync(
      path.join(shim, 'git'),
      `#!/bin/sh\ncase "$GIT_INDEX_FILE" in *rescue-index*) case "$*" in *write-tree*) ${change};; esac;; esac\nexec "${realGit}" "$@"\n`,
    );
    fs.chmodSync(path.join(shim, 'git'), 0o755);
    const oldPath = process.env.PATH;
    process.env.PATH = `${shim}${path.delimiter}${oldPath}`;
    let res;
    try {
      res = saveRescued(repo, base, [slot]);
    } finally {
      process.env.PATH = oldPath;
    }
    assert.deepEqual(res.unsaved, [{ rel: 'k.txt', file: slot.file }]);
    assert.deepEqual(res.saved, []);
    assert.equal(fs.readFileSync(file, 'utf8'), 'kept bytes\n');
  });
}
