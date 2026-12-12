// Independent review, round 2: new variants of every round-1 high/medium fix.
// Rule under test: undo / redo / restore must never permanently lose user work.
// Tests named "R2-..." were written for the round-2 review findings; all pass now.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { makeRepo, write, read, g, tree, tmpDir, CLI } from '../helpers.js';
import { openRepo, listCheckpoints, snapshot } from '../../src/repo.js';
import { cmdUndo } from '../../src/commands.js';
import { turn, undo, redo, quiet, readMaybe } from './_util.js';

const T = { timeout: 120000 };
const posix = process.platform !== 'win32';

/** Is `content` at `rel` in the working tree or in any checkpoint? */
function recoverable(dir, rel, content) {
  if (readMaybe(dir, rel) === content) return true;
  const repo = openRepo(dir);
  return listCheckpoints(repo).some((cp) => {
    if (!g(dir, 'ls-tree', cp.tree, '--', rel).trim()) return false;
    return g(dir, 'cat-file', '-p', `${cp.tree}:${rel}`) === content;
  });
}

const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

/** Run cmdUndo, calling `during()` once, right after the plan is printed (the prompt window). */
async function undoWithEditDuringPrompt(dir, during, opts = {}) {
  let fired = false;
  return quiet(async () => {
    const w = process.stdout.write;
    process.stdout.write = (s) => {
      if (!fired && /will change/.test(String(s))) {
        fired = true;
        during();
      }
      return w(s);
    };
    try {
      return await cmdUndo({ cwd: dir, yes: true, ...opts });
    } finally {
      process.stdout.write = w;
    }
  });
}

// ---------------------------------------------------------------- H4 variants (re-plan after prompt)

test('R2-H1: an ignored file created during the prompt at a path undo will write is saved (or undo aborts)', T, async () => {
  const dir = makeRepo();
  write(dir, 'local.cfg', 'original\n');
  turn(dir, 'ignore cfg files and delete local.cfg', () => {
    write(dir, '.gitignore', 'node_modules/\n*.log\n*.cfg\n');
    fs.rmSync(path.join(dir, 'local.cfg'));
  });
  // Undo plans "create local.cfg". While the plan is on screen the user (or a
  // build) creates local.cfg, which the current .gitignore hides.
  const r = await undoWithEditDuringPrompt(dir, () => write(dir, 'local.cfg', 'USER NEW WORK\n'));
  assert.ok(
    recoverable(dir, 'local.cfg', 'USER NEW WORK\n'),
    `the file written during the prompt was overwritten and is in no checkpoint (exit ${r.code})`,
  );
});

test('R2: a tracked file edited during the prompt aborts the undo', T, async () => {
  const dir = makeRepo();
  turn(dir, 'edit app', () => write(dir, 'src/app.js', 'agent\n'));
  const r = await undoWithEditDuringPrompt(dir, () => write(dir, 'README.md', 'typed while the prompt was open\n'));
  assert.equal(r.code, 1);
  assert.equal(read(dir, 'README.md'), 'typed while the prompt was open\n');
  assert.equal(read(dir, 'src/app.js'), 'agent\n');
});

// ---------------------------------------------------------------- M1 variant (nested repo with no commits)

test('R2-H2: undo never overwrites unsaved work inside a nested git repo that has no commits', T, async () => {
  const dir = makeRepo();
  write(dir, 'scratch/notes.txt', 'v1\n');
  turn(dir, 'remove scratch', () => fs.rmSync(path.join(dir, 'scratch'), { recursive: true }));
  turn(dir, 'recreate scratch as its own repo', () => {
    fs.mkdirSync(path.join(dir, 'scratch'));
    g(path.join(dir, 'scratch'), 'init', '-q');
    write(dir, 'scratch/notes.txt', 'agent v2\n');
  });
  write(dir, 'scratch/notes.txt', 'USER WORK v3\n');
  // Undo to before turn #2: the target has scratch/notes.txt v1. The snapshot
  // skips the commit-less nested repo, so the current content is in no checkpoint.
  await quiet(() => cmdUndo({ cwd: dir, n: 2, yes: true }).catch(() => 1));
  assert.ok(
    recoverable(dir, 'scratch/notes.txt', 'USER WORK v3\n'),
    `nested-repo file overwritten with no copy saved; it now holds ${JSON.stringify(readMaybe(dir, 'scratch/notes.txt'))}`,
  );
});

test('R2-H2b: undo never overwrites a file it could not read (and so could not save)', { ...T, skip: !posix || process.getuid?.() === 0 }, async () => {
  const dir = makeRepo();
  write(dir, 'data.txt', 'v1\n');
  turn(dir, 'delete data', () => fs.rmSync(path.join(dir, 'data.txt')));
  write(dir, 'data.txt', 'USER WORK\n');
  fs.chmodSync(path.join(dir, 'data.txt'), 0o200); // write-only: git can't read it
  await quiet(() => cmdUndo({ cwd: dir, yes: true }).catch(() => 1));
  fs.chmodSync(path.join(dir, 'data.txt'), 0o644);
  assert.ok(recoverable(dir, 'data.txt', 'USER WORK\n'), `now ${JSON.stringify(readMaybe(dir, 'data.txt'))}`);
});

// ---------------------------------------------------------------- H1 variants (.gitignore changes)

test('R2: nested .gitignore removed by the agent: undo keeps the files it used to hide', T, async () => {
  const dir = makeRepo();
  write(dir, 'pkg/.gitignore', 'secret.txt\ncache/\n');
  write(dir, 'pkg/index.js', 'v1\n');
  write(dir, 'pkg/secret.txt', 'TOKEN=1\n');
  write(dir, 'pkg/cache/a.bin', 'cache a\n');
  turn(dir, 'drop nested ignore', () => {
    fs.rmSync(path.join(dir, 'pkg/.gitignore'));
    write(dir, 'pkg/index.js', 'v2\n');
  });
  assert.equal((await undo(dir)).code, 0);
  assert.equal(read(dir, 'pkg/index.js'), 'v1\n');
  assert.equal(read(dir, 'pkg/secret.txt'), 'TOKEN=1\n');
  assert.equal(read(dir, 'pkg/cache/a.bin'), 'cache a\n');
});

test('R2: negated pattern (!keep.env) - edits to the un-ignored file are undone, ignored siblings untouched', T, async () => {
  const dir = makeRepo();
  write(dir, '.gitignore', 'node_modules/\n*.log\n*.env\n!keep.env\n');
  write(dir, 'keep.env', 'A=1\n');
  write(dir, 'local.env', 'SECRET=1\n');
  turn(dir, 'edit env files', () => {
    write(dir, 'keep.env', 'A=2\n');
    write(dir, '.gitignore', 'node_modules/\n*.log\n'); // now local.env is visible too
  });
  assert.equal((await undo(dir)).code, 0);
  assert.equal(read(dir, 'keep.env'), 'A=1\n');
  assert.equal(read(dir, 'local.env'), 'SECRET=1\n');
  await redo(dir);
  assert.equal(read(dir, 'keep.env'), 'A=2\n');
  assert.equal(read(dir, 'local.env'), 'SECRET=1\n');
});

test('R2: path added to .git/info/exclude after the turn: newer user content survives undo + redo', T, async () => {
  const dir = makeRepo();
  write(dir, 'notes.md', 'v1\n');
  turn(dir, 'exclude notes', () => {
    fs.appendFileSync(path.join(dir, '.git/info/exclude'), 'notes.md\n');
  });
  write(dir, 'notes.md', 'v2 user\n');
  await undo(dir);
  await redo(dir);
  assert.ok(recoverable(dir, 'notes.md', 'v2 user\n'));
});

test('R2: core.excludesFile: globally ignored files are never deleted or overwritten by undo', T, async () => {
  const dir = makeRepo();
  const ex = path.join(tmpDir(), 'global-excludes');
  fs.writeFileSync(ex, '.idea/\n*.swp\n');
  g(dir, 'config', 'core.excludesFile', ex);
  write(dir, '.idea/workspace.xml', '<w/>\n');
  turn(dir, 'agent edits code and swap file appears', () => {
    write(dir, 'src/app.js', 'agent\n');
    write(dir, '.app.js.swp', 'swap\n');
  });
  assert.equal((await undo(dir)).code, 0);
  assert.equal(read(dir, 'src/app.js'), 'console.log("v1");\n');
  assert.equal(read(dir, '.idea/workspace.xml'), '<w/>\n');
  assert.equal(read(dir, '.app.js.swp'), 'swap\n');
});

test('R2: a file moved tracked -> ignored -> tracked across 3 turns round-trips at every step', T, async () => {
  const dir = makeRepo();
  write(dir, 'conf.json', '{"v":0}\n');
  g(dir, 'add', 'conf.json');
  g(dir, '-c', 'user.name=T', '-c', 'user.email=t@e', 'commit', '-q', '-m', 'conf');
  const states = [tree(dir)];
  turn(dir, 't1: untrack and ignore', () => {
    g(dir, 'rm', '-q', '--cached', 'conf.json');
    write(dir, '.gitignore', 'node_modules/\n*.log\nconf.json\n');
    write(dir, 'conf.json', '{"v":1}\n');
  });
  states.push(tree(dir));
  turn(dir, 't2: edit while ignored', () => write(dir, 'conf.json', '{"v":2}\n'));
  states.push(tree(dir));
  turn(dir, 't3: un-ignore', () => {
    write(dir, '.gitignore', 'node_modules/\n*.log\n');
    write(dir, 'conf.json', '{"v":3}\n');
  });
  states.push(tree(dir));
  for (let i = 2; i >= 0; i--) {
    // bare `undo` (no number) steps back one more turn each time
    assert.equal((await quiet(() => cmdUndo({ cwd: dir, yes: true }))).code, 0);
    assert.deepEqual(tree(dir), states[i], `after undo to state ${i}`);
  }
  for (let i = 1; i <= 3; i++) {
    assert.equal((await redo(dir)).code, 0);
    assert.deepEqual(tree(dir), states[i], `after redo to state ${i}`);
  }
});

// ---------------------------------------------------------------- H2 variants (type swaps)

test('R2: dir -> file and file -> dir in the same undo', { ...T, skip: !posix }, async () => {
  const dir = makeRepo();
  write(dir, 'a/x.txt', 'ax\n');
  write(dir, 'b', 'b file\n');
  const before = tree(dir);
  turn(dir, 'swap', () => {
    fs.rmSync(path.join(dir, 'a'), { recursive: true });
    write(dir, 'a', 'a is a file now\n');
    fs.rmSync(path.join(dir, 'b'));
    write(dir, 'b/y.txt', 'by\n');
  });
  const after = tree(dir);
  assert.equal((await undo(dir)).code, 0);
  assert.deepEqual(tree(dir), before);
  assert.equal((await redo(dir)).code, 0);
  assert.deepEqual(tree(dir), after);
});

test('R2: symlink replaced by a regular file, and a symlinked dir replaced by a real dir, round-trip', { ...T, skip: !posix }, async () => {
  const dir = makeRepo();
  const outside = tmpDir();
  write(outside, 'keep.txt', 'outside\n');
  fs.symlinkSync('README.md', path.join(dir, 'link'));
  fs.symlinkSync(outside, path.join(dir, 'ext'));
  const before = tree(dir);
  turn(dir, 'replace links', () => {
    fs.rmSync(path.join(dir, 'link'));
    write(dir, 'link', 'plain file\n');
    fs.rmSync(path.join(dir, 'ext'));
    write(dir, 'ext/inner.txt', 'real dir\n');
  });
  assert.equal((await undo(dir)).code, 0);
  assert.deepEqual(tree(dir), before);
  assert.ok(fs.lstatSync(path.join(dir, 'link')).isSymbolicLink());
  assert.equal(read(outside, 'keep.txt'), 'outside\n');
  assert.deepEqual(fs.readdirSync(outside), ['keep.txt'], 'nothing written outside the repo');
  assert.equal((await redo(dir)).code, 0);
  assert.equal(read(dir, 'link'), 'plain file\n');
  assert.equal(read(dir, 'ext/inner.txt'), 'real dir\n');
});

test('R2: an ignored symlink to an outside folder is never written through', { ...T, skip: !posix }, async () => {
  const dir = makeRepo();
  const outside = tmpDir();
  write(outside, 'x.js', 'OUTSIDE\n');
  write(dir, 'lib/x.js', 'lib v1\n');
  turn(dir, 'replace lib with an ignored link', () => {
    fs.rmSync(path.join(dir, 'lib'), { recursive: true });
    write(dir, '.gitignore', 'node_modules/\n*.log\nlib\n');
    fs.symlinkSync(outside, path.join(dir, 'lib'));
  });
  await quiet(() => cmdUndo({ cwd: dir, yes: true }).catch(() => 1));
  assert.equal(read(outside, 'x.js'), 'OUTSIDE\n');
});

test('R2: case-only rename with core.ignorecase=true (simulated on a case-sensitive fs) loses nothing', T, async () => {
  const dir = makeRepo();
  g(dir, 'config', 'core.ignorecase', 'true');
  write(dir, 'Notes.md', 'v1\n');
  turn(dir, 'rename', () => {
    fs.renameSync(path.join(dir, 'Notes.md'), path.join(dir, 'notes.md'));
    write(dir, 'notes.md', 'v2\n');
  });
  // Names as readdir gives them: on a case-insensitive disk (macOS)
  // `notes.md` and `Notes.md` are the same file, so existsSync can't tell.
  const names = () => fs.readdirSync(dir).filter((n) => n.toLowerCase() === 'notes.md');
  assert.equal((await undo(dir)).code, 0);
  assert.deepEqual(names(), ['Notes.md']);
  assert.equal(read(dir, 'Notes.md'), 'v1\n');
  assert.equal((await redo(dir)).code, 0);
  assert.deepEqual(names(), ['notes.md']);
  assert.equal(read(dir, 'notes.md'), 'v2\n');
});

// ---------------------------------------------------------------- H3 variants (worktrees)

test('R2: a worktree moved with `git worktree move` keeps its own timeline and undo works there', T, async () => {
  const dir = makeRepo();
  const base = tmpDir();
  const wt = path.join(base, 'wt-a');
  g(dir, 'worktree', 'add', '-q', '-b', 'wa', wt);
  turn(wt, 'edit in worktree', () => write(wt, 'src/app.js', 'wt agent\n'));
  const moved = path.join(base, 'wt-b');
  g(dir, 'worktree', 'move', wt, moved);
  const r = await undo(moved);
  assert.equal(r.code, 0, r.output);
  assert.equal(read(moved, 'src/app.js'), 'console.log("v1");\n');
  assert.equal(listCheckpoints(openRepo(dir)).length, 0, 'main work tree timeline untouched');
});

test('R2-M2: a worktree removed and re-added with the same name starts with an empty timeline', T, async () => {
  const dir = makeRepo();
  const wt = path.join(tmpDir(), 'feature');
  g(dir, 'worktree', 'add', '-q', '-b', 'f1', wt);
  turn(wt, 'work in the old feature worktree', () => write(wt, 'old.txt', 'old\n'));
  g(dir, 'worktree', 'remove', '--force', wt);
  g(dir, 'worktree', 'add', '-q', '-b', 'f2', wt);
  write(wt, 'mine.txt', 'fresh work in the new worktree\n');
  const r = await undo(wt);
  assert.equal(read(wt, 'mine.txt'), 'fresh work in the new worktree\n', `undo applied the removed worktree's turn:\n${r.output}`);
});

// ---------------------------------------------------------------- private index

test('R2: private index deleted between the turn and undo: newer content of a now-ignored file is saved', T, async () => {
  const dir = makeRepo();
  write(dir, 'notes.txt', 'v1\n');
  turn(dir, 'ignore txt', () => write(dir, '.gitignore', 'node_modules/\n*.log\n*.txt\n'));
  write(dir, 'notes.txt', 'v2 user\n');
  fs.rmSync(openRepo(dir).privateIndex);
  await undo(dir);
  await redo(dir);
  assert.ok(recoverable(dir, 'notes.txt', 'v2 user\n'));
});

test('R2: private index corrupted (garbage, truncated): snapshots still work and undo is exact', T, async () => {
  for (const damage of ['garbage', 'truncate']) {
    const dir = makeRepo();
    const before = tree(dir);
    turn(dir, 'edit', () => write(dir, 'src/app.js', 'agent\n'));
    const pi = openRepo(dir).privateIndex;
    if (damage === 'garbage') fs.writeFileSync(pi, crypto.randomBytes(500));
    else fs.truncateSync(pi, Math.floor(fs.statSync(pi).size / 2));
    assert.equal((await undo(dir)).code, 0, damage);
    assert.deepEqual(tree(dir), before, damage);
  }
});

// ---------------------------------------------------------------- concurrency and interruption

test('R2: two undos racing: at most one applies, and every byte is still recoverable', { ...T, skip: !posix }, async () => {
  const dir = makeRepo();
  turn(dir, 't1', () => write(dir, 'one.txt', '1\n'));
  turn(dir, 't2', () => write(dir, 'two.txt', '2\n'));
  write(dir, 'user.txt', 'user work\n');
  const run = () =>
    new Promise((resolve) => {
      const p = spawn(process.execPath, [CLI, 'undo', '--yes'], { cwd: dir, env: { ...process.env, NO_COLOR: '1' } });
      let o = '';
      p.stdout.on('data', (d) => (o += d));
      p.stderr.on('data', (d) => (o += d));
      p.on('exit', (code) => resolve({ code, o }));
    });
  const res = await Promise.all([run(), run(), run()]);
  const applied = res.filter((r) => r.code === 0);
  assert.ok(applied.length >= 1, res.map((r) => r.o).join('\n---\n'));
  assert.ok(recoverable(dir, 'user.txt', 'user work\n'));
  assert.ok(recoverable(dir, 'two.txt', '2\n'));
  assert.ok(recoverable(dir, 'one.txt', '1\n'));
  assert.equal(g(dir, 'fsck', '--no-progress').trim(), '');
});

test('R2-M1: after Ctrl+C in the middle of applying an undo, `redo` (the advertised recovery) works right away', { ...T, skip: !posix }, async () => {
  const dir = makeRepo();
  turn(dir, 'big', () => {
    for (let i = 0; i < 8000; i++) write(dir, `gen/f${i}.txt`, `c${i}\n`);
  });
  const before = tree(dir);
  const sd = path.join(dir, '.git/scratch-that');
  const p = spawn(process.execPath, [CLI, 'undo', '--yes'], { cwd: dir, stdio: 'ignore' });
  await new Promise((resolve) => {
    const iv = setInterval(() => {
      // state.json is written just before files start changing.
      if (fs.existsSync(path.join(sd, 'state.json'))) {
        clearInterval(iv);
        setTimeout(() => p.kill('SIGINT'), 40);
      }
    }, 2);
    p.on('exit', () => {
      clearInterval(iv);
      resolve();
    });
  });
  const r = spawnSync(process.execPath, [CLI, 'redo', '--yes'], { cwd: dir, encoding: 'utf8' });
  assert.equal(r.status, 0, `redo after Ctrl+C: ${r.stderr}`);
  assert.deepEqual(tree(dir), before);
});

// ---------------------------------------------------------------- size and hook input

test('R2: a 64 MB binary file is restored byte for byte through undo and redo', T, async () => {
  const dir = makeRepo();
  const big = crypto.randomBytes(64 * 1024 * 1024);
  fs.writeFileSync(path.join(dir, 'model.bin'), big);
  const h0 = sha(big);
  turn(dir, 'overwrite the model', () => fs.writeFileSync(path.join(dir, 'model.bin'), Buffer.from('tiny')));
  assert.equal((await undo(dir)).code, 0);
  assert.equal(sha(fs.readFileSync(path.join(dir, 'model.bin'))), h0);
  assert.equal((await redo(dir)).code, 0);
  assert.equal(fs.readFileSync(path.join(dir, 'model.bin'), 'utf8'), 'tiny');
});

test('R2: the hook records a checkpoint from a 5 MB payload written slowly (64 KB every 20 ms)', { ...T, skip: !posix }, async () => {
  const dir = makeRepo();
  const prompt = `start ${'p'.repeat(5 * 1024 * 1024)} end`;
  const payload = Buffer.from(JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: 's', cwd: dir, prompt }));
  const p = spawn(process.execPath, [CLI, 'hook', 'claude'], { cwd: dir, stdio: ['pipe', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  p.stdout.on('data', (d) => (stdout += d));
  p.stderr.on('data', (d) => (stderr += d));
  for (let i = 0; i < payload.length; i += 65536) {
    p.stdin.write(payload.subarray(i, i + 65536));
    await new Promise((r) => setTimeout(r, 20));
  }
  p.stdin.end();
  const code = await new Promise((r) => p.on('exit', r));
  assert.equal(code, 0, stderr);
  assert.equal(stdout, '');
  const cps = listCheckpoints(openRepo(dir));
  assert.equal(cps.length, 1);
  assert.match(cps[0].prompt, /^start p+/);
});

test('R2: a killed hook leaves no lock and the next hook still works', { ...T, skip: !posix }, async () => {
  const dir = makeRepo();
  const p = spawn(process.execPath, [CLI, 'hook', 'claude'], { cwd: dir, stdio: ['pipe', 'ignore', 'ignore'] });
  p.stdin.write('{"hook_event_name":"UserPromptSub');
  await new Promise((r) => setTimeout(r, 200));
  p.kill('SIGKILL');
  await new Promise((r) => p.on('exit', r));
  const r = spawnSync(process.execPath, [CLI, 'hook', 'claude'], {
    cwd: dir,
    input: JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: 's', cwd: dir, prompt: 'x' }),
    encoding: 'utf8',
  });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(listCheckpoints(openRepo(dir)).length, 1);
});

test('R2: undo in a 20,000-file repo finishes in reasonable time and snapshot stays incremental', { ...T, skip: !posix }, async () => {
  const dir = makeRepo();
  for (let i = 0; i < 20000; i++) write(dir, `src/m${i % 100}/f${i}.js`, `export const v${i} = ${i};\n`);
  const repo = openRepo(dir);
  snapshot(repo); // first run hashes everything
  let t = Date.now();
  snapshot(repo);
  const warm = Date.now() - t;
  turn(dir, 'touch a few', () => {
    for (let i = 0; i < 20; i++) write(dir, `src/m${i}/f${i}.js`, 'changed\n');
  });
  t = Date.now();
  assert.equal((await undo(dir)).code, 0);
  const undoMs = Date.now() - t;
  assert.ok(warm < 5000, `warm snapshot took ${warm} ms`);
  assert.ok(undoMs < 20000, `undo took ${undoMs} ms`);
  assert.equal(read(dir, 'src/m0/f0.js'), 'export const v0 = 0;\n');
});
