import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeRepo, tmpDir, cli, write, exists, read } from './helpers.js';
import { openRepo, listCheckpoints } from '../src/repo.js';
import { watch } from '../src/watch.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(pred, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (pred()) return true;
    await sleep(25);
  }
  throw new Error('timed out');
}

test('watch records one turn per burst and ignores its own undo', { timeout: 30000 }, async () => {
  const dir = makeRepo();
  const repo = openRepo(dir);
  const ctl = new AbortController();
  const events = [];
  const running = watch(repo, { interval: 40, quiet: 200, signal: ctl.signal, onEvent: (e) => events.push(e.type) });
  await waitFor(() => events.includes('ready'));

  // Burst 1: several writes close together.
  write(dir, 'a.txt', '1\n');
  await sleep(60);
  write(dir, 'b.txt', '1\n');
  await waitFor(() => events.filter((e) => e === 'turn-end').length === 1);

  // Burst 2.
  write(dir, 'a.txt', '22\n');
  await waitFor(() => events.filter((e) => e === 'turn-end').length === 2);

  // Undo through the CLI while watch runs: should be adopted, not recorded.
  const u = cli(['undo', '-y'], { cwd: dir });
  assert.equal(u.code, 0, u.stderr);
  assert.equal(read(dir, 'a.txt'), '1\n');
  await waitFor(() => events.includes('adopted'));
  await sleep(300);
  ctl.abort();
  await running;

  const turns = listCheckpoints(repo).filter((c) => c.kind === 'turn-start');
  assert.equal(turns.length, 2);
  assert.ok(turns.every((t) => t.agent === 'watch'));

  // A second undo goes back before burst 1.
  cli(['undo', '-y'], { cwd: dir });
  assert.equal(exists(dir, 'a.txt'), false);
  assert.equal(exists(dir, 'b.txt'), false);
});

test('cli: non-git folder is refused with a clear message', () => {
  const r = cli(['list'], { cwd: tmpDir() });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /not inside a git repository/);
  assert.match(r.stderr, /git init/);
});

test('cli: help, version, usage errors', () => {
  const dir = makeRepo();
  assert.match(cli(['--help'], { cwd: dir }).stdout, /undo \[n\]/);
  assert.match(cli(['--version'], { cwd: dir }).stdout, /^\d+\.\d+\.\d+/);
  const bad = cli(['undo', 'zero'], { cwd: dir });
  assert.equal(bad.code, 2);
  assert.match(bad.stderr, /whole number/);
  assert.equal(cli(['frobnicate'], { cwd: dir }).code, 2);
  assert.equal(cli(['list', '--nope'], { cwd: dir }).code, 2);
});

test('cli: empty history and too-far undo are explained', () => {
  const dir = makeRepo();
  const l = cli(['list'], { cwd: dir });
  assert.match(l.stdout, /No checkpoints yet/);
  const u = cli(['undo', '-y'], { cwd: dir });
  assert.equal(u.code, 1);
  cli(['hook', 'claude'], {
    cwd: dir,
    input: JSON.stringify({ hook_event_name: 'UserPromptSubmit', cwd: dir, session_id: 's', prompt: 'p' }),
  });
  const far = cli(['undo', '5', '-y'], { cwd: dir });
  assert.equal(far.code, 1);
  assert.match(far.stderr, /only 1 turn\(s\) recorded/);
});

test('cli: -C runs in another folder; list --all shows checkpoint ids', () => {
  const dir = makeRepo();
  const sub = path.join(dir, 'src');
  cli(['hook', 'claude'], {
    cwd: sub,
    input: JSON.stringify({ hook_event_name: 'UserPromptSubmit', cwd: sub, session_id: 's', prompt: 'from a subdir' }),
  });
  fs.writeFileSync(path.join(sub, 'x.js'), 'x');
  const all = cli(['list', '--all', '-C', dir], { cwd: tmpDir() });
  assert.equal(all.code, 0, all.stderr);
  assert.match(all.stdout, /1\s+turn-start\s+\S+ ago\s+claude\s+"from a subdir"/);
});
