// R4-L3: after an undo or redo that was killed or failed part way, the
// commands the user is told to run must put the tree back exactly:
//   - stopped undo: `redo` returns to before it, `undo` finishes it;
//   - stopped redo: `redo` finishes it, `undo` returns to where it started.
// Checked at every step of the apply (each fs call that changes something).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeRepo, write, g, tmpDir, ROOT } from './helpers.js';
import { cmdUndo, cmdRedo, cmdList } from '../src/commands.js';
import { turn, quiet } from './review/_util.js';
import { disk, sameMap, copyRepo, MUTATORS, killScript, runKill, assertNothingLost } from './review/round4-harness.js';

const T = { timeout: 1800000, skip: process.platform === 'win32' };

function fixture() {
  const dir = makeRepo();
  write(dir, 'notes.txt', 'v1\n');
  write(dir, 'data/a.txt', 'a1\n');
  write(dir, 'data/b.txt', 'b1\n');
  write(dir, 'thing', 'thing is a file\n');
  g(dir, 'add', '-A');
  g(dir, 'commit', '-qm', 'base');
  turn(dir, 'change everything', () => {
    write(dir, 'notes.txt', 'agent notes\n');
    fs.rmSync(path.join(dir, 'data/b.txt'));
    write(dir, 'data/a.txt', 'agent a\n');
    for (let i = 0; i < 3; i++) write(dir, `gen/f${i}.txt`, `generated ${i}\n`);
    fs.rmSync(path.join(dir, 'thing'));
    write(dir, 'thing/inside.txt', 'thing is a folder now\n');
  });
  write(dir, 'data/a.txt', 'USER EDIT AFTER THE TURN\n');
  return dir;
}

let cached = null;
async function setup() {
  if (cached) return cached;
  const template = fixture();
  const before = disk(template);
  const probe = copyRepo(template, tmpDir());
  assert.equal((await quiet(() => cmdUndo({ cwd: probe, yes: true }))).code, 0);
  const target = disk(probe);
  // A template where the undo has been done, for the redo sweeps.
  cached = { template, before, target, undone: probe };
  return cached;
}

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

const script = () => {
  const f = path.join(tmpDir(), 'kill.mjs');
  fs.writeFileSync(f, killScript(ROOT));
  return f;
};

for (const next of ['redo', 'undo']) {
  test(`an undo killed at any step, then \`${next}\`: the tree is exactly ${next === 'redo' ? 'as before the undo' : 'the undo target'}, and then the other way is exact too`, T, async () => {
    const { template, before, target } = await setup();
    const kill = script();
    let n = 1;
    for (; n < 500; n++) {
      const dir = copyRepo(template, tmpDir());
      if (runKill(kill, dir, n, 'undo', `${path.sep}trash${path.sep}`) !== 'killed') break;
      const label = `kill at ${n}, then ${next}`;
      const l = await quiet(() => cmdList({ cwd: dir }));
      if (!/stopped part way/.test(l.output)) {
        // Killed after the apply was done (while taking the closing snapshot).
        assert.ok(sameMap(disk(dir), target), `${label}: no "stopped" message, but the undo is not done`);
        continue;
      }
      assert.match(l.output, /An undo was stopped part way/, label);
      assert.match(l.output, /`npx scratch-that redo` puts the files back exactly as they were before it/, label);
      assert.match(l.output, /`npx scratch-that undo` finishes it/, label);
      if (next === 'redo') {
        const r = await quiet(() => cmdRedo({ cwd: dir, yes: true }));
        assert.equal(r.code, 0, `${label}\n${r.output}`);
        assert.ok(sameMap(disk(dir), before), `${label}: redo is not the state before the undo`);
        const u = await quiet(() => cmdUndo({ cwd: dir, yes: true }));
        assert.equal(u.code, 0, `${label}\n${u.output}`);
        assert.ok(sameMap(disk(dir), target), `${label}: undo after that is not exact`);
      } else {
        const u = await quiet(() => cmdUndo({ cwd: dir, yes: true }));
        assert.equal(u.code, 0, `${label}\n${u.output}`);
        assert.ok(sameMap(disk(dir), target), `${label}: undo did not finish the stopped undo`);
        const r = await quiet(() => cmdRedo({ cwd: dir, yes: true }));
        assert.equal(r.code, 0, `${label}\n${r.output}`);
        assert.ok(sameMap(disk(dir), before), `${label}: redo is not the state before the stopped undo`);
      }
      // The message is gone once it has been dealt with.
      assert.doesNotMatch((await quiet(() => cmdList({ cwd: dir }))).output, /stopped part way/, label);
      assertNothingLost(assert, dir, { before, target }, label);
    }
    assert.ok(n > 20, `only ${n - 1} kill points reached`);
  });
}

for (const next of ['redo', 'undo']) {
  test(`a redo that fails at any step, then \`${next}\`: the tree is exactly ${next === 'redo' ? 'as before the undo (redo finished)' : 'where the redo started'}`, T, async () => {
    const { undone, before, target } = await setup();
    let n = 1;
    for (; n < 500; n++) {
      const dir = copyRepo(undone, tmpDir());
      const st = inject(n, () => {
        throw Object.assign(new Error(`EIO: simulated failure at step ${n}`), { code: 'EIO' });
      });
      let out = '';
      try {
        out = (await quiet(() => cmdRedo({ cwd: dir, yes: true }))).output;
      } catch (e) {
        out = e.message;
      } finally {
        st.restore();
      }
      if (!st.hit) break;
      const label = `failure at ${n}, then ${next}`;
      if (/Nothing changed\./.test(out)) {
        assert.ok(sameMap(disk(dir), target), `${label}: "Nothing changed" but files changed`);
        continue;
      }
      if (/\nDone\.\n|could not check the result/.test(out)) {
        // The failure hit a step after the apply (a temp file clean-up) and was harmless.
        assert.ok(sameMap(disk(dir), before), `${label}: "Done" but not exact`);
        continue;
      }
      const r = next === 'redo'
        ? await quiet(() => cmdRedo({ cwd: dir, yes: true }))
        : await quiet(() => cmdUndo({ cwd: dir, yes: true }));
      assert.equal(r.code, 0, `${label}\n${out}\n${r.output}`);
      assert.ok(sameMap(disk(dir), next === 'redo' ? before : target), `${label}: not exact`);
      assertNothingLost(assert, dir, { before, target }, label);
    }
    assert.ok(n > 20, `only ${n - 1} failure points reached`);
  });
}

test('a failed undo says how to go back and how to finish, and both work', T, async () => {
  const { template, before, target } = await setup();
  // The first step at which the undo stops with the work tree half changed.
  let dir;
  let msg = '';
  for (let n = 1; n < 100 && !/Stopped part way/.test(msg); n++) {
    dir = copyRepo(template, tmpDir());
    msg = '';
    const st = inject(n, () => {
      throw Object.assign(new Error('EIO: simulated'), { code: 'EIO' });
    });
    const e = process.stderr.write;
    process.stderr.write = (s) => ((msg += s), true);
    try {
      await cmdUndo({ cwd: dir, yes: true });
    } catch {
      /* expected */
    } finally {
      process.stderr.write = e;
      st.restore();
    }
  }
  assert.match(msg, /Stopped part way/);
  assert.match(msg, /Run `npx scratch-that redo` to put the files back exactly as they were before this \(checkpoint \d+\), or `npx scratch-that undo` to finish it/);
  assert.equal((await quiet(() => cmdUndo({ cwd: dir, yes: true }))).code, 0);
  assert.ok(sameMap(disk(dir), target));
  assert.equal((await quiet(() => cmdRedo({ cwd: dir, yes: true }))).code, 0);
  assert.ok(sameMap(disk(dir), before));
});

test('a stopped undo is forgotten once the agent starts a new turn: undo then steps back from the new turn', T, async () => {
  const { template } = await setup();
  const dir = copyRepo(template, tmpDir());
  assert.equal(runKill(script(), dir, 15, 'undo', `${path.sep}trash${path.sep}`), 'killed');
  turn(dir, 'a later turn', () => write(dir, 'later.txt', 'later\n'));
  const l = await quiet(() => cmdList({ cwd: dir }));
  assert.doesNotMatch(l.output, /stopped part way/);
  const u = await quiet(() => cmdUndo({ cwd: dir, yes: true }));
  assert.equal(u.code, 0, u.output);
  assert.match(u.output, /Undo to the state before turn #1 .*"a later turn"/);
  assert.equal(fs.existsSync(path.join(dir, 'later.txt')), false);
});
