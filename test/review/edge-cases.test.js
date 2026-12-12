// Independent review: odd paths, file types, repo layouts and concurrency.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { makeRepo, write, read, exists, g, tree, tmpDir, CLI, fixture } from '../helpers.js';
import { openRepo, findRepo, listCheckpoints, snapshotTree } from '../../src/repo.js';
import { cmdUndo } from '../../src/commands.js';
import { turn, undo, redo, quiet } from './_util.js';

const posix = process.platform !== 'win32';

test('review: names with spaces, unicode, quotes, leading dashes and newlines round-trip', { skip: !posix }, async () => {
  const dir = makeRepo();
  const names = ['with space.txt', 'ünïcødé/文件.md', 'quo"te\'s.txt', '-dash.txt', 'new\nline.txt', 'tab\there.txt', 'emoji 🎉.txt'];
  for (const n of names) write(dir, n, `orig ${n}\n`);
  const before = tree(dir);
  turn(dir, 'mangle names', () => {
    for (const n of names) write(dir, n, `changed ${n}\n`);
    fs.rmSync(path.join(dir, 'with space.txt'));
    write(dir, 'brand new\nfile.txt', 'x');
  });
  assert.equal((await undo(dir)).code, 0);
  assert.deepEqual(tree(dir), before);
});

test('review: binary and large files (20 MB) are restored byte for byte', async () => {
  const dir = makeRepo();
  const bin = crypto.randomBytes(256 * 1024);
  bin[0] = 0; // definitely binary
  fs.writeFileSync(path.join(dir, 'img.bin'), bin);
  const big = crypto.randomBytes(20 * 1024 * 1024);
  fs.writeFileSync(path.join(dir, 'big.dat'), big);
  turn(dir, 'clobber binaries', () => {
    fs.writeFileSync(path.join(dir, 'img.bin'), Buffer.from('not an image'));
    fs.rmSync(path.join(dir, 'big.dat'));
  });
  assert.equal((await undo(dir)).code, 0);
  assert.ok(fs.readFileSync(path.join(dir, 'img.bin')).equals(bin));
  assert.ok(fs.readFileSync(path.join(dir, 'big.dat')).equals(big));
});

test('review: symlinks (dangling, to dirs, pointing outside the repo) and exec bit round-trip', { skip: !posix }, async () => {
  const dir = makeRepo();
  const outside = tmpDir();
  fs.writeFileSync(path.join(outside, 'victim.txt'), 'outside the repo\n');
  fs.symlinkSync('does-not-exist', path.join(dir, 'dangling'));
  fs.symlinkSync('src', path.join(dir, 'srclink'));
  fs.symlinkSync(path.join(outside, 'victim.txt'), path.join(dir, 'outlink'));
  write(dir, 'tool.sh', '#!/bin/sh\n');
  fs.chmodSync(path.join(dir, 'tool.sh'), 0o755);
  const before = tree(dir);
  turn(dir, 'links', () => {
    fs.rmSync(path.join(dir, 'dangling'));
    fs.rmSync(path.join(dir, 'outlink'));
    fs.chmodSync(path.join(dir, 'tool.sh'), 0o644);
    fs.rmSync(path.join(dir, 'srclink'));
    fs.symlinkSync(outside, path.join(dir, 'srclink')); // now points outside
  });
  assert.equal((await undo(dir)).code, 0);
  assert.deepEqual(tree(dir), before);
  assert.equal(fs.statSync(path.join(dir, 'tool.sh')).mode & 0o111, 0o111);
  assert.equal(fs.readFileSync(path.join(outside, 'victim.txt'), 'utf8'), 'outside the repo\n');
  // Undo of a turn that created a symlink pointing outside must delete the link, not its target.
  turn(dir, 'add outside link', () => fs.symlinkSync(path.join(outside, 'victim.txt'), path.join(dir, 'newlink')));
  assert.equal((await undo(dir)).code, 0);
  assert.equal(exists(dir, 'newlink'), false);
  assert.equal(fs.readFileSync(path.join(outside, 'victim.txt'), 'utf8'), 'outside the repo\n');
});

test('review: a directory replaced by a symlink to an outside directory is undone without writing outside', { skip: !posix }, async () => {
  const dir = makeRepo();
  const outside = tmpDir();
  turn(dir, 'swap src for a link', () => {
    fs.rmSync(path.join(dir, 'src'), { recursive: true });
    fs.symlinkSync(outside, path.join(dir, 'src'));
  });
  assert.equal((await undo(dir)).code, 0);
  assert.equal(read(dir, 'src/app.js'), 'console.log("v1");\n');
  assert.ok(fs.lstatSync(path.join(dir, 'src')).isDirectory());
  assert.deepEqual(fs.readdirSync(outside), [], 'undo wrote through the symlink into an outside dir');
});

test('review: empty repo with no commits and no index: hook + undo work', async () => {
  const dir = tmpDir();
  g(dir, 'init', '-q');
  turn(dir, 'first files ever', () => write(dir, 'a.txt', 'a\n'));
  assert.equal((await undo(dir)).code, 0);
  assert.equal(exists(dir, 'a.txt'), false);
  await redo(dir);
  assert.equal(read(dir, 'a.txt'), 'a\n');
});

test('review: linked worktree named "main" gets its own timeline (no collision with the main work tree)', async () => {
  const dir = makeRepo();
  g(dir, 'branch', 'feature');
  g(dir, 'checkout', '-q', 'feature');
  const wt = path.join(path.dirname(dir), `${path.basename(dir)}-wts`, 'main');
  fs.mkdirSync(path.dirname(wt), { recursive: true });
  g(dir, 'worktree', 'add', '-q', wt, 'main');
  const a = findRepo(dir);
  const b = findRepo(wt);
  assert.notEqual(a.refPrefix, b.refPrefix, `both work trees use ${a.refPrefix}`);
  // What goes wrong when they collide: a turn in the main work tree, then undo in the linked one.
  turn(dir, 'main-tree work', () => write(dir, 'only-in-main-tree.txt', 'x\n'));
  write(wt, 'linked-only.txt', 'my work in the linked tree\n');
  const r = await undo(wt);
  assert.equal(read(wt, 'linked-only.txt'), 'my work in the linked tree\n', `undo in linked tree acted on the other tree's checkpoint:\n${r.output}`);
});

test('review: linked worktrees whose names differ only by punctuation get separate timelines', () => {
  const dir = makeRepo();
  const base = path.join(path.dirname(dir), `${path.basename(dir)}-wts2`);
  g(dir, 'worktree', 'add', '-q', '-b', 'x1', path.join(base, 'wt a'));
  g(dir, 'worktree', 'add', '-q', '-b', 'x2', path.join(base, 'wt_a'));
  assert.notEqual(findRepo(path.join(base, 'wt a')).refPrefix, findRepo(path.join(base, 'wt_a')).refPrefix);
});

test('review: registered submodule is skipped by undo and its files are untouched', async () => {
  const lib = makeRepo();
  const dir = makeRepo();
  g(dir, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', lib, 'libs/lib');
  g(dir, 'commit', '-qm', 'add submodule');
  write(dir, 'libs/lib/local-change.txt', 'work inside submodule\n');
  turn(dir, 'touch both', () => {
    write(dir, 'top.txt', 'top\n');
    write(dir, 'libs/lib/README.md', 'edited in submodule\n');
  });
  assert.equal((await undo(dir)).code, 0);
  assert.equal(exists(dir, 'top.txt'), false);
  assert.equal(read(dir, 'libs/lib/local-change.txt'), 'work inside submodule\n');
  assert.equal(read(dir, 'libs/lib/README.md'), 'edited in submodule\n', 'submodule contents are documented as skipped');
});

test('review: CRLF files keep their exact bytes through undo with core.autocrlf=input', async () => {
  const dir = makeRepo();
  g(dir, 'config', 'core.autocrlf', 'input');
  write(dir, 'win.txt', 'line1\r\nline2\r\n');
  const bytes = fs.readFileSync(path.join(dir, 'win.txt'));
  turn(dir, 'edit win', () => write(dir, 'win.txt', 'changed\r\n'));
  const r = await undo(dir);
  assert.equal(r.code, 0, r.output);
  assert.ok(fs.readFileSync(path.join(dir, 'win.txt')).equals(bytes), `bytes now ${JSON.stringify(read(dir, 'win.txt'))}`);
});

test('review: CRLF files keep their exact bytes through undo with * text=auto in .gitattributes', async () => {
  const dir = makeRepo();
  write(dir, '.gitattributes', '* text=auto\n');
  write(dir, 'win.txt', 'line1\r\nline2\r\n');
  const bytes = fs.readFileSync(path.join(dir, 'win.txt'));
  turn(dir, 'delete win', () => fs.rmSync(path.join(dir, 'win.txt')));
  const r = await undo(dir);
  assert.equal(r.code, 0, r.output);
  assert.ok(fs.readFileSync(path.join(dir, 'win.txt')).equals(bytes), `bytes now ${JSON.stringify(read(dir, 'win.txt'))}`);
});

test('review: core.safecrlf=true with a mixed-line-ending file does not stop checkpoints', () => {
  const dir = makeRepo();
  g(dir, 'config', 'core.autocrlf', 'true');
  g(dir, 'config', 'core.safecrlf', 'true');
  write(dir, 'mixed.txt', 'a\r\nb\n');
  assert.doesNotThrow(() => snapshotTree(openRepo(dir)));
});

test('review: an assume-unchanged file edited by the agent is still restored by undo', async () => {
  const dir = makeRepo();
  write(dir, 'config.local', 'user setting=1\n');
  g(dir, 'add', 'config.local');
  g(dir, 'commit', '-qm', 'cfg');
  g(dir, 'update-index', '--assume-unchanged', 'config.local');
  write(dir, 'config.local', 'user setting=2 (local, never committed)\n');
  turn(dir, 'agent edits config', () => write(dir, 'config.local', 'agent broke it\n'));
  assert.equal((await undo(dir)).code, 0);
  assert.equal(read(dir, 'config.local'), 'user setting=2 (local, never committed)\n');
});

test('review: tracked file that matches .gitignore is restored', async () => {
  const dir = makeRepo();
  write(dir, 'keep.log', 'tracked even though *.log is ignored\n');
  g(dir, 'add', '-f', 'keep.log');
  g(dir, 'commit', '-qm', 'force-add');
  turn(dir, 'edit tracked log', () => write(dir, 'keep.log', 'agent\n'));
  assert.equal((await undo(dir)).code, 0);
  assert.equal(read(dir, 'keep.log'), 'tracked even though *.log is ignored\n');
});

test('review: 24 concurrent hook processes all get distinct checkpoints and nothing is corrupted', { skip: !posix }, async () => {
  const dir = makeRepo();
  for (let i = 0; i < 50; i++) write(dir, `f/${i}.txt`, `${i}\n`);
  // stdin from a file, so this test is only about ref allocation and temp indexes.
  const pf = path.join(path.dirname(dir), `${path.basename(dir)}-payload.json`);
  fs.writeFileSync(pf, fixture('claude-user-prompt-submit.json', { __CWD__: dir, __PROMPT__: 'race' }));
  const runs = Array.from({ length: 24 }, () =>
    new Promise((resolve) => {
      const p = spawn('sh', ['-c', `"${process.execPath}" "${CLI}" hook claude < "${pf}"`], { cwd: dir });
      let out = '';
      let errOut = '';
      p.stdout.on('data', (d) => (out += d));
      p.stderr.on('data', (d) => (errOut += d));
      p.on('close', (code) => resolve({ code, out, errOut }));
    }),
  );
  const results = await Promise.all(runs);
  for (const r of results) {
    assert.equal(r.code, 0, `a hook exited with ${r.code}:\n${r.errOut}`);
    assert.equal(r.out, '');
    assert.equal(r.errOut, '', r.errOut);
  }
  const cps = listCheckpoints(openRepo(dir));
  assert.equal(cps.length, 24);
  assert.equal(new Set(cps.map((c) => c.seq)).size, 24);
  assert.equal(new Set(cps.map((c) => c.tree)).size, 1);
  g(dir, 'fsck', '--no-progress');
  const leftovers = fs.readdirSync(path.join(dir, '.git', 'scratch-that')).filter((f) => f.startsWith('index.'));
  assert.deepEqual(leftovers, [], 'temporary index files left behind');
});

test('review: hook still records a checkpoint when the agent writes the stdin payload 100 ms after spawning it', async () => {
  // Node parents (Claude Code, Gemini CLI) hand the hook a non-blocking pipe.
  // fs.readFileSync(0) then throws EAGAIN if the payload is not there yet.
  const dir = makeRepo();
  const payload = fixture('claude-user-prompt-submit.json', { __CWD__: dir, __PROMPT__: 'late payload' });
  const r = await new Promise((resolve) => {
    const p = spawn(process.execPath, [CLI, 'hook', 'claude'], { cwd: dir });
    let errOut = '';
    p.stderr.on('data', (d) => (errOut += d));
    p.on('close', (code) => resolve({ code, errOut }));
    setTimeout(() => p.stdin.end(payload), 100);
  });
  assert.equal(r.code, 0);
  assert.equal(r.errOut, '', r.errOut);
  assert.equal(listCheckpoints(openRepo(dir)).length, 1, 'no checkpoint was recorded');
});

test('review: .gitignore loosened between snapshots: newly visible untracked files are not deleted by undo', async () => {
  const dir = makeRepo();
  write(dir, 'node_modules/dep/index.js', 'dependency\n');
  turn(dir, 'edit gitignore', () => write(dir, '.gitignore', '*.log\n'));
  const r = await undo(dir);
  assert.equal(r.code, 0);
  assert.equal(read(dir, 'node_modules/dep/index.js'), 'dependency\n', `undo deleted node_modules:\n${r.output}`);
});

test('review: undo of a turn that only touched ignored files reports nothing to do and changes nothing', async () => {
  const dir = makeRepo();
  write(dir, 'app.log', 'old\n');
  turn(dir, 'logs only', () => write(dir, 'app.log', 'new\n'));
  const r = await undo(dir);
  assert.equal(r.code, 0);
  assert.match(r.output, /Nothing to change/);
  assert.equal(read(dir, 'app.log'), 'new\n');
});

test('review: a pre-existing empty directory survives undo of a turn that added a file into it', async () => {
  const dir = makeRepo();
  fs.mkdirSync(path.join(dir, 'uploads'));
  turn(dir, 'add file to uploads', () => write(dir, 'uploads/a.txt', 'a\n'));
  assert.equal((await undo(dir)).code, 0);
  assert.equal(exists(dir, 'uploads'), true, 'user\'s empty directory was removed');
});

test('review: undo refuses cleanly with no terminal and no --yes (changes nothing)', async () => {
  const dir = makeRepo();
  turn(dir, 'x', () => write(dir, 'x.txt', 'x\n'));
  const r = await quiet(() => cmdUndo({ cwd: dir, n: 1 }));
  assert.equal(r.code, 1);
  assert.equal(read(dir, 'x.txt'), 'x\n');
  assert.equal(listCheckpoints(openRepo(dir)).filter((c) => c.kind === 'undo').length, 0);
});
