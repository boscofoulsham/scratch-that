// End to end: install hooks with the real CLI, then run the installed hook
// commands the way the agent does (through a shell, JSON payload on stdin,
// project dir as cwd), make edits in between, then undo/redo with the CLI.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { makeRepo, tmpDir, cli, fixture, write, read, exists, userGitState, tree } from './helpers.js';

function runHookCommand(command, payload, cwd, extraEnv = {}) {
  // Claude Code / Codex / Gemini run "command" hooks through a shell, with the
  // event JSON on stdin and the session cwd as working directory.
  const r = spawnSync(command, {
    shell: true,
    cwd,
    input: payload,
    encoding: 'utf8',
    env: { ...process.env, CLAUDE_PROJECT_DIR: cwd, ...extraEnv },
  });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

const payload = (name, cwd, prompt = '') =>
  fixture(name, { __CWD__: JSON.stringify(cwd).slice(1, -1), __PROMPT__: JSON.stringify(prompt).slice(1, -1) });

test('e2e: Claude Code hooks installed by init checkpoint each turn; undo/redo via CLI', { timeout: 60000 }, () => {
  const home = tmpDir('scratch-that-home-');
  const env = { HOME: home, USERPROFILE: home };
  const dir = makeRepo();
  write(dir, 'notes.txt', 'untracked notes\n');
  const gitBefore = userGitState(dir);

  const init = cli(['init', '--agent', 'claude'], { cwd: dir, env });
  assert.equal(init.code, 0, init.stderr);
  assert.match(init.stdout, /Claude Code: added hooks to \.claude[\\/]settings\.local\.json/);

  const settings = JSON.parse(fs.readFileSync(path.join(dir, '.claude', 'settings.local.json'), 'utf8'));
  const startCmd = settings.hooks.UserPromptSubmit[0].hooks[0].command;
  const stopCmd = settings.hooks.Stop[0].hooks[0].command;
  assert.match(startCmd, /scratch-that.* hook claude$/);

  const snapshotAfterInit = tree(dir); // includes the new .claude/settings.local.json

  // Turn 1: prompt arrives, agent edits, Stop fires.
  let r = runHookCommand(startCmd, payload('claude-user-prompt-submit.json', dir, 'Add a "greet" helper\nand use it'), dir);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, '', 'UserPromptSubmit stdout would be injected into the model context');
  write(dir, 'src/greet.js', 'export const greet = (n) => `hi ${n}`;\n');
  write(dir, 'src/app.js', 'import { greet } from "./greet.js";\nconsole.log(greet("v2"));\n');
  fs.rmSync(path.join(dir, 'notes.txt'));
  write(dir, 'node_modules/cache.bin', 'ignored');
  r = runHookCommand(stopCmd, payload('claude-stop.json', dir), dir);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, '');
  const afterTurn1 = tree(dir);

  // Turn 2.
  runHookCommand(startCmd, payload('claude-user-prompt-submit.json', dir, 'delete the readme'), dir);
  fs.rmSync(path.join(dir, 'README.md'));
  runHookCommand(stopCmd, payload('claude-stop.json', dir), dir);

  // list shows both turns with prompts and changed files.
  const list = cli(['list'], { cwd: dir, env });
  assert.equal(list.code, 0, list.stderr);
  assert.match(list.stdout, /1\s+\S+ ago\s+claude\s+1 \(README\.md\)\s+"delete the readme"/);
  assert.match(list.stdout, /2\s+\S+ ago\s+claude\s+3 \(notes\.txt, src\/app\.js, \+1\)\s+"Add a "greet" helper and use it"/);

  // diff 2 shows the patch of turn 2 (the older one).
  const diff = cli(['diff', '2'], { cwd: dir, env });
  assert.match(diff.stdout, /\+export const greet/);

  // Without --yes (no TTY) undo only previews.
  const preview = cli(['undo'], { cwd: dir, env });
  assert.equal(preview.code, 1);
  assert.match(preview.stdout, /create\s+README\.md/);
  assert.equal(exists(dir, 'README.md'), false);

  // undo 2 -> back to before turn 1.
  const u = cli(['undo', '2', '--yes'], { cwd: dir, env });
  assert.equal(u.code, 0, u.stderr);
  const now = tree(dir);
  assert.equal(now['node_modules/cache.bin'], 'ignored'); // ignored files untouched
  delete now['node_modules/cache.bin'];
  assert.deepEqual(now, snapshotAfterInit);
  assert.equal(exists(dir, 'src/greet.js'), false);
  assert.equal(read(dir, 'notes.txt'), 'untracked notes\n');

  // redo puts turn 1 + 2 back; undo then redo once more is stable.
  assert.equal(cli(['redo', '-y'], { cwd: dir, env }).code, 0);
  assert.equal(exists(dir, 'README.md'), false);
  assert.equal(exists(dir, 'src/greet.js'), true);
  assert.equal(cli(['undo', '-y'], { cwd: dir, env }).code, 0);
  const t = tree(dir);
  delete t['.claude/settings.local.json'];
  delete afterTurn1['.claude/settings.local.json'];
  assert.deepEqual(t, afterTurn1);

  // Through all of this the user's HEAD, branch, index and staging are untouched.
  assert.deepEqual(userGitState(dir), gitBefore);
});

test('e2e: Codex and Gemini hook commands', { timeout: 60000 }, () => {
  const home = tmpDir('scratch-that-home-');
  const env = { HOME: home, USERPROFILE: home };
  const dir = makeRepo();
  assert.equal(cli(['init', '--agent', 'codex,gemini'], { cwd: dir, env }).code, 0);
  const codex = JSON.parse(fs.readFileSync(path.join(dir, '.codex', 'hooks.json'), 'utf8'));
  const gemini = JSON.parse(fs.readFileSync(path.join(dir, '.gemini', 'settings.json'), 'utf8'));

  let r = runHookCommand(codex.hooks.UserPromptSubmit[0].hooks[0].command, payload('codex-user-prompt-submit.json', dir, 'codex prompt'), dir);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, '');
  write(dir, 'from-codex.txt', 'c\n');

  r = runHookCommand(gemini.hooks.BeforeAgent[0].hooks[0].command, payload('gemini-before-agent.json', dir, 'gemini prompt'), dir);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout.trim(), '{}', 'Gemini CLI expects JSON-only stdout');
  write(dir, 'from-gemini.txt', 'g\n');

  const list = cli(['list'], { cwd: dir, env });
  assert.match(list.stdout, /gemini\s+1 \(from-gemini\.txt\)\s+"gemini prompt"/);
  assert.match(list.stdout, /codex\s+1 \(from-codex\.txt\)\s+"codex prompt"/);

  cli(['undo', '-y'], { cwd: dir, env });
  assert.equal(exists(dir, 'from-gemini.txt'), false);
  assert.equal(exists(dir, 'from-codex.txt'), true);
});

test('e2e: hook never fails the agent (bad JSON, non-git folder)', () => {
  const dir = tmpDir();
  let r = cli(['hook', 'claude'], { cwd: dir, input: payload('claude-user-prompt-submit.json', dir, 'x') });
  assert.equal(r.code, 0);
  assert.equal(r.stdout, '');
  r = cli(['hook', 'claude'], { cwd: dir, input: '{not json' });
  assert.equal(r.code, 0);
  assert.match(r.stderr, /could not read hook payload/);
  r = cli(['hook', 'gemini'], { cwd: dir, input: '' });
  assert.equal(r.code, 0);
  assert.equal(r.stdout.trim(), '{}');
});
