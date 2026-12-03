// Independent review, round 4: real file-system failures, not simulated ones.
// A full disk (bytes and inodes), a read-only folder (EROFS), and a folder on
// another file system (EXDEV: rename into .git fails, hard links fail) while
// undo/redo run. Needs root and permission to mount tmpfs (Linux); skipped
// elsewhere, including on CI runners.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeRepo, write, read, g, tmpDir, ROOT } from '../helpers.js';
import { openRepo } from '../../src/repo.js';
import { cmdUndo, cmdRedo, cmdList } from '../../src/commands.js';
import { turn, quiet } from './_util.js';
import {
  blobSha, disk, assertNothingLost, sameMap, copyRepo, MUTATORS, killScript, runKill, canMount, mount, umount,
} from './round4-harness.js';

const ok = canMount(tmpDir('probe-'));
const T = { timeout: 1800000, skip: ok ? false : 'needs root and tmpfs mounts (Linux)' };

/** Run `fn(mnt)` with a fresh tmpfs mounted on a new folder; always unmounted after. */
async function withTmpfs(opts, fn, at = tmpDir('mnt-')) {
  mount('-t', 'tmpfs', '-o', opts, 'tmpfs', at);
  try {
    return await fn(at);
  } finally {
    umount(at);
  }
}

/** Leave only `free` 4 KiB pages (mode 'bytes') or `free` inodes (mode 'inodes') on the file system of `fillDir`. */
function fill(fillDir, mode, free) {
  fs.mkdirSync(fillDir, { recursive: true });
  if (mode === 'bytes') {
    const st = fs.statfsSync(fillDir);
    const want = st.bavail * st.bsize - free * 4096;
    if (want > 0) {
      try {
        fs.writeFileSync(path.join(fillDir, 'filler'), Buffer.alloc(want));
      } catch {
        /* as full as it gets */
      }
    }
  } else {
    for (let k = 0; fs.statfsSync(fillDir).ffree > free; k++) {
      try {
        fs.writeFileSync(path.join(fillDir, `f${k}`), '');
      } catch {
        break;
      }
    }
  }
}

function repoIn(parent) {
  const dir = path.join(parent, 'repo');
  fs.mkdirSync(dir);
  g(dir, 'init', '-q', '-b', 'main');
  write(dir, 'notes.txt', 'v1\n');
  for (let i = 0; i < 30; i++) write(dir, `src/m${i}.js`, `// module ${i}\n${'x'.repeat(2000 + i)}\n`);
  fs.symlinkSync('notes.txt', path.join(dir, 'link'));
  g(dir, 'add', '-A');
  g(dir, 'commit', '-qm', 'base');
  turn(dir, 'agent', () => {
    for (let i = 0; i < 30; i++) write(dir, `src/m${i}.js`, `// agent ${i}\n${'y'.repeat(2000 + i)}\n`);
    for (let i = 0; i < 15; i++) write(dir, `new/n${i}.js`, `new ${i}\n`);
    fs.rmSync(path.join(dir, 'link'));
    write(dir, 'link/inside.txt', 'a folder now\n');
  });
  write(dir, 'notes.txt', 'USER EDIT AFTER THE TURN\n');
  g(dir, 'gc', '-q');
  return dir;
}

// ================================================================ full disk

for (const mode of ['bytes', 'inodes']) {
  test(`R4: undo on a full disk (${mode}), swept one ${mode === 'bytes' ? 'page' : 'inode'} at a time: nothing lost, then redo/undo exact`, T, async () => {
    await withTmpfs(mode === 'bytes' ? 'size=6m' : 'size=64m,nr_inodes=360', async (mnt) => {
      const tpl = repoIn(mnt);
      const before = disk(tpl);
      const probe = copyRepo(tpl, path.join(mnt, 'probe'));
      const r0 = await quiet(() => cmdUndo({ cwd: probe, yes: true }));
      assert.equal(r0.code, 0, r0.output);
      const target = disk(probe);
      fs.rmSync(probe, { recursive: true, force: true });
      const fillDir = path.join(mnt, 'fill');
      let free = 0;
      let refused = 0;
      for (; free < 300; free++) {
        const dir = copyRepo(tpl, path.join(mnt, 'w'));
        fill(fillDir, mode, free);
        let r;
        try {
          r = await quiet(() => cmdUndo({ cwd: dir, yes: true }));
        } catch (e) {
          r = { code: 'threw', output: e.stack };
        }
        fs.rmSync(fillDir, { recursive: true, force: true });
        const label = `${mode}: ${free} free`;
        const l = await quiet(() => cmdList({ cwd: dir }));
        assert.equal(l.code, 0, `${label}: list after freeing space\n${l.output}`);
        assert.equal(fs.existsSync(path.join(openRepo(dir).stateDir, 'trash')), false, `${label}: trash left`);
        assertNothingLost(assert, dir, { 'pre-undo': before, target }, label);
        g(dir, 'fsck', '--no-progress', '--no-dangling');
        const done = r.code === 0;
        if (!done) {
          refused++;
          // Every failure on a full disk so far happens before the work tree changes.
          assert.ok(sameMap(disk(dir), before), `${label}: a failed undo changed the work tree\n${r.output}`);
          // In-process, an early failure is thrown (the CLI prints it as "scratch-that: <message>", exit 1).
          assert.match(r.output, /Nothing changed|space|ENOSPC|could not allocate/i, `${label}: ${r.output}`);
        } else {
          assert.ok(sameMap(disk(dir), target), `${label}: undo said done but is not exact`);
          const rr = await quiet(() => cmdRedo({ cwd: dir, yes: true }));
          assert.equal(rr.code, 0, rr.output);
          assert.ok(sameMap(disk(dir), before), `${label}: redo not exact`);
        }
        fs.rmSync(dir, { recursive: true, force: true });
        if (done) break;
      }
      assert.ok(refused > 10 && free < 300, `sweep did not reach success (${free}, ${refused})`);
    });
  });
}

// ================================================================ a folder on another file system (EXDEV)

/** A repo whose `vol/` folder is a separate tmpfs: renames into .git and hard links from .git fail with EXDEV. */
async function withVolRepo(volOpts, fn) {
  const dir = makeRepo();
  const vol = path.join(dir, 'vol');
  fs.mkdirSync(vol);
  return withTmpfs(volOpts, async () => {
    write(dir, 'vol/a.txt', 'a1\n');
    write(dir, 'vol/sub/b.txt', 'b1\n');
    write(dir, 'vol/big.bin', Buffer.alloc(200 * 1024, 1));
    fs.symlinkSync('a.txt', path.join(vol, 'ln'));
    write(dir, 'top.txt', 't1\n');
    g(dir, 'add', '-A');
    g(dir, 'commit', '-qm', 'base');
    turn(dir, 'agent edits vol', () => {
      write(dir, 'vol/a.txt', 'a2\n');
      fs.rmSync(path.join(vol, 'sub/b.txt'));
      write(dir, 'vol/new.txt', 'n\n');
      write(dir, 'vol/big.bin', Buffer.alloc(100 * 1024, 2));
      fs.rmSync(path.join(vol, 'ln'));
      fs.symlinkSync('new.txt', path.join(vol, 'ln'));
      write(dir, 'top.txt', 't2\n');
    });
    return fn(dir, vol);
  }, vol);
}

test('R4: undo/redo across a mounted folder (EXDEV): exact, nothing parked left behind', T, async () => {
  await withVolRepo('size=8m', async (dir, vol) => {
    const after = disk(dir);
    const u = await quiet(() => cmdUndo({ cwd: dir, yes: true }));
    assert.equal(u.code, 0, u.output);
    assert.equal(read(dir, 'vol/a.txt'), 'a1\n');
    assert.equal(fs.readlinkSync(path.join(vol, 'ln')), 'a.txt');
    assert.deepEqual(fs.readdirSync(vol).filter((f) => f.includes('scratch-that')), [], 'files parked next to the originals were left');
    const r = await quiet(() => cmdRedo({ cwd: dir, yes: true }));
    assert.equal(r.code, 0, r.output);
    assert.ok(sameMap(disk(dir), after), 'redo not exact');
  });
});

test('R4: EXDEV folder, an editor save (atomic) at every step of the apply: nothing lost, nothing parked left', T, async () => {
  await withVolRepo('size=8m', async (dir) => {
    const template = copyRepo(dir, tmpDir());
    // the copy's vol/ is an ordinary folder: use the mounted original as the work dir each time
    const before = disk(dir);
    let n = 1;
    for (; n < 300; n++) {
      // reset the mounted repo to the template
      fs.rmSync(path.join(dir, '.git'), { recursive: true, force: true });
      for (const e of fs.readdirSync(dir)) if (e !== 'vol') fs.rmSync(path.join(dir, e), { recursive: true, force: true });
      for (const e of fs.readdirSync(path.join(dir, 'vol'))) fs.rmSync(path.join(dir, 'vol', e), { recursive: true, force: true });
      fs.cpSync(template, dir, { recursive: true, verbatimSymlinks: true });
      const saves = new Map();
      const orig = {};
      let count = 0;
      let started = false;
      let hit = false;
      for (const name of MUTATORS) {
        orig[name] = fs[name];
        fs[name] = function (...args) {
          if (name === 'openSync' && !/[wa+]/.test(String(args[1] ?? 'r'))) return orig[name].apply(this, args);
          if (!started && name === 'mkdirSync' && String(args[0]).includes(`${path.sep}trash${path.sep}`)) started = true;
          if (started && !hit && ++count === n) {
            hit = true;
            for (const rel of ['vol/a.txt', 'vol/sub/b.txt', 'vol/new.txt', 'vol/big.bin']) {
              const text = `SAVED ${rel} at ${n}\n`;
              try {
                orig.writeFileSync(path.join(dir, `${rel}.tmp`), text);
                orig.renameSync(path.join(dir, `${rel}.tmp`), path.join(dir, rel));
                saves.set(rel, `f${blobSha(Buffer.from(text))}`);
              } catch {
                /* folder not there */
              }
            }
          }
          return orig[name].apply(this, args);
        };
      }
      let r;
      try {
        r = await quiet(() => cmdUndo({ cwd: dir, yes: true }));
      } catch (e) {
        r = { code: 'threw', output: e.stack };
      } finally {
        Object.assign(fs, orig);
      }
      if (!hit) break;
      const label = `EXDEV save at step ${n}`;
      assert.notEqual(r.code, 'threw', `${label}: ${r.output}`);
      const l = await quiet(() => cmdList({ cwd: dir }));
      assert.equal(l.code, 0, l.output);
      assertNothingLost(assert, dir, { 'pre-undo': before, saved: saves }, label);
      const parked = [];
      const walk = (p) => {
        for (const e of fs.readdirSync(p, { withFileTypes: true })) {
          if (e.name.includes('.scratch-that-')) parked.push(e.name);
          if (e.isDirectory() && e.name !== '.git') walk(path.join(p, e.name));
        }
      };
      walk(dir);
      assert.deepEqual(parked, [], `${label}: parked files left in the work tree`);
    }
    assert.ok(n > 15, `only ${n - 1} steps reached`);
  });
});

test('R4: EXDEV folder, undo killed at every step: the next command saves what was parked, redo exact', T, async () => {
  await withVolRepo('size=8m', async (dir) => {
    const template = copyRepo(dir, tmpDir());
    const before = disk(dir);
    const script = path.join(tmpDir(), 'kill.mjs');
    fs.writeFileSync(script, killScript(ROOT));
    let n = 1;
    for (; n < 300; n++) {
      fs.rmSync(path.join(dir, '.git'), { recursive: true, force: true });
      for (const e of fs.readdirSync(dir)) if (e !== 'vol') fs.rmSync(path.join(dir, e), { recursive: true, force: true });
      for (const e of fs.readdirSync(path.join(dir, 'vol'))) fs.rmSync(path.join(dir, 'vol', e), { recursive: true, force: true });
      fs.cpSync(template, dir, { recursive: true, verbatimSymlinks: true });
      const res = runKill(script, dir, n, 'undo', `${path.sep}trash${path.sep}`);
      const label = `EXDEV kill at ${n}`;
      const l = await quiet(() => cmdList({ cwd: dir }));
      assert.equal(l.code, 0, `${label}: ${l.output}`);
      assertNothingLost(assert, dir, { 'pre-undo': before }, label);
      const r = await quiet(() => cmdRedo({ cwd: dir, yes: true }));
      assert.equal(r.code, 0, `${label}: redo\n${r.output}`);
      assert.ok(sameMap(disk(dir), before), `${label}: redo not exact: ${JSON.stringify([...disk(dir)].filter(([k, v]) => before.get(k) !== v))}`);
      if (res !== 'killed') break;
    }
    assert.ok(n > 15, `only ${n - 1} kill points reached`);
  });
});

test('R4: EXDEV folder that is full: copying a file in fails half way, nothing lost, redo exact after freeing space', T, async () => {
  await withVolRepo('size=1m', async (dir, vol) => {
    const before = disk(dir);
    // Make the restored big.bin (200 KiB) not fit: fill vol/ to ~120 KiB free.
    fill(path.join(vol, '.fill'), 'bytes', 30);
    fs.writeFileSync(path.join(dir, '.git', 'info', 'exclude'), '/vol/.fill/\n');
    let u;
    try {
      u = await quiet(() => cmdUndo({ cwd: dir, yes: true }));
    } catch (e) {
      u = { code: 'threw', output: e.message };
    }
    const label = 'full EXDEV folder';
    assert.notEqual(u.code, 0, `${label}: undo should not succeed\n${u.output}`);
    fs.rmSync(path.join(vol, '.fill'), { recursive: true, force: true });
    const l = await quiet(() => cmdList({ cwd: dir }));
    assert.equal(l.code, 0, l.output);
    assertNothingLost(assert, dir, { 'pre-undo': before }, label);
    const r = await quiet(() => cmdRedo({ cwd: dir, yes: true }));
    assert.ok(r.code === 0 || /Nothing to redo/.test(r.output), `${label}: redo\n${r.output}`);
    assert.ok(sameMap(disk(dir), before), `${label}: not back to the state before\n${u.output}\n${r.output}`);
  });
});

// ================================================================ read-only folders (EROFS)

test('R4: a read-only folder (EROFS, even for root) is refused up front; made read-only DURING the apply loses nothing', T, async () => {
  const tpl = makeRepo();
  write(tpl, 'ro/a.txt', 'a1\n');
  write(tpl, 'ro/deep/b.txt', 'b1\n');
  write(tpl, 'rw.txt', 'r1\n');
  g(tpl, 'add', '-A');
  g(tpl, 'commit', '-qm', 'b');
  turn(tpl, 'agent', () => {
    write(tpl, 'ro/a.txt', 'a2\n');
    write(tpl, 'rw.txt', 'r2\n');
    write(tpl, 'ro/new/c.txt', 'c\n');
    fs.rmSync(path.join(tpl, 'ro/deep/b.txt'));
    for (let i = 0; i < 5; i++) write(tpl, `zz/f${i}.txt`, `${i}\n`);
  });
  const before = disk(tpl);

  // 1. Read-only before the command: refused, nothing changed.
  {
    const dir = copyRepo(tpl, tmpDir());
    const ro = path.join(dir, 'ro');
    mount('--bind', ro, ro);
    mount('-o', 'remount,bind,ro', ro);
    try {
      const u = await quiet(() => cmdUndo({ cwd: dir, yes: true }));
      assert.equal(u.code, 1, u.output);
      assert.match(u.output, /ro is a folder you can't write to/);
      assert.ok(sameMap(disk(dir), before), 'refused undo changed files');
    } finally {
      umount(ro);
    }
  }

  // 2. Made read-only at each step of the apply.
  let n = 1;
  for (; n < 200; n++) {
    const dir = copyRepo(tpl, tmpDir());
    const ro = path.join(dir, 'ro');
    mount('--bind', ro, ro);
    let hit = false;
    const orig = {};
    let count = 0;
    let started = false;
    for (const name of MUTATORS) {
      orig[name] = fs[name];
      fs[name] = function (...args) {
        if (name === 'openSync' && !/[wa+]/.test(String(args[1] ?? 'r'))) return orig[name].apply(this, args);
        if (!started && name === 'mkdirSync' && String(args[0]).includes(`${path.sep}trash${path.sep}`)) started = true;
        if (started && !hit && ++count === n) {
          hit = true;
          mount('-o', 'remount,bind,ro', ro);
        }
        return orig[name].apply(this, args);
      };
    }
    let r;
    try {
      r = await quiet(() => cmdUndo({ cwd: dir, yes: true }));
    } catch (e) {
      r = { code: 'threw', output: e.message };
    } finally {
      Object.assign(fs, orig);
      umount(ro);
    }
    const label = `read-only at step ${n}`;
    const l = await quiet(() => cmdList({ cwd: dir }));
    assert.equal(l.code, 0, `${label}: list\n${l.output}`);
    assert.equal(fs.existsSync(path.join(dir, '.git', 'scratch-that', 'trash')), false, `${label}: trash left`);
    assertNothingLost(assert, dir, { 'pre-undo': before }, label);
    if (!hit) {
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
