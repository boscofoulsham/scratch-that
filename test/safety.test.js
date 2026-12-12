// Tests for the data-safety fixes made after the independent review.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { makeRepo, write, read, exists, g, tmpDir, cli, ROOT, tree } from './helpers.js';
import { openRepo, listCheckpoints, snapshot } from '../src/repo.js';
import { handleHook } from '../src/hook.js';
import { cmdUndo, cmdRedo } from '../src/commands.js';
import { installHooks, shQuote } from '../src/init.js';

const T = { timeout: 60000 };

const quiet = async (fn) => {
  const o = process.stdout.write;
  const e = process.stderr.write;
  const buf = [];
  process.stdout.write = (s) => (buf.push(String(s)), true);
  process.stderr.write = (s) => (buf.push(String(s)), true);
  try {
    return { code: await fn(), output: buf.join('') };
  } finally {
    process.stdout.write = o;
    process.stderr.write = e;
  }
};

let id = 0;
function turn(dir, prompt, edits) {
  const base = { session_id: 's', prompt_id: `q${++id}`, cwd: dir };
  handleHook('claude', { ...base, hook_event_name: 'UserPromptSubmit', prompt });
  edits();
  handleHook('claude', { ...base, hook_event_name: 'Stop' });
}

function inSomeCheckpoint(dir, rel, content) {
  return listCheckpoints(openRepo(dir)).some((cp) => {
    const r = spawnSync('git', ['cat-file', '-p', `${cp.tree}:${rel}`], { cwd: dir, encoding: 'utf8' });
    return r.status === 0 && r.stdout === content;
  });
}

test('dir -> file over ignored files: refused by default, saved then replaced with --force, redo brings it back', T, async () => {
  const dir = makeRepo();
  write(dir, 'data', 'plain file\n');
  turn(dir, 'make data a folder', () => {
    fs.rmSync(path.join(dir, 'data'));
    write(dir, 'data/rows.csv', 'a,b\n');
  });
  write(dir, 'data/run.log', 'ignored log\n');

  const refused = await quiet(() => cmdUndo({ cwd: dir, yes: true }));
  assert.equal(refused.code, 1);
  assert.match(refused.output, /Refusing/);
  assert.match(refused.output, /--force/);
  assert.equal(read(dir, 'data/run.log'), 'ignored log\n');

  const forced = await quiet(() => cmdUndo({ cwd: dir, yes: true, force: true }));
  assert.equal(forced.code, 0, forced.output);
  assert.equal(read(dir, 'data'), 'plain file\n');
  assert.ok(inSomeCheckpoint(dir, 'data/run.log', 'ignored log\n'), 'ignored file was not saved before removal');

  const back = await quiet(() => cmdRedo({ cwd: dir, yes: true }));
  assert.equal(back.code, 0, back.output);
  assert.equal(read(dir, 'data/run.log'), 'ignored log\n');
  assert.equal(read(dir, 'data/rows.csv'), 'a,b\n');
});

test('a folder holding a nested repo is never replaced, even with --force', T, async () => {
  const dir = makeRepo();
  write(dir, 'vendor', 'placeholder\n');
  turn(dir, 'nested', () => {
    fs.rmSync(path.join(dir, 'vendor'));
    fs.mkdirSync(path.join(dir, 'vendor/lib'), { recursive: true });
    g(path.join(dir, 'vendor/lib'), 'init', '-q');
    write(dir, 'vendor/lib/x.js', 'x\n');
  });
  const r = await quiet(() => cmdUndo({ cwd: dir, yes: true, force: true }));
  assert.equal(r.code, 1);
  assert.match(r.output, /nested git repo/);
  assert.ok(exists(dir, 'vendor/lib/.git'));
  assert.equal(read(dir, 'vendor/lib/x.js'), 'x\n');
});

test('an ignored file where the target has a folder is saved before it is replaced', T, async () => {
  const dir = makeRepo();
  write(dir, 'logs/keep.txt', 'k\n');
  turn(dir, 'drop logs dir', () => fs.rmSync(path.join(dir, 'logs'), { recursive: true }));
  write(dir, 'logs', 'now an ignored file?\n');
  write(dir, '.gitignore', 'node_modules/\n*.log\nlogs\n');
  const r = await quiet(() => cmdUndo({ cwd: dir, yes: true }));
  assert.equal(r.code, 0, r.output);
  assert.equal(read(dir, 'logs/keep.txt'), 'k\n');
  assert.ok(inSomeCheckpoint(dir, 'logs', 'now an ignored file?\n'));
});

test('undo N means turn #N from list, even after a step-back undo', T, async () => {
  const dir = makeRepo();
  for (let i = 1; i <= 4; i++) turn(dir, `t${i}`, () => write(dir, 'n.txt', `${i}\n`));
  await quiet(() => cmdUndo({ cwd: dir, yes: true })); // before turn #1 (t4)
  assert.equal(read(dir, 'n.txt'), '3\n');
  const r = await quiet(() => cmdUndo({ cwd: dir, n: 3, yes: true })); // before turn #3 (t2)
  assert.match(r.output, /before turn #3 .*"t2"/);
  assert.equal(read(dir, 'n.txt'), '1\n');
  await quiet(() => cmdUndo({ cwd: dir, yes: true })); // one more step: before t1
  assert.equal(exists(dir, 'n.txt'), false);
});

test('undo flags files changed after the last agent turn', T, async () => {
  const dir = makeRepo();
  turn(dir, 'agent', () => write(dir, 'agent.txt', 'a\n'));
  write(dir, 'mine.txt', 'mine\n');
  const r = await quiet(() => cmdUndo({ cwd: dir, yes: true, dryRun: true }));
  assert.match(r.output, /delete\s+mine\.txt\s+\(changed after the last agent turn\)/);
  assert.doesNotMatch(r.output, /agent\.txt\s+\(changed after/);
});

test('a second undo/redo while one is running is refused', T, async () => {
  const dir = makeRepo();
  turn(dir, 'x', () => write(dir, 'x.txt', 'x\n'));
  const repo = openRepo(dir);
  fs.mkdirSync(repo.stateDir, { recursive: true });
  // A live holder (this very process) blocks; see the next test for a dead one.
  fs.writeFileSync(path.join(repo.stateDir, 'apply.lock'), JSON.stringify({ pid: process.pid, time: Date.now() }));
  await assert.rejects(() => quiet(() => cmdUndo({ cwd: dir, yes: true })), /another scratch-that/);
  assert.equal(read(dir, 'x.txt'), 'x\n');
  fs.rmSync(path.join(repo.stateDir, 'apply.lock'));
  assert.equal((await quiet(() => cmdUndo({ cwd: dir, yes: true }))).code, 0);
});

test('hook exits 1 with a short message (never 2) when the checkpoint fails', { ...T, skip: process.platform === 'win32' }, () => {
  const dir = makeRepo();
  const shim = tmpDir();
  const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  fs.writeFileSync(
    path.join(shim, 'git'),
    `#!/bin/sh\ncase "$*" in *write-tree*) echo "fatal: disk full" >&2; exit 128;; esac\nexec "${realGit}" "$@"\n`,
  );
  fs.chmodSync(path.join(shim, 'git'), 0o755);
  const r = cli(['hook', 'claude'], {
    cwd: dir,
    input: JSON.stringify({ hook_event_name: 'UserPromptSubmit', cwd: dir, session_id: 's', prompt: 'p' }),
    env: { PATH: `${shim}${path.delimiter}${process.env.PATH}` },
  });
  assert.equal(r.code, 1);
  assert.equal(r.stdout, '');
  assert.match(r.stderr, /^scratch-that: checkpoint failed: .*disk full/);
  assert.equal(r.stderr.trim().split('\n').length, 1);
});

test('init: local settings kept out of git, backups inside .git, --remove deletes a file it emptied', T, () => {
  const home = tmpDir();
  const saved = process.env.HOME;
  process.env.HOME = home;
  try {
    const dir = makeRepo();
    const [a] = installHooks({ cwd: dir, agents: ['claude'], command: 'scratch-that' });
    assert.equal(a.excluded, true);
    assert.match(read(dir, '.git/info/exclude'), /^\/\.claude\/settings\.local\.json$/m);
    assert.equal(g(dir, 'status', '--porcelain', '--untracked-files=all').trim(), '');
    const [b] = installHooks({ cwd: dir, agents: ['claude'], remove: true, command: 'scratch-that' });
    assert.equal(b.deletedFile, true);
    assert.equal(exists(dir, '.claude/settings.local.json'), false);
    assert.ok(b.backup.startsWith(path.join(dir, '.git', 'scratch-that', 'backups')));
    assert.ok(fs.existsSync(b.backup));
  } finally {
    process.env.HOME = saved;
  }
});

test('init: hook command survives odd characters in the install path', { ...T, skip: process.platform === 'win32' }, () => {
  for (const s of ["/tmp/it's here/$HOME/`x`/a b"]) {
    const r = spawnSync('sh', ['-c', `printf %s ${shQuote(s)}`], { encoding: 'utf8' });
    assert.equal(r.stdout, s);
  }
});

test('init --dry-run says nothing about using the agent; missing agent folders are reported', T, () => {
  const home = tmpDir();
  const dir = makeRepo();
  const r = cli(['init', '--dry-run'], { cwd: dir, env: { HOME: home, USERPROFILE: home } });
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /No ~\/\.claude, ~\/\.codex or ~\/\.gemini folder found/);
  assert.match(r.stdout, /would add hooks/);
  assert.doesNotMatch(r.stdout, /Now use your agent/);
});

test('the hook command written by init works when the package lives under a path with spaces and quotes', { ...T, skip: process.platform === 'win32' }, () => {
  const odd = path.join(tmpDir(), "it's a $dir");
  fs.mkdirSync(odd);
  for (const d of ['bin', 'src']) fs.cpSync(path.join(ROOT, d), path.join(odd, d), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(odd, 'package.json'));
  const home = tmpDir();
  const dir = makeRepo();
  const init = spawnSync(process.execPath, [path.join(odd, 'bin', 'scratch-that.js'), 'init', '--agent', 'claude'], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, HOME: home },
  });
  assert.equal(init.status, 0, init.stderr);
  const settings = JSON.parse(read(dir, '.claude/settings.local.json'));
  const cmd = settings.hooks.UserPromptSubmit[0].hooks[0].command;
  const r = spawnSync(cmd, {
    shell: true,
    cwd: dir,
    input: JSON.stringify({ hook_event_name: 'UserPromptSubmit', cwd: dir, session_id: 's', prompt: 'q' }),
    encoding: 'utf8',
  });
  assert.equal(r.status, 0, `${cmd}\n${r.stderr}`);
  assert.equal(listCheckpoints(openRepo(dir)).length, 1);
});

test('files changed while the plan is on screen: nothing is applied and the user is told', T, async () => {
  const dir = makeRepo();
  turn(dir, 'agent edit', () => write(dir, 'src/app.js', 'console.log("agent");\n'));
  const o = process.stdout.write;
  const e = process.stderr.write;
  let edited = false;
  const buf = [];
  process.stdout.write = (s) => {
    buf.push(String(s));
    if (!edited && /will change/.test(String(s))) {
      edited = true;
      write(dir, 'late.txt', 'written while the prompt was open\n');
    }
    return true;
  };
  process.stderr.write = (s) => (buf.push(String(s)), true);
  let code;
  try {
    code = await cmdUndo({ cwd: dir, yes: true });
  } finally {
    process.stdout.write = o;
    process.stderr.write = e;
  }
  assert.equal(code, 1);
  assert.match(buf.join(''), /Files changed while waiting/);
  assert.equal(read(dir, 'src/app.js'), 'console.log("agent");\n');
  assert.equal(read(dir, 'late.txt'), 'written while the prompt was open\n');
  assert.equal(listCheckpoints(openRepo(dir)).filter((c) => c.kind === 'undo').length, 0);
});

test('git errors other than "not a repo" (dubious ownership) are shown, not hidden', { ...T, skip: process.getuid?.() !== 0 }, () => {
  // Only root can hand a repo to another user to trigger git's ownership check.
  const dir = makeRepo();
  execFileSync('chown', ['-R', 'nobody', dir]);
  const r = cli(['list'], { cwd: dir });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /dubious ownership/);
  assert.doesNotMatch(r.stderr, /not inside a git repository/);
});

test('a file put back while .gitignore hides it is still tracked by later checkpoints', T, async () => {
  const dir = makeRepo();
  turn(dir, 'add win', () => write(dir, 'win.txt', 'x\r\ny\r\n'));
  turn(dir, 'ignore txt', () => write(dir, '.gitignore', '*.txt\n'));
  await quiet(() => cmdUndo({ cwd: dir, n: 2, yes: true }));
  assert.equal(exists(dir, 'win.txt'), false);
  const r = await quiet(() => cmdRedo({ cwd: dir, yes: true }));
  assert.doesNotMatch(r.output, /could not be restored/);
  assert.ok(fs.readFileSync(path.join(dir, 'win.txt')).equals(Buffer.from('x\r\ny\r\n')));
  // The agent now breaks the (ignored) file; undo must still bring it back.
  turn(dir, 'break win', () => write(dir, 'win.txt', 'broken\n'));
  await quiet(() => cmdUndo({ cwd: dir, yes: true }));
  assert.ok(fs.readFileSync(path.join(dir, 'win.txt')).equals(Buffer.from('x\r\ny\r\n')));
});

test('hook does not hang when the agent never closes stdin', { ...T, skip: process.platform === 'win32' }, async () => {
  const dir = makeRepo();
  const { spawn } = await import('node:child_process');
  const started = Date.now();
  const code = await new Promise((resolve) => {
    const p = spawn(process.execPath, [path.join(ROOT, 'bin', 'scratch-that.js'), 'hook', 'claude'], {
      cwd: dir,
      env: { ...process.env, SCRATCH_THAT_STDIN_TIMEOUT_MS: '500' },
    });
    p.stdin.write(JSON.stringify({ hook_event_name: 'UserPromptSubmit', cwd: dir, session_id: 's', prompt: 'open pipe' }));
    // never call p.stdin.end()
    const kill = setTimeout(() => p.kill(), 20000);
    p.on('close', (c) => {
      clearTimeout(kill);
      resolve(c);
    });
  });
  assert.equal(code, 0);
  assert.ok(Date.now() - started < 15000, 'hook hung waiting for stdin');
  assert.equal(listCheckpoints(openRepo(dir)).length, 1);
});

test('a lock left by a process that no longer exists does not block redo', T, async () => {
  const dir = makeRepo();
  turn(dir, 'x', () => write(dir, 'x.txt', 'x\n'));
  const repo = openRepo(dir);
  // Find a PID that is not running.
  let dead = 4194000;
  for (;;) {
    try {
      process.kill(dead, 0);
      dead--;
    } catch (e) {
      if (e.code === 'ESRCH') break;
      dead--;
    }
  }
  fs.mkdirSync(repo.stateDir, { recursive: true });
  fs.writeFileSync(path.join(repo.stateDir, 'apply.lock'), JSON.stringify({ pid: dead, time: Date.now() }));
  const r = await quiet(() => cmdUndo({ cwd: dir, yes: true }));
  assert.equal(r.code, 0, r.output);
  assert.equal(exists(dir, 'x.txt'), false);
});

test('the final check refuses when a file changes after it was saved', T, async () => {
  const { plan, verifyRecoverable } = await import('../src/restore.js');
  const { snapshot } = await import('../src/repo.js');
  const dir = makeRepo();
  turn(dir, 'edit', () => write(dir, 'src/app.js', 'agent\n'));
  const repo = openRepo(dir);
  const target = listCheckpoints(repo).find((c) => c.kind === 'turn-start').tree;
  const snap = snapshot(repo);
  const p = plan(repo, snap.tree, target);
  assert.deepEqual(verifyRecoverable(repo, snap.tree, p), []);
  write(dir, 'src/app.js', 'agenT\n'); // same size, different bytes
  assert.deepEqual(verifyRecoverable(repo, snap.tree, p), ['src/app.js (changed after it was saved)']);
  write(dir, 'src/new.log', 'x'); // not part of the plan: irrelevant
  write(dir, 'src/app.js', 'agent\n');
  assert.deepEqual(verifyRecoverable(repo, snap.tree, p), []);
});

test('undo leaves files inside a nested repo alone and says so', T, async () => {
  const dir = makeRepo();
  write(dir, 'scratch/notes.txt', 'v1\n');
  turn(dir, 'agent edits notes, then git-inits scratch', () => {
    write(dir, 'scratch/notes.txt', 'v2\n');
    g(path.join(dir, 'scratch'), 'init', '-q');
    write(dir, 'top.txt', 'top\n');
  });
  const r = await quiet(() => cmdUndo({ cwd: dir, yes: true }));
  assert.equal(r.code, 0, r.output);
  assert.match(r.output, /Not touching 1 path\(s\)/);
  assert.match(r.output, /scratch\/notes\.txt\s+\(inside the nested git repo scratch\)/);
  assert.equal(read(dir, 'scratch/notes.txt'), 'v2\n');
  assert.equal(exists(dir, 'top.txt'), false);
});

test('hook reports a payload that never completes (exit 1, one stderr line)', { ...T, skip: process.platform === 'win32' }, async () => {
  const dir = makeRepo();
  const { spawn } = await import('node:child_process');
  const res = await new Promise((resolve) => {
    const p = spawn(process.execPath, [path.join(ROOT, 'bin', 'scratch-that.js'), 'hook', 'claude'], {
      cwd: dir,
      env: { ...process.env, SCRATCH_THAT_STDIN_TIMEOUT_MS: '300' },
    });
    let errOut = '';
    p.stderr.on('data', (d) => (errOut += d));
    p.stdin.write('{"hook_event_name": "UserPromptSubmit", "cwd": '); // never finished
    p.on('close', (code) => resolve({ code, errOut }));
  });
  assert.equal(res.code, 1);
  assert.match(res.errOut, /no complete hook payload/);
  assert.equal(listCheckpoints(openRepo(dir)).length, 0);
});

test('list | head does not crash with EPIPE', { ...T, skip: process.platform === 'win32' }, () => {
  const dir = makeRepo();
  for (let i = 0; i < 40; i++) turn(dir, `turn ${i}`, () => write(dir, 'n.txt', `${i}\n`));
  const r = spawnSync('sh', ['-c', `"${process.execPath}" "${path.join(ROOT, 'bin', 'scratch-that.js')}" list --limit 40 | head -1`], {
    cwd: dir,
    encoding: 'utf8',
  });
  assert.equal(r.status, 0);
  assert.doesNotMatch(r.stderr, /EPIPE|at /);
});

test('temp index files from killed runs are cleaned up', T, () => {
  const dir = makeRepo();
  const repo = openRepo(dir);
  fs.mkdirSync(repo.stateDir, { recursive: true });
  const stale = path.join(repo.stateDir, 'index.4194303.deadbeef');
  fs.writeFileSync(stale, 'x');
  snapshot(repo);
  assert.equal(fs.existsSync(stale), false);
});

test('a re-added worktree with the same name gets a new timeline; a moved one keeps it', T, () => {
  const dir = makeRepo();
  const base = tmpDir();
  const wt = path.join(base, 'feature');
  g(dir, 'worktree', 'add', '-q', '-b', 'a', wt);
  const k1 = openRepo(wt).refPrefix;
  const moved = path.join(base, 'feature-moved');
  g(dir, 'worktree', 'move', wt, moved);
  assert.equal(openRepo(moved).refPrefix, k1);
  g(dir, 'worktree', 'remove', '--force', moved);
  g(dir, 'worktree', 'add', '-q', '-b', 'b', wt);
  assert.notEqual(openRepo(wt).refPrefix, k1);
});

test('a write that sneaks in after the last re-check is caught by the final byte check', { ...T, skip: process.platform === 'win32' }, async () => {
  const dir = makeRepo();
  turn(dir, 'edit', () => write(dir, 'src/app.js', 'agent\n'));
  // A git shim that edits the file while the safety checkpoint is being
  // written (after the post-prompt re-check, before anything is applied).
  const shim = tmpDir();
  const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  fs.writeFileSync(
    path.join(shim, 'git'),
    `#!/bin/sh\ncase "$*" in *commit-tree*) printf 'RACE\\n' > "${path.join(dir, 'src/app.js')}";; esac\nexec "${realGit}" "$@"\n`,
  );
  fs.chmodSync(path.join(shim, 'git'), 0o755);
  const oldPath = process.env.PATH;
  process.env.PATH = `${shim}${path.delimiter}${oldPath}`;
  let r;
  try {
    r = await quiet(() => cmdUndo({ cwd: dir, yes: true }));
  } finally {
    process.env.PATH = oldPath;
  }
  assert.equal(r.code, 1, r.output);
  assert.match(r.output, /src\/app\.js \(changed after it was saved\)/);
  assert.equal(read(dir, 'src/app.js'), 'RACE\n');
});

test('Ctrl+C from the terminal (whole process group) during apply: the step finishes and redo works', { ...T, skip: process.platform === 'win32' }, async () => {
  const { spawn } = await import('node:child_process');
  const dir = makeRepo();
  // The undo has to write thousands of files back (git checkout-index), so
  // the signal lands while git is writing.
  for (let i = 0; i < 6000; i++) write(dir, `gen/f${i}.txt`, `c${i}\n`);
  const before = tree(dir);
  turn(dir, 'big', () => {
    fs.rmSync(path.join(dir, 'gen'), { recursive: true });
    write(dir, 'src/app.js', 'agent\n');
  });
  const after = tree(dir);
  const sd = path.join(dir, '.git', 'scratch-that');
  const p = spawn(process.execPath, [path.join(ROOT, 'bin', 'scratch-that.js'), 'undo', '--yes'], {
    cwd: dir,
    stdio: 'ignore',
    detached: true, // own process group, like a terminal job
  });
  await new Promise((resolve) => {
    const iv = setInterval(() => {
      if (fs.existsSync(path.join(dir, 'gen'))) {
        clearInterval(iv);
        setTimeout(() => {
          try {
            process.kill(-p.pid, 'SIGINT'); // what Ctrl+C does
          } catch {
            /* already done */
          }
        }, 5);
      }
    }, 1);
    p.on('exit', () => {
      clearInterval(iv);
      resolve();
    });
  });
  assert.deepEqual(tree(dir), before, 'undo did not finish as one step');
  assert.equal(fs.existsSync(path.join(sd, 'apply.lock')), false, 'lock left behind');
  const r = cli(['redo', '--yes'], { cwd: dir });
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(tree(dir), after);
});

test('rules in .git/info/attributes do not change the bytes a snapshot stores', T, async () => {
  const dir = makeRepo();
  fs.writeFileSync(path.join(dir, '.git', 'info', 'attributes'), '*.txt text eol=lf\n*.dat filter=nope\n');
  write(dir, 'win.txt', 'line1\r\nline2\r\n');
  write(dir, 'blob.dat', 'a\r\nb\r\n');
  const bytes = fs.readFileSync(path.join(dir, 'win.txt'));
  turn(dir, 'edit both', () => {
    write(dir, 'win.txt', 'agent\r\n');
    write(dir, 'blob.dat', 'agent\r\n');
  });
  const cp = listCheckpoints(openRepo(dir)).find((c) => c.kind === 'turn-start');
  assert.equal(execFileSync('git', ['cat-file', 'blob', `${cp.tree}:win.txt`], { cwd: dir, encoding: 'utf8' }), 'line1\r\nline2\r\n');
  const r = await quiet(() => cmdUndo({ cwd: dir, yes: true }));
  assert.equal(r.code, 0, r.output);
  assert.ok(fs.readFileSync(path.join(dir, 'win.txt')).equals(bytes));
  assert.equal(read(dir, 'blob.dat'), 'a\r\nb\r\n');
  const r2 = await quiet(() => cmdRedo({ cwd: dir, yes: true }));
  assert.equal(r2.code, 0, r2.output);
  assert.equal(read(dir, 'win.txt'), 'agent\r\n');
});

test('a file stored differently from its bytes on disk: refused with the reason, and --force moves it aside instead of losing it', { ...T, skip: process.platform === 'win32' }, async () => {
  const dir = makeRepo();
  write(dir, 'notes.txt', 'v1\n');
  turn(dir, 'edit notes', () => write(dir, 'notes.txt', 'agent\n'));
  write(dir, 'notes.txt', 'USER WORK\n');
  const stale = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: dir, input: 'agent\n', encoding: 'utf8' }).trim();
  // Every snapshot stores notes.txt as the stale blob (like a clean filter would).
  const shim = tmpDir();
  const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  fs.writeFileSync(
    path.join(shim, 'git'),
    `#!/bin/sh\ncase "$*" in *write-tree*) case "$GIT_INDEX_FILE" in */index.*) "${realGit}" update-index --cacheinfo 100644,${stale},notes.txt;; esac;; esac\nexec "${realGit}" "$@"\n`,
  );
  fs.chmodSync(path.join(shim, 'git'), 0o755);
  const oldPath = process.env.PATH;
  process.env.PATH = `${shim}${path.delimiter}${oldPath}`;
  let r;
  let forced;
  try {
    r = await quiet(() => cmdUndo({ cwd: dir, yes: true }));
    forced = await quiet(() => cmdUndo({ cwd: dir, yes: true, force: true }));
  } finally {
    process.env.PATH = oldPath;
  }
  assert.equal(r.code, 1, r.output);
  assert.match(r.output, /notes\.txt \(changed after it was saved\)/);
  assert.match(r.output, /These files are not changing, so git stored them differently/);
  assert.match(r.output, /Re-run with --force/);
  assert.equal(forced.code, 0, forced.output);
  assert.equal(read(dir, 'notes.txt'), 'v1\n');
  assert.match(forced.output, /moved aside, not overwritten, and saved as checkpoint \d+/);
  assert.ok(inSomeCheckpoint(dir, 'notes.txt', 'USER WORK\n'), 'USER WORK was lost');
});

test('a file only ignored now, saved by a tool while the question is open, stops the apply (the plan changed)', T, async () => {
  const dir = makeRepo();
  write(dir, 'res.log', 'tracked log\n');
  g(dir, 'add', '-f', 'res.log');
  g(dir, 'commit', '-qm', 'log');
  turn(dir, 'delete the log', () => fs.rmSync(path.join(dir, 'res.log')));
  g(dir, 'rm', '-q', '--cached', 'res.log'); // ignored and untracked from now on
  // Undo plans to create res.log. While the question is open a tool writes
  // it: it is ignored, so the snapshot is the same, but undo would now
  // overwrite a file that is in no checkpoint.
  let fired = false;
  const w = process.stdout.write;
  const r = await quiet(async () => {
    const q = process.stdout.write;
    process.stdout.write = (s) => {
      if (!fired && /will change/.test(String(s))) {
        fired = true;
        write(dir, 'res.log', 'USER LOG\n');
      }
      return q(s);
    };
    try {
      return await cmdUndo({ cwd: dir, yes: true });
    } finally {
      process.stdout.write = q;
    }
  });
  process.stdout.write = w;
  assert.ok(fired);
  assert.equal(r.code, 1, r.output);
  assert.match(r.output, /Files changed while waiting/);
  assert.equal(read(dir, 'res.log'), 'USER LOG\n');
});

const nonRoot = process.platform !== 'win32' && process.getuid?.() !== 0;

test('folders that cannot be written or read are refused up front, before anything changes', { ...T, skip: !nonRoot }, async () => {
  const dir = makeRepo();
  write(dir, 'data/a.txt', 'v1\n');
  write(dir, 'thing', 'a file\n');
  turn(dir, 'edit', () => {
    write(dir, 'data/a.txt', 'agent\n');
    write(dir, 'top.txt', 'new\n');
    fs.rmSync(path.join(dir, 'thing'));
    write(dir, 'thing/inner.txt', 'now a folder\n');
  });
  for (const [folder, mode] of [['data', 0o500], ['thing', 0o000]]) {
    fs.chmodSync(path.join(dir, folder), mode);
    let r;
    try {
      r = await quiet(() => cmdUndo({ cwd: dir, yes: true }));
    } finally {
      fs.chmodSync(path.join(dir, folder), 0o755);
    }
    assert.equal(r.code, 1, r.output);
    assert.match(r.output, new RegExp(`${folder} is a folder you can't write to|${folder} is a folder that can't be read`));
    assert.equal(read(dir, 'top.txt'), 'new\n', 'something changed before the refusal');
    assert.equal(read(dir, 'data/a.txt'), 'agent\n');
  }
});

test('hook with its payload in a file (stdin redirected): stdin stays open, so git pipes never get fd 0', { ...T, skip: process.platform === 'win32' }, () => {
  const dir = makeRepo();
  const payload = path.join(tmpDir(), 'payload.json');
  fs.writeFileSync(payload, JSON.stringify({ hook_event_name: 'UserPromptSubmit', cwd: dir, session_id: 's', prompt: 'from a file' }));
  // Reads the payload as the hook does, then checks fd 0 and runs git (which
  // aborted on Node 24 / macOS when fd 0 had been closed by destroy()).
  const script = path.join(tmpDir(), 'stdin-check.mjs');
  fs.writeFileSync(
    script,
    `import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { readStdin } from ${JSON.stringify(new URL(`file://${path.join(ROOT, 'src', 'hook.js')}`).href)};
const { text } = await readStdin();
await new Promise((r) => setTimeout(r, 100));
let fd0 = 'open';
try { fs.fstatSync(0); } catch (e) { fd0 = e.code; }
const g = spawnSync('git', ['--version'], { encoding: 'utf8' });
console.log(JSON.stringify({ len: text.length, fd0, git: g.status }));
`,
  );
  const r = spawnSync('sh', ['-c', `"${process.execPath}" "${script}" < "${payload}"`], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), { len: fs.statSync(payload).size, fd0: 'open', git: 0 });
  const h = spawnSync('sh', ['-c', `"${process.execPath}" "${path.join(ROOT, 'bin', 'scratch-that.js')}" hook claude < "${payload}"`], { cwd: dir, encoding: 'utf8' });
  assert.equal(h.status, 0, h.stderr);
  assert.equal(listCheckpoints(openRepo(dir)).length, 1);
});
