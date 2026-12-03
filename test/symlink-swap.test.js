// R4-L1: another program swaps a folder for a symlink to a folder OUTSIDE the
// repo while undo runs. Undo must never move, write or delete anything
// outside the work tree, and must not lose a file.
//
// How: every fs call that changes something is counted from the moment the
// apply step starts. Run N swaps the folder right before call N (so also
// between the apply's check of a folder and the rename or link that follows
// it), for every N until a run gets through without reaching N.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeRepo, write, g, tmpDir } from './helpers.js';
import { cmdUndo, cmdRedo } from '../src/commands.js';
import { turn, quiet } from './review/_util.js';
import { disk, sameMap, assertNothingLost, copyRepo, MUTATORS } from './review/round4-harness.js';

const T = { timeout: 1800000, skip: process.platform === 'win32' };

function fixture() {
  const dir = makeRepo();
  for (let i = 0; i < 3; i++) write(dir, `data/f${i}.txt`, `in ${i}\n`);
  write(dir, 'data/gone.txt', 'the agent deletes this\n');
  write(dir, 'data/sub/deep.txt', 'deep\n');
  g(dir, 'add', '-A');
  g(dir, 'commit', '-qm', 'base');
  turn(dir, 'agent', () => {
    for (let i = 0; i < 3; i++) write(dir, `data/f${i}.txt`, `agent ${i}\n`);
    fs.rmSync(`${dir}/data/gone.txt`);
    write(dir, 'data/new.txt', 'agent made this\n');
    write(dir, 'data/sub/deep.txt', 'agent deep\n');
    write(dir, 'data/sub/new-deep.txt', 'agent made this too\n');
  });
  return dir;
}

/** An outside folder holding files with the same names as the repo's folder. */
function outsideFolder() {
  const o = tmpDir('outside-');
  for (const rel of ['f0.txt', 'f1.txt', 'f2.txt', 'gone.txt', 'new.txt', 'sub/deep.txt', 'sub/new-deep.txt', 'deep.txt', 'new-deep.txt']) {
    write(o, rel, `OUTSIDE ${rel}\n`);
  }
  return o;
}

/** Wrap fs's mutating calls; from the apply's trash mkdir on, run `onStep` before call n. */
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

for (const folder of ['data', 'data/sub']) {
  test(`R4-L1: ${folder}/ swapped for a symlink to an outside folder at every step of the undo: nothing outside is touched, nothing lost`, T, async () => {
    const template = fixture();
    const before = disk(template);
    let n = 1;
    for (; n < 500; n++) {
      const dir = copyRepo(template, tmpDir());
      const outside = outsideFolder();
      const outsideBefore = disk(outside);
      const st = stepper(n, (orig) => {
        try {
          orig.renameSync(path.join(dir, folder), path.join(dir, `${folder}.moved-by-tool`));
          orig.symlinkSync(outside, path.join(dir, folder));
        } catch {
          /* the folder isn't there at this step */
        }
      });
      let r;
      try {
        r = await quiet(() => cmdUndo({ cwd: dir, yes: true }));
      } finally {
        st.restore();
      }
      const label = `${folder}, step ${n}`;
      assert.ok(sameMap(disk(outside), outsideBefore), `${label}: undo changed files outside the work tree\n${r.output}`);
      assertNothingLost(assert, dir, { 'pre-undo': before }, label);
      if (!st.hit) {
        assert.equal(r.code, 0, r.output);
        break;
      }
      // Redo must not go through the link either.
      await quiet(() => cmdRedo({ cwd: dir, yes: true }));
      assert.ok(sameMap(disk(outside), outsideBefore), `${label}: redo changed files outside the work tree`);
    }
    assert.ok(n > 15, `only ${n - 1} steps reached`);
  });
}

test('R4-L1: a folder replaced by a symlink to an outside folder right after it was checked: the write lands in the real folder', T, async () => {
  const dir = fixture();
  const outside = outsideFolder();
  const outsideBefore = disk(outside);
  // Swap data/ the moment undo links its first new file in there.
  const orig = fs.linkSync;
  let fired = false;
  fs.linkSync = function (src, dest) {
    if (!fired && !path.isAbsolute(String(dest)) && String(src).includes(`${path.sep}stage${path.sep}`)) {
      fired = true;
      fs.renameSync(path.join(dir, 'data'), path.join(dir, 'data.moved-by-tool'));
      fs.symlinkSync(outside, path.join(dir, 'data'));
    }
    return orig.call(this, src, dest);
  };
  let r;
  try {
    r = await quiet(() => cmdUndo({ cwd: dir, yes: true }));
  } finally {
    fs.linkSync = orig;
  }
  assert.ok(fired, 'the swap never happened');
  assert.ok(sameMap(disk(outside), outsideBefore), `undo wrote outside the work tree\n${r.output}`);
  // The file linked at that moment went into the folder that was checked.
  assert.equal(fs.readFileSync(path.join(dir, 'data.moved-by-tool', 'f0.txt'), 'utf8'), 'in 0\n');
  assert.match(r.output, /data is no longer the folder it was/);
  assert.equal(r.code, 1);
});
