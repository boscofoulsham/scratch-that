// Round-6 independent review tests (scratch-that, commit d39cf82).
// Focus: the R5-L1 fix. With .git on another file system (EXDEV), a file
// undo has to move is parked beside the original; if its bytes aren't in the
// safety checkpoint it is now stored in git at once (Apply.keep/store) and
// deleted at the end only if it still holds those bytes (saveRescued).
// The round-4/5 sweeps (saves, kills, symlink swaps) are rerun here with
// EXDEV forced, which is the only way the new code runs.
// Oracles: nothing outside the work tree changes (files, empty folders,
// modes, inodes), and every version of every file's bytes is still on disk
// somewhere or in a checkpoint; versions only on disk as a hidden parked
// file are counted separately.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { makeRepo, write, g, tmpDir, ROOT } from '../helpers.js';
import { cmdUndo, cmdRedo, cmdList } from '../../src/commands.js';
import { openRepo, listCheckpoints } from '../../src/repo.js';
import { turn, quiet } from './_util.js';
import { blobSha, copyRepo, MUTATORS } from './round4-harness.js';

const T = { timeout: 3600000, skip: process.platform === 'win32' };
const EXDEV = () => Object.assign(new Error('EXDEV: simulated'), { code: 'EXDEV' });
const inTrash = (p) => path.isAbsolute(p) && p.includes(`${path.sep}trash${path.sep}`);

/** .git on another file system: renames into the trash and links out of it fail with EXDEV. */
function forceExdev() {
  const rn = fs.renameSync;
  const ln = fs.linkSync;
  fs.renameSync = function (from, to) {
    if (inTrash(String(to)) && !path.isAbsolute(String(from))) throw EXDEV();
    return rn.call(this, from, to);
  };
  fs.linkSync = function (from, to) {
    if (inTrash(String(from))) throw EXDEV();
    return ln.call(this, from, to);
  };
  return () => {
    fs.renameSync = rn;
    fs.linkSync = ln;
  };
}

/** Run `events[k](orig)` at mutating fs call number k (counted from the trash mkdir). */
function stepper(events) {
  const orig = {};
  const st = { count: 0, hits: 0, started: false };
  for (const name of MUTATORS) {
    orig[name] = fs[name];
    fs[name] = function (...args) {
      if (name === 'openSync' && !/[wa+]/.test(String(args[1] ?? 'r'))) return orig[name].apply(this, args);
      if (!st.started && name === 'mkdirSync' && String(args[0]).includes(`${path.sep}trash${path.sep}`)) st.started = true;
      if (st.started) {
        const ev = events.get(++st.count);
        if (ev) {
          st.hits++;
          ev(orig);
        }
      }
      return orig[name].apply(this, args);
    };
  }
  st.restore = () => Object.assign(fs, orig);
  return st;
}

/** Everything under `dir`, folders (also empty ones) included, with modes and inodes. */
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
const same = (a, b) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());

/** Blob ids: every file/symlink on disk (not .git), split visible / hidden-parked, and every blob in every checkpoint. */
function versions(dir) {
  const v = { visible: new Set(), parked: new Set(), cp: new Set(), parkedFiles: [] };
  const walk = (rel) => {
    for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
      if (e.name === '.git') continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      const abs = path.join(dir, r);
      const st = fs.lstatSync(abs);
      if (st.isDirectory()) {
        walk(r);
        continue;
      }
      const sha = blobSha(st.isSymbolicLink() ? fs.readlinkSync(abs, { encoding: 'buffer' }) : fs.readFileSync(abs));
      if (e.name.includes('.scratch-that-')) {
        v.parked.add(sha);
        v.parkedFiles.push(r);
      } else v.visible.add(sha);
    }
  };
  walk('');
  for (const cp of listCheckpoints(openRepo(dir))) {
    for (const rec of g(dir, 'ls-tree', '-r', '-z', cp.tree).split('\0')) if (rec) v.cp.add(rec.split(' ')[2].split('\t')[0]);
  }
  return v;
}

/** Assert each content in `texts` is in a checkpoint or visible on disk (lost / hidden-only reported apart). */
function checkKept(dir, texts, label) {
  const v = versions(dir);
  for (const t of texts) {
    const sha = blobSha(Buffer.from(t));
    const where = v.cp.has(sha) ? 'cp' : v.visible.has(sha) ? 'visible' : v.parked.has(sha) ? 'parked-only' : 'LOST';
    assert.notEqual(where, 'LOST', `${label}: ${JSON.stringify(t)} is lost`);
    assert.notEqual(where, 'parked-only', `${label}: ${JSON.stringify(t)} is only in a hidden parked file (${v.parkedFiles.join(', ')}), in no checkpoint`);
  }
  return v;
}

function outsideFolder() {
  const o = tmpDir('outside6-');
  for (const rel of ['a.txt', 'b.txt', 'made.txt', 'thing', 'inner/x.txt']) write(o, rel, `OUTSIDE ${rel}\n`);
  for (const d of ['agentdir', 'agentdir/deeper', 'emptyme']) fs.mkdirSync(path.join(o, d), { recursive: true });
  return o;
}
function outsideDirs() {
  const o = tmpDir('outside6d-');
  for (const d of ['thing', 'inner', 'agentdir/deeper', 'made.txt', 'emptyme']) fs.mkdirSync(path.join(o, d), { recursive: true });
  return o;
}

function fixture() {
  const dir = makeRepo();
  write(dir, 'w/a.txt', 'a1\n');
  write(dir, 'w/b.txt', 'b1\n');
  write(dir, 'w/thing', 'thing is a file\n');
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
    fs.mkdirSync(path.join(dir, 'w/thing/emptysub'));
  });
  return dir;
}

function allTexts(dir) {
  const out = [];
  const walk = (rel) => {
    for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
      if (e.name === '.git') continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(r);
      else if (e.isFile()) out.push(fs.readFileSync(path.join(dir, r), 'utf8'));
    }
  };
  walk('');
  return out;
}

// ------------------------------------------------ EXDEV + saves + swap sweeps

const SWEEPS = [
  ...['outside', 'outside-dirs', 'relative-inside', 'moved'].flatMap((how) => [0, 2].map((gap) => ['undo', how, gap, true])),
  ['redo', 'outside-dirs', 2, true],
  ['redo', 'moved', 0, true],
  ...['outside', 'outside-dirs', 'relative-inside', 'moved'].map((how) => ['undo', how, 0, false]),
  ['redo', 'outside-dirs', 0, false],
];

// Any version missing from both the disk and the checkpoints fails the
// sweep. (Before the R6-M1 fix, steps where a folder and a path under it
// were both kept, e.g. "w/made.txt, w", were counted here instead.)

for (const [op, how, gap, exdev] of SWEEPS) {
  test(`R6: ${exdev ? 'EXDEV' : 'same file system'}, an editor save at step N and w/ ${how === 'moved' ? 'moved' : `swapped for a symlink (${how})`} at N+${gap} of ${op}: nothing outside changes, every save in a checkpoint`, T, async () => {
    const template = fixture();
    let start = template;
    if (op === 'redo') {
      start = copyRepo(template, tmpDir());
      const un = forceExdev();
      try {
        assert.equal((await quiet(() => cmdUndo({ cwd: start, yes: true }))).code, 0);
      } finally {
        un();
      }
    }
    const preOp = allTexts(start);
    let n = 1;
    let parkedLeft = 0;
    for (; n < 600; n++) {
      const dir = copyRepo(start, tmpDir());
      const outside = how === 'outside' ? outsideFolder() : how === 'outside-dirs' ? outsideDirs() : null;
      const target = how === 'moved' ? null : outside || path.join(dir, 'keep');
      const targetBefore = target && fullTree(target);
      const saves = [];
      const w = path.join(dir, 'w');
      const events = new Map();
      events.set(n, (orig) => {
        for (const name of ['a.txt', 'b.txt', 'made.txt']) {
          const abs = path.join(w, name);
          try {
            if (!fs.lstatSync(abs).isFile()) continue;
          } catch {
            continue;
          }
          const text = `SAVE ${name} at ${n}\n`;
          orig.writeFileSync(`${abs}.tmp`, text);
          orig.renameSync(`${abs}.tmp`, abs);
          saves.push(text);
        }
      });
      const swap = (orig) => {
        try {
          orig.renameSync(w, path.join(dir, 'w.moved'));
          if (how !== 'moved') orig.symlinkSync(outside || 'keep', w);
        } catch {
          /* w/ isn't there at this step */
        }
      };
      if (gap === 0) {
        const save = events.get(n);
        events.set(n, (orig) => (save(orig), swap(orig)));
      } else events.set(n + gap, swap);
      const un = exdev ? forceExdev() : () => {};
      const st = stepper(events);
      let r;
      try {
        r = await quiet(() => (op === 'undo' ? cmdUndo : cmdRedo)({ cwd: dir, yes: true }));
      } catch (e) {
        r = { code: 'threw', output: e.stack };
      } finally {
        st.restore();
        un();
      }
      const label = `${op}/${how}/gap ${gap}, step ${n}`;
      if (target) assert.ok(same(fullTree(target), targetBefore), `${label}: changed something through the link\n${r.output}`);
      if (st.hits === 0) {
        assert.equal(r.code, 0, r.output);
        break;
      }
      assert.notEqual(r.code, 'threw', `${label}: threw\n${r.output}`);
      await quiet(() => cmdList({ cwd: dir }));
      if (target) assert.ok(same(fullTree(target), targetBefore), `${label}: the clean-up changed something through the link`);
      const v = checkKept(dir, [...preOp, ...saves], label);
      parkedLeft += v.parkedFiles.length;
    }
    assert.ok(n > 15, `only ${n - 1} steps reached`);
    console.log(`# ${exdev ? 'EXDEV' : 'same-fs'} ${op}/${how}/gap ${gap}: ${n - 1} steps, parked files left: ${parkedLeft}`);
  });
}

// ------------------------------------------------ EXDEV + save + kill sweep

function exdevKillScript() {
  const href = JSON.stringify(new URL(`file://${path.join(ROOT, 'src', 'commands.js')}`).href);
  return `import fs from 'node:fs';
import path from 'node:path';
import { cmdUndo } from ${href};
const [dir, n, killAfter] = process.argv.slice(2).map((x, i) => (i ? Number(x) : x));
const inTrash = (p) => path.isAbsolute(p) && p.includes(path.sep + 'trash' + path.sep);
const EX = () => Object.assign(new Error('EXDEV'), { code: 'EXDEV' });
const rn = fs.renameSync, ln = fs.linkSync;
fs.renameSync = function (f, t) { if (inTrash(String(t)) && !path.isAbsolute(String(f))) throw EX(); return rn.call(this, f, t); };
fs.linkSync = function (f, t) { if (inTrash(String(f))) throw EX(); return ln.call(this, f, t); };
const MUT = ${JSON.stringify(MUTATORS)};
const orig = {};
let count = 0, started = false;
for (const name of MUT) {
  orig[name] = fs[name];
  fs[name] = function (...a) {
    if (name === 'openSync' && !/[wa+]/.test(String(a[1] ?? 'r'))) return orig[name].apply(this, a);
    if (!started && name === 'mkdirSync' && String(a[0]).includes(path.sep + 'trash' + path.sep)) started = true;
    if (started) {
      ++count;
      if (count === n) for (const name of ['a.txt', 'b.txt', 'made.txt']) {
        const abs = path.join(dir, 'w', name);
        try { if (!fs.lstatSync(abs).isFile()) continue; } catch { continue; }
        const text = 'SAVE ' + name + ' at ' + n + '\\n';
        orig.writeFileSync(abs + '.tmp', text);
        orig.renameSync(abs + '.tmp', abs);
        orig.appendFileSync(dir + '.saves', text + '\\0');
      }
      if (count === n + killAfter) process.kill(process.pid, 'SIGKILL');
    }
    return orig[name].apply(this, a);
  };
}
process.stdout.write = process.stderr.write = () => true;
process.exitCode = await cmdUndo({ cwd: dir, yes: true });
`;
}

for (const moveAfterKill of [false, true]) {
  test(`R6: EXDEV, a save at step N and undo killed 1-3 steps later${moveAfterKill ? ', w/ then moved before the next command' : ''}: every save kept`, T, async () => {
    const template = fixture();
    const preOp = allTexts(template);
    const script = path.join(tmpDir('k6-'), 'kill.mjs');
    fs.writeFileSync(script, exdevKillScript());
    let n = 1;
    let parkedOnly = 0;
    const parkedOnlyAt = [];
    for (; n < 600; n++) {
      let killedAny = false;
      for (const k of [1, 3]) {
        const dir = copyRepo(template, tmpDir());
        const r = spawnSync(process.execPath, [script, dir, String(n), String(k)], { encoding: 'utf8' });
        if (r.signal !== 'SIGKILL') continue;
        killedAny = true;
        if (moveAfterKill && fs.existsSync(path.join(dir, 'w'))) fs.renameSync(path.join(dir, 'w'), path.join(dir, 'w.moved'));
        await quiet(() => cmdList({ cwd: dir }));
        const v = versions(dir);
        const label = `kill at ${n}+${k}`;
        let saveTexts = [];
        try {
          saveTexts = fs.readFileSync(`${dir}.saves`, 'utf8').split('\0').filter(Boolean);
        } catch {
          /* no save made */
        }
        for (const t of [...preOp, ...saveTexts]) {
          const sha = blobSha(Buffer.from(t));
          assert.ok(v.cp.has(sha) || v.visible.has(sha) || v.parked.has(sha), `${label}: ${JSON.stringify(t)} lost`);
          if (!v.cp.has(sha) && !v.visible.has(sha)) {
            parkedOnly++;
            parkedOnlyAt.push(`${label}: ${JSON.stringify(t)} only in ${v.parkedFiles.join(',')}`);
          }
        }
      }
      if (!killedAny) break;
    }
    assert.ok(n > 15, `only ${n - 1} steps reached`);
    console.log(`# kill sweep${moveAfterKill ? ' + move' : ''}: ${n - 1} steps; saves only in a hidden parked file, in no checkpoint: ${parkedOnly}`);
    if (!moveAfterKill) assert.equal(parkedOnly, 0, parkedOnlyAt.join('\n'));
  });
}

// ------------------------------------------------ targeted (one per changed line)

/** Undo with EXDEV forced; `onPark(name)` runs just before a work tree file `name` is parked; `after(dir)` after it was. */
async function parkUndo(dir, { beforeMove, afterPark, extra = () => () => {} }) {
  const rn = fs.renameSync;
  const ln = fs.linkSync;
  fs.renameSync = function (from, to) {
    const f = String(from);
    const t = String(to);
    if (inTrash(t) && !path.isAbsolute(f)) {
      beforeMove?.(f, rn);
      throw EXDEV();
    }
    const r = rn.call(this, from, to);
    if (/^\..*\.scratch-that-/.test(t)) afterPark?.(f, t, rn);
    return r;
  };
  fs.linkSync = function (from, to) {
    if (inTrash(String(from))) throw EXDEV();
    return ln.call(this, from, to);
  };
  const undoExtra = extra();
  try {
    return await quiet(() => cmdUndo({ cwd: dir, yes: true }));
  } catch (e) {
    return { code: 'threw', output: `${e.message}` };
  } finally {
    fs.renameSync = rn;
    fs.linkSync = ln;
    undoExtra();
  }
}

function lsTreeAll(dir, rel) {
  const out = [];
  for (const cp of listCheckpoints(openRepo(dir))) {
    const line = g(dir, 'ls-tree', cp.tree, '--', rel).trim();
    if (line) out.push(line);
  }
  return out;
}

const swapTo = (dir, outside, rn) => {
  rn(path.join(dir, 'w'), path.join(dir, 'w.moved'));
  fs.symlinkSync(outside, path.join(dir, 'w'));
};

test('R6: EXDEV, a symlink retargeted just before it is parked, then w/ swapped: kept as a symlink (mode 120000) with the new target', T, async () => {
  const dir = makeRepo();
  write(dir, 'w/a.txt', 'a\n');
  fs.symlinkSync('a.txt', path.join(dir, 'w/ln'));
  g(dir, 'add', '-A');
  g(dir, 'commit', '-qm', 'base');
  turn(dir, 'agent', () => {
    fs.rmSync(path.join(dir, 'w/ln'));
    fs.symlinkSync('agent-target', path.join(dir, 'w/ln'));
  });
  const outside = outsideFolder();
  const before = fullTree(outside);
  let done = false;
  await parkUndo(dir, {
    beforeMove: (f) => {
      if (f === 'ln' && !done) {
        fs.rmSync('ln');
        fs.symlinkSync('USER-TARGET', 'ln');
      }
    },
    afterPark: (f, t, rn) => {
      if (f === 'ln' && !done) {
        done = true;
        swapTo(dir, outside, rn);
      }
    },
  });
  assert.ok(done, 'the scenario did not happen');
  assert.ok(same(fullTree(outside), before));
  const sha = blobSha(Buffer.from('USER-TARGET'));
  const lines = lsTreeAll(dir, 'w/ln');
  assert.ok(lines.some((l) => l.startsWith(`120000 blob ${sha}`)), lines.join('\n'));
});

test('R6: EXDEV, an executable save just before it is parked, then w/ swapped: kept with mode 100755 and its exact bytes', T, async () => {
  const dir = fixture();
  const outside = outsideFolder();
  let done = false;
  const text = '#!/bin/sh\necho user\r\n';
  await parkUndo(dir, {
    beforeMove: (f) => {
      if (f === 'a.txt' && !done) {
        fs.writeFileSync('a.txt', text);
        fs.chmodSync('a.txt', 0o755);
      }
    },
    afterPark: (f, t, rn) => {
      if (f === 'a.txt' && !done) {
        done = true;
        swapTo(dir, outside, rn);
      }
    },
  });
  assert.ok(done);
  const lines = lsTreeAll(dir, 'w/a.txt');
  assert.ok(lines.some((l) => l.startsWith(`100755 blob ${blobSha(Buffer.from(text))}`)), lines.join('\n'));
});

test('R6: EXDEV with core.autocrlf, eol=crlf and a clean filter: a parked save is stored byte for byte', T, async () => {
  const dir = fixture();
  g(dir, 'config', 'core.autocrlf', 'true');
  g(dir, 'config', 'filter.up.clean', 'tr a-z A-Z');
  fs.writeFileSync(path.join(dir, '.git/info/attributes'), '*.txt text eol=crlf filter=up ident\n');
  const outside = outsideFolder();
  let done = false;
  const text = 'mixed\r\nlines\n$Id$\n';
  await parkUndo(dir, {
    beforeMove: (f) => {
      if (f === 'a.txt' && !done) fs.writeFileSync('a.txt', text);
    },
    afterPark: (f, t, rn) => {
      if (f === 'a.txt' && !done) {
        done = true;
        swapTo(dir, outside, rn);
      }
    },
  });
  assert.ok(done);
  const lines = lsTreeAll(dir, 'w/a.txt');
  assert.ok(lines.some((l) => l.includes(` ${blobSha(Buffer.from(text))}\t`)), lines.join('\n'));
});

// A write to the parked file after the first check in saveRescued and before
// the final delete (here: while the rescued checkpoint is being made).
for (const late of [false, true]) {
  test(`R6${late ? '-L1' : ''}: EXDEV, the parked file is written to while the rescued checkpoint is made${late ? ' (after an earlier later write)' : ''}: that write is not deleted`, T, async () => {
    const dir = fixture();
    const w = path.join(dir, 'w');
    let phase = 0;
    const realRm = fs.rmSync;
    const realLink = fs.linkSync;
    const parkedName = () => fs.readdirSync(w).find((x) => x.startsWith('.a.txt.scratch-that-'));
    const r = await parkUndo(dir, {
      beforeMove: (f) => {
        if (f === 'a.txt' && phase === 0) {
          phase = 1;
          fs.writeFileSync('a.txt', 'USER SAVE\n');
        }
      },
      afterPark: (f) => {
        if (f === 'a.txt' && phase === 1) phase = 2;
      },
      extra: () => {
        const ln = fs.linkSync;
        const cp = fs.copyFileSync;
        const later = (to) => {
          if (late && phase === 2 && String(to) === 'b.txt') {
            phase = 3;
            fs.writeFileSync(path.join(w, parkedName()), 'LATER WRITE\n');
          }
        };
        fs.linkSync = function (from, to) {
          later(to);
          return ln.call(this, from, to);
        };
        fs.copyFileSync = function (from, to, m) {
          later(to);
          return cp.call(this, from, to, m);
        };
        fs.rmSync = function (p, o) {
          if (String(p).includes('rescue-index.') && !String(p).endsWith('.lock') && phase === (late ? 3 : 2)) {
            phase = 9;
            fs.writeFileSync(path.join(w, parkedName()), 'RACE WRITE\n');
          }
          return realRm.call(this, p, o);
        };
        return () => {
          fs.rmSync = realRm;
          fs.linkSync = realLink;
          fs.copyFileSync = cp;
        };
      },
    });
    assert.equal(phase, 9, `the scenario did not happen\n${r.output}`);
    const v = versions(dir);
    for (const t of ['USER SAVE\n', ...(late ? ['LATER WRITE\n'] : [])]) assert.ok(v.cp.has(blobSha(Buffer.from(t))), `${t} in no checkpoint`);
    const race = blobSha(Buffer.from('RACE WRITE\n'));
    assert.ok(v.cp.has(race) || v.visible.has(race) || v.parked.has(race), `the write made while the checkpoint was saved is lost\n${r.output}`);
  });
}

// putBack() can't put the old file back (something new is at the name), so
// it keeps it: with EXDEV that must store it too, before the folder can go.
test('R6: EXDEV, a write that fails after its file was parked, the name taken meanwhile, then w/ swapped: the parked save is in a checkpoint', T, async () => {
  const dir = fixture();
  const outside = outsideFolder();
  const before = fullTree(outside);
  let saved = false;
  let intruders = 0;
  let swapped = false;
  const realCopy = fs.copyFileSync;
  const realChdir = process.chdir;
  const top = openRepo(dir).top;
  const r = await parkUndo(dir, {
    beforeMove: (f) => {
      if (f === 'a.txt' && !saved) {
        saved = true;
        fs.writeFileSync('a.txt', 'USER SAVE BEFORE THE FAILED WRITE\n');
      }
    },
    extra: () => {
      fs.copyFileSync = function (from, to, mode) {
        if (String(to) === 'a.txt' && saved) {
          intruders++;
          fs.writeFileSync('a.txt', `INTRUDER ${intruders}\n`);
        }
        return realCopy.call(this, from, to, mode);
      };
      process.chdir = function (d) {
        if (intruders >= 6 && !swapped && d === top) {
          swapped = true;
          swapTo(dir, outside, fs.renameSync);
        }
        return realChdir.call(this, d);
      };
      return () => {
        fs.copyFileSync = realCopy;
        process.chdir = realChdir;
      };
    },
  });
  assert.ok(saved && intruders >= 6 && swapped, `the scenario did not happen (${intruders})\n${r.output}`);
  assert.ok(same(fullTree(outside), before));
  await quiet(() => cmdList({ cwd: dir }));
  const v = versions(dir);
  assert.ok(v.cp.has(blobSha(Buffer.from('USER SAVE BEFORE THE FAILED WRITE\n'))), `the parked save is in no checkpoint (parked: ${v.parkedFiles})\n${r.output}`);
});

// The same park + save in a sha256 repo: the stored blob id and the final
// "still the same bytes?" check use the repo's hash.
test('R6: sha256 repo, EXDEV, a save just before it is parked: in a checkpoint, and no parked file is left', T, async () => {
  const dir = tmpDir('sha256-');
  g(dir, 'init', '-q', '-b', 'main', '--object-format=sha256');
  write(dir, 'w/a.txt', 'a1\n');
  write(dir, 'w/b.txt', 'b1\n');
  g(dir, 'add', '-A');
  g(dir, 'commit', '-qm', 'base');
  turn(dir, 'agent', () => {
    write(dir, 'w/a.txt', 'agent a\n');
    fs.rmSync(path.join(dir, 'w/b.txt'));
  });
  let done = false;
  const r = await parkUndo(dir, {
    beforeMove: (f) => {
      if (f === 'a.txt' && !done) {
        done = true;
        fs.writeFileSync('a.txt', 'USER SAVE SHA256\n');
      }
    },
  });
  assert.ok(done);
  assert.equal(r.code, 0, r.output);
  assert.match(r.output, /changed while this ran/);
  const want = blobSha(Buffer.from('USER SAVE SHA256\n'), 'sha256');
  const lines = lsTreeAll(dir, 'w/a.txt');
  assert.ok(lines.some((l) => l.includes(` ${want}\t`)), lines.join('\n'));
  assert.deepEqual(fs.readdirSync(path.join(dir, 'w')).filter((x) => x.includes('scratch-that')), []);
  assert.equal(fs.readFileSync(path.join(dir, 'w/a.txt'), 'utf8'), 'a1\n');
});

// store() opens the parked file with O_NOFOLLOW: if it is swapped for a
// symlink between the lstat and the open, the link is not followed (the
// outside file's bytes must not be read into a checkpoint).
test('R6: EXDEV, the parked file swapped for a symlink to an outside file right before it is stored: the outside bytes are not read into a checkpoint', T, async () => {
  const dir = fixture();
  const secret = path.join(tmpDir('secret6-'), 'secret.txt');
  fs.writeFileSync(secret, 'OUTSIDE SECRET\n');
  let phase = 0;
  const realOpen = fs.openSync;
  const r = await parkUndo(dir, {
    beforeMove: (f) => {
      if (f === 'a.txt' && phase === 0) {
        phase = 1;
        fs.writeFileSync('a.txt', 'USER SAVE\n');
      }
    },
    afterPark: (f) => {
      if (f === 'a.txt' && phase === 1) phase = 2;
    },
    extra: () => {
      fs.openSync = function (p, flags, ...rest) {
        if (phase === 2 && typeof flags === 'number' && /^\.a\.txt\.scratch-that-/.test(String(p))) {
          phase = 3;
          fs.renameSync(String(p), `${p}.kept`);
          fs.symlinkSync(secret, String(p));
        }
        return realOpen.call(this, p, flags, ...rest);
      };
      return () => {
        fs.openSync = realOpen;
      };
    },
  });
  assert.equal(phase, 3, `the scenario did not happen\n${r.output}`);
  const v = versions(dir);
  assert.ok(!v.cp.has(blobSha(Buffer.from('OUTSIDE SECRET\n'))), 'the outside file was read through the link into a checkpoint');
});

// ------------------------------------------------ R6-M1: a path and its parent rescued in the same apply

// saveRescued puts every kept path with a distinct name into one checkpoint.
// When one kept path is a parent folder's name of another (w/thing and
// w/thing/inner/x.txt, or w and w/made.txt), git's index can't hold both:
// the one added first is dropped, and its moved-aside copy is then deleted.
const R6M1 = T;

test('R6-M1: folder->file undo; a save lands in thing/inner/x.txt as it is moved, and a file appears at thing as undo creates it: both kept', R6M1, async () => {
  const dir = fixture();
  let saved = false;
  let made = false;
  const rn = fs.renameSync;
  const ln = fs.linkSync;
  fs.renameSync = function (from, to) {
    if (String(from) === 'x.txt' && inTrash(String(to)) && !saved) {
      saved = true;
      fs.writeFileSync('x.txt', 'USER SAVE OF thing/inner/x.txt\n');
    }
    return rn.call(this, from, to);
  };
  fs.linkSync = function (from, to) {
    if (String(to) === 'thing' && !made) {
      made = true;
      fs.writeFileSync('thing', 'ANOTHER PROGRAM WROTE thing\n');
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
  assert.match(r.output, /2 file\(s\) changed while this ran/);
  const v = versions(dir);
  const lost = ['USER SAVE OF thing/inner/x.txt\n', 'ANOTHER PROGRAM WROTE thing\n'].filter((t) => {
    const sha = blobSha(Buffer.from(t));
    return !v.cp.has(sha) && !v.visible.has(sha) && !v.parked.has(sha);
  });
  assert.deepEqual(lost, [], `lost although the output says they were saved:\n${r.output}`);
});

for (const exdev of [false, true]) {
  test(`R6-M1: ${exdev ? 'EXDEV, ' : ''}a save to w/made.txt as it is moved and w/ swapped for a symlink at that moment: the save and the symlink both in a checkpoint`, R6M1, async () => {
    const dir = fixture();
    const outside = outsideFolder();
    let done = false;
    const rn = fs.renameSync;
    const un = exdev ? forceExdev() : () => {};
    const inner = fs.renameSync;
    fs.renameSync = function (from, to) {
      if (String(from) === 'made.txt' && inTrash(String(to)) && !done) {
        done = true;
        fs.writeFileSync('made.txt', 'USER SAVE OF made.txt\n');
        rn(path.join(dir, 'w'), path.join(dir, 'w.moved'));
        fs.symlinkSync(outside, path.join(dir, 'w'));
      }
      return inner.call(this, from, to);
    };
    let r;
    try {
      r = await quiet(() => cmdUndo({ cwd: dir, yes: true }));
    } finally {
      fs.renameSync = inner;
      un();
    }
    assert.ok(done, 'the scenario did not happen');
    const v = versions(dir);
    const want = { save: blobSha(Buffer.from('USER SAVE OF made.txt\n')), link: blobSha(Buffer.from(outside)) };
    const missing = Object.entries(want).filter(([, sha]) => !v.cp.has(sha)).map(([k]) => k);
    assert.deepEqual(missing, [], `in no checkpoint (parked on disk: ${v.parkedFiles.join(', ') || 'none'}):\n${r.output}`);
  });
}
