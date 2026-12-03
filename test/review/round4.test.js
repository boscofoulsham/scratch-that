// Independent review, round 4 (scratch-that, after the R3-H1 rewrite of the
// apply step). Rule under test: no undo, redo or interrupted undo may ever
// lose a user's file. New variants: editors saving mid-undo in three styles at
// every step of the apply, SIGKILL during the undo and again during the
// clean-up that follows it, symlinks, case-only renames, the agent-ctrlz ->
// scratch-that data migration, the stale-lock takeover, global attributes.
// Tests marked `todo` document open LOW findings (see scratch-that.review4.md).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { makeRepo, write, read, exists, g, tmpDir, cli, ROOT, CLI } from '../helpers.js';
import { openRepo, listCheckpoints } from '../../src/repo.js';
import { cmdUndo, cmdRedo, cmdList, cmdRestore } from '../../src/commands.js';
import { turn, quiet } from './_util.js';
import {
  blobSha, disk, everyVersion, assertNothingLost, sameMap, copyRepo, MUTATORS, killScript, runKill,
} from './round4-harness.js';

const T = { timeout: 1800000, skip: process.platform === 'win32' };

// ---------------------------------------------------------------- fixture

/**
 * One agent turn with every kind of change, then a user edit after it.
 * Undo of it: restores notes.txt / data/a.txt / run.sh / link, deletes gen/*
 * and new-dir/*, recreates data/b.txt, turns thing/ back into a file and
 * folder back into a folder.
 */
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
    write(dir, 'new-dir/deep/x.txt', 'x\n');
    fs.rmSync(path.join(dir, 'thing'));
    write(dir, 'thing/inside.txt', 'thing is a folder now\n');
    write(dir, 'run.sh', '#!/bin/sh\necho 2\n');
    fs.chmodSync(path.join(dir, 'run.sh'), 0o644);
    fs.rmSync(path.join(dir, 'link'));
    fs.symlinkSync('data/a.txt', path.join(dir, 'link'));
    fs.rmSync(path.join(dir, 'folder'), { recursive: true });
    write(dir, 'folder', 'now a file\n');
  });
  write(dir, 'data/a.txt', 'USER EDIT AFTER THE TURN\n');
  return dir;
}

// Files another program saves while undo runs: one undo restores, one it
// deletes, one it recreates, one inside a folder it turns into a file, one in
// a folder it removes, one it doesn't touch.
const SAVE_PATHS = ['notes.txt', 'gen/f2.txt', 'data/b.txt', 'thing/inside.txt', 'new-dir/deep/x.txt', 'src/app.js'];
const saveText = (style, rel, n) => `SAVED (${style}) ${rel} at step ${n}\n`;
const isEditorLeftover = (rel) => rel.endsWith('~') || rel.endsWith('.editor-tmp');

/** Save `rel` the way different editors do. Returns true if the save happened. */
function editorSave(orig, dir, rel, text, style) {
  const abs = path.join(dir, rel);
  try {
    if (style === 'in-place') {
      // VS Code / most tools: open by name (O_TRUNC), write, close.
      orig.writeFileSync(abs, text);
    } else if (style === 'atomic') {
      // JetBrains / many formatters: write a temp file, rename it over the name.
      orig.writeFileSync(`${abs}.editor-tmp`, text);
      orig.renameSync(`${abs}.editor-tmp`, abs);
    } else if (style === 'vim') {
      // vim backupcopy=no: rename the original to name~, write a new file.
      try {
        orig.renameSync(abs, `${abs}~`);
      } catch (e) {
        if (e.code !== 'ENOENT') throw e;
      }
      orig.writeFileSync(abs, text);
    }
    return true;
  } catch {
    try {
      orig.rmSync(`${abs}.editor-tmp`, { force: true });
    } catch {
      /* ignore */
    }
    return false; // the folder isn't there (or is a file): the editor shows an error, nothing written
  }
}

/** Wrap fs's mutating calls; from the apply's trash mkdir on, call `onStep(orig, n)` before call n. */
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
        onStep(orig, name, args);
      }
      return orig[name].apply(this, args);
    };
  }
  st.restore = () => Object.assign(fs, orig);
  return st;
}

let cached = null;
async function setup() {
  if (cached) return cached;
  const template = fixture();
  const before = disk(template);
  const probe = copyRepo(template, tmpDir());
  const r0 = await quiet(() => cmdUndo({ cwd: probe, yes: true }));
  assert.equal(r0.code, 0, r0.output);
  cached = { template, before, target: disk(probe) };
  return cached;
}

// ================================================================ editors saving mid-undo

for (const style of ['in-place', 'atomic', 'vim']) {
  test(`R4: an editor saving (${style}) six files at ANY step of the apply loses nothing`, T, async () => {
    const { template, before, target } = await setup();
    let n = 1;
    let saved = 0;
    for (; n < 400; n++) {
      const dir = copyRepo(template, tmpDir());
      const saves = new Map();
      const st = stepper(n, (orig) => {
        for (const rel of SAVE_PATHS) {
          const text = saveText(style, rel, n);
          if (editorSave(orig, dir, rel, text, style)) saves.set(rel, `f${blobSha(Buffer.from(text))}`);
        }
      });
      let r;
      try {
        r = await quiet(() => cmdUndo({ cwd: dir, yes: true }));
      } catch (e) {
        r = { code: 'threw', output: e.stack };
      } finally {
        st.restore();
      }
      if (!st.hit) {
        assert.equal(r.code, 0, r.output);
        break;
      }
      saved += saves.size;
      const label = `${style} save at step ${n}`;
      // The undo itself never throws because of a save: it finishes, or skips a path and says so.
      assert.notEqual(r.code, 'threw', `${label}: ${r.output}`);
      const l = await quiet(() => cmdList({ cwd: dir }));
      assert.equal(l.code, 0, `${label}: list\n${l.output}`);
      assert.equal(fs.existsSync(path.join(openRepo(dir).stateDir, 'trash')), false, `${label}: trash left behind`);
      assertNothingLost(assert, dir, { 'pre-undo': before, target, 'saved-mid-undo': saves }, label);
      // A save that is no longer on disk must have been reported.
      const now = disk(dir);
      const gone = [...saves].filter(([rel, v]) => now.get(rel) !== v).map(([rel]) => rel);
      if (gone.length) {
        assert.match(r.output, /changed while this ran/, `${label}: ${gone.join(', ')} replaced without a word\n${r.output}`);
        for (const rel of gone) assert.ok(r.output.includes(rel), `${label}: ${rel} not named in the output\n${r.output}`);
      }
      // Files the undo didn't need to touch, and that nobody saved, are exactly the target.
      for (const [rel, v] of target) {
        if (saves.has(rel) || SAVE_PATHS.some((p) => rel.startsWith(`${p}/`) || p.startsWith(`${rel}/`)) || rel === 'thing') continue;
        assert.equal(now.get(rel), v, `${label}: ${rel} is not the target version\n${r.output}`);
      }
    }
    assert.ok(n > 25, `only ${n - 1} steps were reached; the injection is not reaching the apply`);
    assert.ok(saved > 50, 'too few saves actually happened to mean anything');
  });
}

// ================================================================ SIGKILL, then SIGKILL again during the clean-up

const ATOMIC_SAVES = (tag) => SAVE_PATHS.map((rel) => [rel, `SAVED ${tag} ${rel}\n`]);
const savedMap = (saves, dir) =>
  new Map(saves.filter(([rel]) => {
    // only saves that actually landed (the folder existed)
    try {
      return fs.readFileSync(path.join(dir, rel), 'utf8') !== null;
    } catch {
      return false;
    }
  }).map(([rel, text]) => [rel, `f${blobSha(Buffer.from(text))}`]));

test('R4: undo killed at every step (with saves), then the clean-up killed at every step too: nothing lost, redo exact', T, async () => {
  const { template, before, target } = await setup();
  const script = path.join(tmpDir(), 'kill.mjs');
  fs.writeFileSync(script, killScript(ROOT));
  const trashFiles = (dir) => {
    const root = path.join(dir, '.git', 'scratch-that', 'trash');
    let n = 0;
    const walk = (p) => {
      for (const e of fs.readdirSync(p, { withFileTypes: true })) {
        if (e.isDirectory()) walk(path.join(p, e.name));
        else n++;
      }
    };
    if (fs.existsSync(root)) walk(root);
    return n;
  };

  // 1. Kill the undo at every step. Keep the state with the fullest trash.
  let fullest = null;
  let n = 1;
  for (; n < 400; n++) {
    const dir = copyRepo(template, tmpDir());
    const saves = ATOMIC_SAVES(`undo-kill-${n}`);
    const res = runKill(script, dir, n, 'undo', `${path.sep}trash${path.sep}`, saves);
    if (res !== 'killed') {
      assert.equal(res, 0);
      break;
    }
    // Which saves landed: their text is on disk right after the kill (nothing ran since).
    const landed = new Map(saves.filter(([rel, text]) => {
      try {
        return fs.readFileSync(path.join(dir, rel), 'utf8') === text;
      } catch {
        return false;
      }
    }).map(([rel, text]) => [rel, `f${blobSha(Buffer.from(text))}`]));
    const tf = trashFiles(dir);
    if (!fullest || tf > fullest.tf) fullest = { tf, n, snap: copyRepo(dir, tmpDir()), landed };

    const label = `undo killed at step ${n}`;
    const l = await quiet(() => cmdList({ cwd: dir }));
    assert.equal(l.code, 0, `${label}: list\n${l.output}`);
    assert.equal(fs.existsSync(path.join(dir, '.git', 'scratch-that', 'trash')), false, `${label}: trash left`);
    assertNothingLost(assert, dir, { 'pre-undo': before, target, 'saved-mid-undo': landed }, label);
    // redo goes back to before the undo, apart from the files the editor saved.
    const skip = (rel) => SAVE_PATHS.includes(rel) || isEditorLeftover(rel);
    const strip = (m) => new Map([...m].filter(([rel]) => !skip(rel)));
    const r = await quiet(() => cmdRedo({ cwd: dir, yes: true }));
    assert.ok(r.code === 0 || /Nothing to redo/.test(r.output), `${label}: redo\n${r.output}`);
    assert.ok(sameMap(strip(disk(dir)), strip(before)), `${label}: redo is not back to the state before the undo`);
  }
  assert.ok(n > 25, `only ${n - 1} kill points reached`);
  assert.ok(fullest && fullest.tf > 0, 'no kill left anything in the trash');

  // 2. From the state with the fullest trash, kill the clean-up (the next command) at every step.
  let m = 1;
  for (; m < 400; m++) {
    const dir = copyRepo(fullest.snap, tmpDir());
    const saves = ATOMIC_SAVES(`cleanup-kill-${m}`);
    const res = runKill(script, dir, m, 'list', '', saves);
    const landed2 = new Map(saves.filter(([rel, text]) => {
      try {
        return fs.readFileSync(path.join(dir, rel), 'utf8') === text;
      } catch {
        return false;
      }
    }).map(([rel, text]) => [rel, `f${blobSha(Buffer.from(text))}`]));
    const label = `undo killed at ${fullest.n}, clean-up killed at ${m}`;
    const l = await quiet(() => cmdList({ cwd: dir }));
    assert.equal(l.code, 0, `${label}: list\n${l.output}`);
    assert.equal(fs.existsSync(path.join(dir, '.git', 'scratch-that', 'trash')), false, `${label}: trash left`);
    // A second save of the same file by the editor replaces its first save on
    // disk; that is the editor's doing, so only the latest save of each path counts.
    const firstSaves = new Map([...fullest.landed].filter(([rel]) => !landed2.has(rel)));
    assertNothingLost(assert, dir, { 'pre-undo': before, target, 'saved-mid-undo': firstSaves, 'saved-mid-cleanup': landed2 }, label);
    g(dir, 'fsck', '--no-progress', '--no-dangling');
    if (res !== 'killed') break;
  }
  assert.ok(m > 3, `only ${m - 1} clean-up kill points reached`);
});

test('R4: a save lands at step N and undo is killed 1-3 steps later (saved bytes may be in the trash): the next command keeps them', T, async () => {
  const { template, before, target } = await setup();
  const script = path.join(tmpDir(), 'kill.mjs');
  fs.writeFileSync(script, killScript(ROOT));
  let inTrash = 0;
  let n = 1;
  for (; n < 400; n++) {
    let ran = false;
    for (const k of [1, 2, 3]) {
      const dir = copyRepo(template, tmpDir());
      const saves = ATOMIC_SAVES(`save-${n}-kill-${n + k}`);
      const res = runKill(script, dir, n, 'undo', `${path.sep}trash${path.sep}`, saves, k);
      if (res !== 'killed') {
        fs.rmSync(dir, { recursive: true, force: true });
        continue;
      }
      ran = true;
      // Saves whose text is on disk, or anywhere in the trash, right after the kill.
      const trash = path.join(dir, '.git', 'scratch-that', 'trash');
      const trashTexts = new Set();
      const walk = (p) => {
        if (!fs.existsSync(p)) return;
        for (const e of fs.readdirSync(p, { withFileTypes: true })) {
          const a = path.join(p, e.name);
          if (e.isDirectory()) walk(a);
          else if (e.isFile()) trashTexts.add(fs.readFileSync(a, 'utf8'));
        }
      };
      walk(trash);
      const landed = new Map();
      for (const [rel, text] of saves) {
        let onDisk = false;
        try {
          onDisk = fs.readFileSync(path.join(dir, rel), 'utf8') === text;
        } catch {
          /* not there */
        }
        if (trashTexts.has(text)) inTrash++;
        if (onDisk || trashTexts.has(text)) landed.set(rel, `f${blobSha(Buffer.from(text))}`);
      }
      const label = `save at ${n}, kill at ${n + k}`;
      const l = await quiet(() => cmdList({ cwd: dir }));
      assert.equal(l.code, 0, `${label}: list\n${l.output}`);
      assert.equal(fs.existsSync(trash), false, `${label}: trash left`);
      assertNothingLost(assert, dir, { 'pre-undo': before, target, saved: landed }, label);
      if ([...landed].some(([rel, v]) => disk(dir).get(rel) !== v)) {
        assert.match(l.output, /stopped part way.*saved as checkpoint/s, `${label}: rescued saves not reported\n${l.output}`);
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
    if (!ran) break;
  }
  assert.ok(n > 25, `only ${n - 1} steps reached`);
  assert.ok(inTrash > 0, 'no save ever ended up in the trash, so recovery of kept files was not exercised');
});

test('R4: undo killed, then redo killed at every step: nothing lost, and a final redo is exact', T, async () => {
  const { template, before, target } = await setup();
  const script = path.join(tmpDir(), 'kill.mjs');
  fs.writeFileSync(script, killScript(ROOT));
  // Kill the undo roughly half way.
  let half = null;
  for (let n = 1; n < 400; n++) {
    const dir = copyRepo(template, tmpDir());
    if (runKill(script, dir, n, 'undo', `${path.sep}trash${path.sep}`) !== 'killed') {
      half = Math.max(2, Math.floor(n / 2));
      break;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
  const base = copyRepo(template, tmpDir());
  assert.equal(runKill(script, base, half, 'undo', `${path.sep}trash${path.sep}`), 'killed');
  const halfState = disk(base);
  let m = 1;
  for (; m < 400; m++) {
    const dir = copyRepo(base, tmpDir());
    const res = runKill(script, dir, m, 'redo', `${path.sep}trash${path.sep}`);
    const label = `undo killed at ${half}, redo killed at ${m}`;
    const l = await quiet(() => cmdList({ cwd: dir }));
    assert.equal(l.code, 0, `${label}: list\n${l.output}`);
    assertNothingLost(assert, dir, { 'pre-undo': before, target, 'half-applied': halfState }, label);
    if (res !== 'killed') {
      assert.ok(sameMap(disk(dir), before), `${label}: the redo that ran through is not exact`);
      break;
    }
    // A killed redo has already taken its entry off the redo list (R4-L3b), so
    // `redo` now says "Nothing to redo". The way back the failure message gives
    // is `restore <id>` of the redo's own safety checkpoint: exact.
    const r = await quiet(() => cmdRedo({ cwd: dir, yes: true }));
    if (/Nothing to redo/.test(r.output)) {
      const cps = listCheckpoints(openRepo(dir)).filter((c) => c.kind === 'redo');
      assert.ok(cps.length, `${label}: no redo safety checkpoint`);
      const s = await quiet(() => cmdRestore({ cwd: dir, id: cps[cps.length - 1].seq, yes: true }));
      assert.ok(s.code === 0, `${label}: restore\n${s.output}`);
      assert.ok(sameMap(disk(dir), halfState), `${label}: restore of the redo's checkpoint is not the state before the redo`);
    } else {
      assert.equal(r.code, 0, `${label}: final redo\n${r.output}`);
      assert.ok(sameMap(disk(dir), before), `${label}: final redo is not the pre-undo state`);
    }
  }
  assert.ok(m > 10, `only ${m - 1} redo kill points reached`);
});

test('R4-L3b: a redo that fails part way says "run redo", and redo then finishes it', { ...T, todo: 'R4-L3b: the redo entry is popped before the apply, so the advised `redo` answers "Nothing to redo" (restore <id>, also printed, works)' }, async () => {
  const { template, before } = await setup();
  const dir = copyRepo(template, tmpDir());
  assert.equal((await quiet(() => cmdUndo({ cwd: dir, yes: true }))).code, 0);
  const st = stepper(25, () => {
    throw Object.assign(new Error('EIO: simulated I/O error'), { code: 'EIO' });
  });
  let out = '';
  try {
    await quiet(() => cmdRedo({ cwd: dir, yes: true }));
  } catch (e) {
    out = e.message;
  } finally {
    st.restore();
  }
  assert.ok(st.hit && out, 'the redo did not fail');
  const r = await quiet(() => cmdRedo({ cwd: dir, yes: true }));
  assert.equal(r.code, 0, `the advised redo does not run:\n${r.output}`);
  assert.ok(sameMap(disk(dir), before));
});

test('R4-L3: after an undo is killed, running undo again and then redo returns the pre-undo tree', { ...T, todo: 'R4-L3: the second undo drops the redo entry, so redo returns the half-applied tree (pre-undo state only via restore <id>)' }, async () => {
  const { template, before } = await setup();
  const script = path.join(tmpDir(), 'kill.mjs');
  fs.writeFileSync(script, killScript(ROOT));
  // Kill the undo at the first step that leaves the work tree half changed.
  let dir = null;
  for (let n = 1; n < 400 && !dir; n++) {
    const d = copyRepo(template, tmpDir());
    assert.equal(runKill(script, d, n, 'undo', `${path.sep}trash${path.sep}`), 'killed');
    if (!sameMap(disk(d), before)) dir = d;
  }
  assert.ok(dir, 'no kill point left the tree half changed');
  const u = await quiet(() => cmdUndo({ cwd: dir, yes: true }));
  assert.equal(u.code, 0, u.output);
  const r = await quiet(() => cmdRedo({ cwd: dir, yes: true }));
  assert.equal(r.code, 0, r.output);
  // Nothing is lost either way (the pre-undo state is a checkpoint):
  assertNothingLost(assert, dir, { 'pre-undo': before }, 'undo again after a kill');
  // ...but the advertised path back (redo) should get there.
  assert.ok(sameMap(disk(dir), before), 'redo did not return to the state before the killed undo');
});

// ================================================================ symlinks

test('R4: a symlink to a folder outside the repo, swapped for a real folder by the agent: undo/redo never touch the outside folder', T, async () => {
  const dir = makeRepo();
  const outside = tmpDir('outside-');
  for (let i = 0; i < 3; i++) write(outside, `o${i}.txt`, `OUTSIDE ${i}\n`);
  const outsideBefore = disk(outside);
  fs.symlinkSync(outside, path.join(dir, 'shared'));
  fs.symlinkSync('missing-target', path.join(dir, 'dangling'));
  fs.symlinkSync('loop', path.join(dir, 'loop'));
  g(dir, 'add', '-A');
  g(dir, 'commit', '-qm', 'links');
  const before = disk(dir);
  turn(dir, 'replace the links', () => {
    fs.rmSync(path.join(dir, 'shared'));
    for (let i = 0; i < 3; i++) write(dir, `shared/o${i}.txt`, `AGENT COPY ${i}\n`);
    fs.rmSync(path.join(dir, 'dangling'));
    write(dir, 'dangling/now-a-dir.txt', 'd\n');
    fs.rmSync(path.join(dir, 'loop'));
    write(dir, 'loop', 'now a file\n');
  });
  const after = disk(dir);
  const u = await quiet(() => cmdUndo({ cwd: dir, yes: true }));
  assert.equal(u.code, 0, u.output);
  assert.ok(sameMap(disk(dir), before), 'undo is not exact');
  assert.equal(fs.readlinkSync(path.join(dir, 'shared')), outside);
  assert.ok(sameMap(disk(outside), outsideBefore), 'undo changed the folder outside the repo');
  const r = await quiet(() => cmdRedo({ cwd: dir, yes: true }));
  assert.equal(r.code, 0, r.output);
  assert.ok(sameMap(disk(dir), after), 'redo is not exact');
  assert.ok(sameMap(disk(outside), outsideBefore), 'redo changed the folder outside the repo');
  // And back again: real folder -> symlink, outside untouched.
  const u2 = await quiet(() => cmdUndo({ cwd: dir, yes: true }));
  assert.equal(u2.code, 0, u2.output);
  assert.ok(sameMap(disk(outside), outsideBefore), 'second undo changed the folder outside the repo');
});

test('R4: a file hard-linked to a file outside the repo: undo and redo replace the name, never the shared bytes', T, async () => {
  const dir = makeRepo();
  const outside = tmpDir('outside-');
  write(outside, 'shared.txt', 'v1\n');
  fs.linkSync(path.join(outside, 'shared.txt'), path.join(dir, 'shared.txt'));
  g(dir, 'add', '-A');
  g(dir, 'commit', '-qm', 'hardlink');
  // The agent writes through the link (in place), so the outside copy changes too: that is the agent's doing.
  turn(dir, 'edit shared', () => fs.writeFileSync(path.join(dir, 'shared.txt'), 'agent\n'));
  assert.equal(read(outside, 'shared.txt'), 'agent\n');
  const u = await quiet(() => cmdUndo({ cwd: dir, yes: true }));
  assert.equal(u.code, 0, u.output);
  assert.equal(read(dir, 'shared.txt'), 'v1\n');
  assert.equal(read(outside, 'shared.txt'), 'agent\n', 'undo wrote into the outside file through the hard link');
  const r = await quiet(() => cmdRedo({ cwd: dir, yes: true }));
  assert.equal(r.code, 0, r.output);
  assert.equal(read(dir, 'shared.txt'), 'agent\n');
  assert.equal(read(outside, 'shared.txt'), 'agent\n');
});

test('R4-L1: a folder swapped for a symlink to an outside folder WHILE undo runs: nothing outside the repo is changed', T, async () => {
  const dir = makeRepo();
  const outside = tmpDir('outside-');
  for (let i = 0; i < 4; i++) write(outside, `f${i}.txt`, `OUTSIDE ${i}\n`);
  const outsideBefore = disk(outside);
  for (let i = 0; i < 4; i++) write(dir, `data/f${i}.txt`, `in ${i}\n`);
  g(dir, 'add', '-A');
  g(dir, 'commit', '-qm', 'b');
  turn(dir, 'agent', () => {
    write(dir, 'data/zz-new.txt', 'new\n');
    for (let i = 0; i < 4; i++) write(dir, `data/f${i}.txt`, `agent ${i}\n`);
  });
  const preUndo = disk(dir);
  const orig = fs.rmSync;
  let fired = false;
  fs.rmSync = function (p, o) {
    if (!fired && String(p).includes(`${path.sep}trash${path.sep}`) && String(p).includes('data')) {
      fired = true;
      fs.renameSync(path.join(dir, 'data'), path.join(dir, 'data.moved-by-tool'));
      fs.symlinkSync(outside, path.join(dir, 'data'));
    }
    return orig.call(this, p, o);
  };
  let r;
  try {
    r = await quiet(() => cmdUndo({ cwd: dir, yes: true }));
  } finally {
    fs.rmSync = orig;
  }
  assert.ok(fired);
  // The outside folder is not touched at all (so nothing of it is lost)...
  assert.ok(sameMap(disk(outside), outsideBefore), `undo changed files outside the work tree\n${r.output}`);
  // ...nothing in the repo is lost (the real folder, now data.moved-by-tool,
  // was saved under data/ in the safety checkpoint)...
  assertNothingLost(assert, dir, { 'pre-undo': preUndo }, 'R4-L1');
  // ...and the symlink that appeared where undo needed a folder was moved
  // aside (not followed) and saved as a rescued checkpoint.
  assert.ok(everyVersion(dir).get('data')?.has(blobSha(Buffer.from(outside))), r.output);
  assert.match(r.output, /changed while this ran \(data\)/);
});

// ================================================================ case-only renames

for (const ignorecase of ['false', 'true']) {
  test(`R4: a case-only rename (notes.md -> Notes.md) with core.ignorecase=${ignorecase}: undo/redo exact, nothing lost`, T, async () => {
    const dir = makeRepo();
    g(dir, 'config', 'core.ignorecase', ignorecase);
    write(dir, 'notes.md', 'original notes\n');
    write(dir, 'Docs/guide.md', 'guide\n');
    g(dir, 'add', '-A');
    g(dir, 'commit', '-qm', 'n');
    const before = disk(dir);
    turn(dir, 'rename by case', () => {
      fs.renameSync(path.join(dir, 'notes.md'), path.join(dir, 'Notes.md'));
      fs.appendFileSync(path.join(dir, 'Notes.md'), 'agent line\n');
      fs.renameSync(path.join(dir, 'Docs'), path.join(dir, 'docs'));
    });
    write(dir, 'Notes.md', 'original notes\nagent line\nUSER LINE\n');
    const after = disk(dir);
    const u = await quiet(() => cmdUndo({ cwd: dir, yes: true }));
    assert.equal(u.code, 0, u.output);
    assert.ok(sameMap(disk(dir), before), `undo not exact: ${JSON.stringify([...disk(dir)])}`);
    const r = await quiet(() => cmdRedo({ cwd: dir, yes: true }));
    assert.equal(r.code, 0, r.output);
    assert.ok(sameMap(disk(dir), after), `redo not exact: ${JSON.stringify([...disk(dir)])}`);
    assertNothingLost(assert, dir, { before, after }, 'case rename');
  });
}

test('R4: two names that differ only by case, with core.ignorecase=true on a case-sensitive disk: neither is lost', T, async () => {
  const dir = makeRepo();
  g(dir, 'config', 'core.ignorecase', 'true');
  write(dir, 'a.txt', 'lower original\n');
  turn(dir, 'agent adds A.txt and edits a.txt', () => {
    write(dir, 'A.txt', 'UPPER by agent\n');
    write(dir, 'a.txt', 'lower changed\n');
  });
  const u = await quiet(() => cmdUndo({ cwd: dir, yes: true }));
  assert.ok(u.code === 0 || u.code === 1, u.output);
  assert.equal(read(dir, 'A.txt'), 'UPPER by agent\n', 'A.txt (invisible to git with ignorecase) was touched');
  const r = await quiet(() => cmdRedo({ cwd: dir, yes: true }));
  assert.ok(r.code === 0 || /Nothing to redo/.test(r.output), r.output);
  assert.equal(read(dir, 'a.txt'), 'lower changed\n');
  assert.equal(read(dir, 'A.txt'), 'UPPER by agent\n');
});

// ================================================================ agent-ctrlz -> scratch-that migration

/** Move a repo's scratch-that data back to where agent-ctrlz kept it. */
function toLegacy(dir, { gitDir = path.join(dir, '.git') } = {}) {
  fs.renameSync(path.join(gitDir, 'scratch-that'), path.join(gitDir, 'agent-ctrlz'));
  let input = '';
  for (const line of g(dir, 'for-each-ref', '--format=%(objectname) %(refname)', 'refs/scratch-that/').trim().split('\n')) {
    if (!line) continue;
    const [sha, ref] = line.split(' ');
    input += `create ${ref.replace('refs/scratch-that/', 'refs/agent-ctrlz/')} ${sha}\ndelete ${ref} ${sha}\n`;
  }
  if (input) {
    const r = spawnSync('git', ['update-ref', '--stdin'], { cwd: dir, input });
    assert.equal(r.status, 0, String(r.stderr));
  }
}

test('R4: migration keeps a pending redo, packed refs and every checkpoint', T, async () => {
  const dir = makeRepo();
  write(dir, 'f.txt', 'v1\n');
  turn(dir, 't1', () => write(dir, 'f.txt', 'v2\n'));
  turn(dir, 't2', () => write(dir, 'f.txt', 'v3\n'));
  assert.equal((await quiet(() => cmdUndo({ cwd: dir, yes: true }))).code, 0);
  assert.equal(read(dir, 'f.txt'), 'v2\n');
  const cps = listCheckpoints(openRepo(dir)).map((c) => [c.seq, c.tree, c.kind]);
  toLegacy(dir);
  g(dir, 'pack-refs', '--all');
  assert.deepEqual(listCheckpoints(openRepo(dir)).map((c) => [c.seq, c.tree, c.kind]), cps);
  assert.equal(g(dir, 'for-each-ref', 'refs/agent-ctrlz/'), '');
  assert.equal(fs.existsSync(path.join(dir, '.git', 'agent-ctrlz')), false);
  const r = await quiet(() => cmdRedo({ cwd: dir, yes: true }));
  assert.equal(r.code, 0, r.output);
  assert.equal(read(dir, 'f.txt'), 'v3\n');
});

test('R4: migration of a trash folder left by an interrupted agent-ctrlz undo: its files are saved', T, async () => {
  const { template, before, target } = await setup();
  const script = path.join(tmpDir(), 'kill.mjs');
  fs.writeFileSync(script, killScript(ROOT));
  const dir = copyRepo(template, tmpDir());
  const saves = ATOMIC_SAVES('before-rename');
  assert.equal(runKill(script, dir, 14, 'undo', `${path.sep}trash${path.sep}`, saves), 'killed');
  const landed = savedMap(saves, dir);
  assert.ok(fs.existsSync(path.join(dir, '.git', 'scratch-that', 'trash')));
  toLegacy(dir);
  const l = await quiet(() => cmdList({ cwd: dir }));
  assert.equal(l.code, 0, l.output);
  assert.equal(fs.existsSync(path.join(dir, '.git', 'scratch-that', 'trash')), false, 'trash not cleaned after migration');
  assertNothingLost(assert, dir, { 'pre-undo': before, target, saved: landed }, 'legacy trash');
});

test('R4: eight hooks migrating at the same moment keep every checkpoint exactly once', T, async () => {
  const dir = makeRepo();
  for (let i = 0; i < 6; i++) turn(dir, `t${i}`, () => write(dir, `f${i}.txt`, `${i}\n`));
  const cps = listCheckpoints(openRepo(dir)).map((c) => c.commit).sort();
  toLegacy(dir);
  const payload = JSON.stringify({ session_id: 's', cwd: dir, hook_event_name: 'UserPromptSubmit', prompt: 'p' });
  const procs = Array.from({ length: 8 }, () =>
    new Promise((resolve) => {
      const p = spawn(process.execPath, [CLI, 'hook', 'claude'], { cwd: dir, stdio: ['pipe', 'ignore', 'pipe'] });
      let e = '';
      p.stderr.on('data', (d) => (e += d));
      p.on('exit', (code) => resolve({ code, e }));
      p.stdin.end(payload);
    }),
  );
  const res = await Promise.all(procs);
  for (const x of res) assert.equal(x.code, 0, x.e);
  const now = listCheckpoints(openRepo(dir));
  const commits = now.map((c) => c.commit);
  for (const c of cps) assert.ok(commits.includes(c), `checkpoint ${c} lost in the migration`);
  assert.equal(now.length, cps.length + 8, 'wrong number of checkpoints after 8 hooks');
  assert.equal(g(dir, 'for-each-ref', 'refs/agent-ctrlz/'), '', 'old refs left behind');
});

test('R4-L2: checkpoints under the old name are not orphaned when new-name refs already exist', { ...T, todo: 'R4-L2: update-ref fails on the clash, its result is ignored, the old folder is moved anyway, so the old refs are never migrated or shown' }, () => {
  const dir = makeRepo();
  turn(dir, 'new-name turn', () => write(dir, 'n.txt', 'n\n'));
  // A copy of the tool still running under the old name wrote its own checkpoint 1.
  const tree = g(dir, 'write-tree').trim();
  const msg = 'agent-ctrlz turn-start\n\n{"v":1,"kind":"turn-start","agent":"claude","prompt":"OLD TOOL PROMPT","session":"o","turn":"o1"}\n';
  const c = spawnSync('git', ['-c', 'user.name=a', '-c', 'user.email=a@b', 'commit-tree', tree], { cwd: dir, input: msg, encoding: 'utf8' }).stdout.trim();
  g(dir, 'update-ref', 'refs/agent-ctrlz/main/00000001', c);
  fs.mkdirSync(path.join(dir, '.git', 'agent-ctrlz'));
  fs.writeFileSync(path.join(dir, '.git', 'agent-ctrlz', 'state.json'), '{"stack":[]}\n');
  const l1 = cli(['list', '--all'], { cwd: dir });
  const l2 = cli(['list', '--all'], { cwd: dir });
  assert.match(l1.stdout + l2.stdout, /OLD TOOL PROMPT/, 'the old checkpoint is no longer visible anywhere');
});

// ================================================================ the stale-lock takeover (R3-L8)

test('R4 / R3-L8: six commands racing for a stale lock never apply at the same time', T, async () => {
  const dir = makeRepo();
  for (let i = 0; i < 300; i++) write(dir, `gen/f${i}.txt`, `${i}\n`);
  g(dir, 'add', '-A');
  g(dir, 'commit', '-qm', 'gen');
  turn(dir, 'rewrite', () => {
    for (let i = 0; i < 300; i++) write(dir, `gen/f${i}.txt`, `agent ${i}\n`);
  });
  const repo = openRepo(dir);
  fs.mkdirSync(repo.stateDir, { recursive: true });
  // A lock left by a process that is gone.
  const dead = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' }).stdout;
  fs.writeFileSync(path.join(repo.stateDir, 'apply.lock'), JSON.stringify({ pid: Number(dead), start: '1', time: Date.now(), id: 'x' }));
  const log = path.join(tmpDir(), 'log.txt');
  const script = path.join(tmpDir(), 'race.mjs');
  fs.writeFileSync(
    script,
    `import fs from 'node:fs';
import { cmdUndo, cmdRedo } from ${JSON.stringify(new URL(`file://${path.join(ROOT, 'src', 'commands.js')}`).href)};
const [dir, cmd, log] = process.argv.slice(2);
const mk = fs.mkdirSync, rm = fs.rmSync;
fs.mkdirSync = function (p, o) { if (/[\\\\/]trash[\\\\/][^\\\\/]+[\\\\/]stage$/.test(String(p))) fs.appendFileSync(log, 'start ' + process.pid + ' ' + process.hrtime.bigint() + '\\n'); return mk.call(this, p, o); };
fs.rmSync = function (p, o) { const r = rm.call(this, p, o); if (/[\\\\/]trash[\\\\/][^\\\\/]+$/.test(String(p)) && o && o.recursive) fs.appendFileSync(log, 'end ' + process.pid + ' ' + process.hrtime.bigint() + '\\n'); return r; };
process.stdout.write = () => true; process.stderr.write = () => true;
process.exitCode = await (cmd === 'undo' ? cmdUndo : cmdRedo)({ cwd: dir, yes: true });
`,
  );
  const runs = ['undo', 'redo', 'undo', 'redo', 'undo', 'redo'].map(
    (cmd) => new Promise((resolve) => spawn(process.execPath, [script, dir, cmd, log], { stdio: 'ignore' }).on('exit', resolve)),
  );
  await Promise.all(runs);
  const events = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => l.split(' ')) : [];
  events.sort((a, b) => (BigInt(a[2]) < BigInt(b[2]) ? -1 : 1));
  let open = null;
  for (const [what, pid] of events) {
    if (what === 'start') {
      assert.equal(open, null, `apply by ${pid} started while ${open} was still applying`);
      open = pid;
    } else {
      assert.equal(open, pid, `unexpected end by ${pid}`);
      open = null;
    }
  }
  assert.ok(events.length >= 2, 'no apply ran at all');
  // Whatever order they ran in, every file is one of the two versions and nothing is lost.
  for (let i = 0; i < 300; i++) assert.match(read(dir, `gen/f${i}.txt`), new RegExp(`^(agent )?${i}\\n$`));
});

// ================================================================ R3-M1 variants: attributes git applies from outside the repo

/** Edit two files in a turn with the given attribute setup, then undo and redo: bytes must be exact. */
async function attributesRoundTrip({ xdgRules, infoRules }) {
  const dir = makeRepo();
  const xdg = tmpDir('xdg-');
  if (xdgRules) write(xdg, 'git/attributes', xdgRules);
  if (infoRules) write(dir, '.git/info/attributes', infoRules);
  g(dir, 'config', 'filter.upper.clean', 'tr a-z A-Z');
  g(dir, 'config', 'filter.upper.smudge', 'cat');
  const crlf = 'line one\r\nline two $Id$\r\n';
  write(dir, 'win.txt', crlf);
  write(dir, 'doc.md', 'lower case $Id$\r\n');
  const saved = { XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, HOME: process.env.HOME };
  Object.assign(process.env, { XDG_CONFIG_HOME: xdg, HOME: xdg });
  try {
    turn(dir, 'edit both', () => {
      write(dir, 'win.txt', 'agent\r\n');
      write(dir, 'doc.md', 'agent md\r\n');
    });
    const u = await quiet(() => cmdUndo({ cwd: dir, yes: true }));
    assert.equal(u.code, 0, u.output);
    assert.equal(read(dir, 'win.txt'), crlf);
    assert.equal(read(dir, 'doc.md'), 'lower case $Id$\r\n');
    const r = await quiet(() => cmdRedo({ cwd: dir, yes: true }));
    assert.equal(r.code, 0, r.output);
    assert.equal(read(dir, 'win.txt'), 'agent\r\n');
    assert.equal(read(dir, 'doc.md'), 'agent md\r\n');
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

test('R4 / R3-M1: rules in $XDG_CONFIG_HOME/git/attributes (text=auto, a clean filter, ident) never change stored bytes', T, () =>
  attributesRoundTrip({ xdgRules: '* text=auto eol=lf\n*.txt filter=upper ident\n*.md filter=upper\n' }));

test('R4 / R3-M1: a clean filter and ident in .git/info/attributes never change stored bytes', T, () =>
  attributesRoundTrip({ infoRules: '* text=auto eol=lf\n*.md filter=upper ident\n*.txt filter=upper\n' }));

// ================================================================ sha256 repositories with a save mid-apply

test('R4 / R3-L1: sha256 repo: a save that lands mid-undo is rescued, and redo/undo are exact', T, async () => {
  const dir = tmpDir();
  if (spawnSync('git', ['init', '-q', '--object-format=sha256', '-b', 'main', dir]).status !== 0) return;
  write(dir, 'notes.txt', 'v1\n');
  for (let i = 0; i < 20; i++) write(dir, `gen0/k${i}.txt`, `k${i}\n`);
  turn(dir, 'edit', () => {
    write(dir, 'notes.txt', 'agent\n');
    for (let i = 0; i < 20; i++) write(dir, `gen/f${i}.txt`, `${i}\n`);
  });
  const st = stepper(6, (orig) => orig.writeFileSync(path.join(dir, 'notes.txt'), 'SAVED IN SHA256 REPO\n'));
  let r;
  try {
    r = await quiet(() => cmdUndo({ cwd: dir, yes: true }));
  } finally {
    st.restore();
  }
  assert.ok(st.hit);
  assert.equal(r.code, 0, r.output);
  const v = everyVersion(dir);
  assert.ok(v.get('notes.txt').has(blobSha(Buffer.from('SAVED IN SHA256 REPO\n'), 'sha256')), `save lost\n${r.output}`);
  assert.equal(read(dir, 'notes.txt'), 'v1\n');
  assert.equal(exists(dir, 'gen'), false);
});

// ================================================================ a folder made read-only while undo runs (non-root)

test('R4 / R3-L2: a folder chmod 555 at ANY step of the apply loses nothing, and redo is exact once it is writable', { ...T, skip: process.getuid?.() === 0 ? 'root ignores folder permissions' : T.skip }, async () => {
  const tpl = makeRepo();
  write(tpl, 'locked/a.txt', 'a1\n');
  write(tpl, 'locked/deep/b.txt', 'b1\n');
  write(tpl, 'open.txt', 'o1\n');
  g(tpl, 'add', '-A');
  g(tpl, 'commit', '-qm', 'b');
  turn(tpl, 'agent', () => {
    write(tpl, 'locked/a.txt', 'a2\n');
    write(tpl, 'open.txt', 'o2\n');
    write(tpl, 'locked/new.txt', 'n\n');
    fs.rmSync(path.join(tpl, 'locked/deep/b.txt'));
    for (let i = 0; i < 4; i++) write(tpl, `zz/f${i}.txt`, `${i}\n`);
  });
  const before = disk(tpl);
  let n = 1;
  for (; n < 200; n++) {
    const dir = copyRepo(tpl, tmpDir());
    const st = stepper(n, () => fs.chmodSync(path.join(dir, 'locked'), 0o555));
    let r;
    try {
      r = await quiet(() => cmdUndo({ cwd: dir, yes: true }));
    } catch (e) {
      r = { code: 'threw', output: e.message };
    } finally {
      st.restore();
      fs.chmodSync(path.join(dir, 'locked'), 0o755);
    }
    const label = `chmod 555 at step ${n}`;
    const l = await quiet(() => cmdList({ cwd: dir }));
    assert.equal(l.code, 0, `${label}: list\n${l.output}`);
    assertNothingLost(assert, dir, { 'pre-undo': before }, label);
    if (!st.hit) {
      assert.equal(r.code, 0, r.output);
      break;
    }
    if (!sameMap(disk(dir), before)) {
      const rr = await quiet(() => cmdRedo({ cwd: dir, yes: true }));
      assert.equal(rr.code, 0, `${label}: redo\n${rr.output}\nundo said:\n${r.output}`);
    }
    assert.ok(sameMap(disk(dir), before), `${label}: redo not exact`);
  }
  assert.ok(n > 10, `only ${n - 1} steps reached`);
});
