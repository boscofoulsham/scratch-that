import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeRepo, tmpDir, fixture, write } from './helpers.js';
import { mergeHooks, installHooks, isOurHook } from '../src/init.js';

const CMD = 'node "/opt/scratch-that/bin/scratch-that.js"';

function withHome(fn) {
  const home = tmpDir('scratch-that-home-');
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, CODEX_HOME: process.env.CODEX_HOME };
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  delete process.env.CODEX_HOME;
  try {
    return fn(home);
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

test('mergeHooks keeps existing hooks and settings, and is idempotent', () => {
  const existing = JSON.parse(fixture('claude-settings.json'));
  const events = {
    UserPromptSubmit: { hooks: [{ type: 'command', command: `${CMD} hook claude`, timeout: 30 }] },
    Stop: { hooks: [{ type: 'command', command: `${CMD} hook claude`, timeout: 30 }] },
  };
  const once = mergeHooks(existing, events);
  const twice = mergeHooks(once, events);
  assert.deepEqual(twice, once);
  assert.deepEqual(once.permissions, existing.permissions);
  assert.equal(once.model, 'opus');
  assert.deepEqual(once.hooks.PostToolUse, existing.hooks.PostToolUse);
  // The user's own UserPromptSubmit hook is still there, ours is added after it.
  assert.equal(once.hooks.UserPromptSubmit.length, 2);
  assert.equal(once.hooks.UserPromptSubmit[0].hooks[0].command, '~/.claude/hooks/log-prompt.sh');
  assert.ok(isOurHook(once.hooks.UserPromptSubmit[1].hooks[0]));
  assert.equal(once.hooks.Stop.length, 1);

  const removed = mergeHooks(once, events, true);
  assert.deepEqual(removed, existing);
});

test('mergeHooks refuses a malformed hooks value', () => {
  assert.throws(() => mergeHooks({ hooks: [] }, { Stop: {} }), /not an object/);
});

test('init writes Claude Code project hooks to .claude/settings.local.json with a backup', () => {
  withHome(() => {
    const dir = makeRepo();
    write(dir, '.claude/settings.local.json', fixture('claude-settings.json'));
    const [r] = installHooks({ cwd: dir, agents: ['claude'], command: CMD });
    assert.equal(r.status, 'installed');
    assert.equal(r.file, path.join(dir, '.claude', 'settings.local.json'));
    assert.ok(r.backup && fs.existsSync(r.backup));
    assert.equal(fs.readFileSync(r.backup, 'utf8'), fixture('claude-settings.json'));
    const s = JSON.parse(fs.readFileSync(r.file, 'utf8'));
    const ours = s.hooks.UserPromptSubmit.at(-1).hooks[0];
    assert.deepEqual(ours, { type: 'command', command: `${CMD} hook claude`, timeout: 30 });
    assert.deepEqual(s.hooks.Stop[0].hooks[0], { type: 'command', command: `${CMD} hook claude`, timeout: 30 });

    const [again] = installHooks({ cwd: dir, agents: ['claude'], command: CMD });
    assert.equal(again.status, 'unchanged');
  });
});

test('init --global writes user-level files for all three agents', () => {
  withHome((home) => {
    const dir = tmpDir(); // does not need to be a repo for --global
    const results = installHooks({ cwd: dir, agents: ['claude', 'codex', 'gemini'], global: true, command: CMD });
    assert.deepEqual(results.map((r) => r.status), ['installed', 'installed', 'installed']);

    const claude = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8'));
    assert.ok(claude.hooks.UserPromptSubmit && claude.hooks.Stop);

    const codex = JSON.parse(fs.readFileSync(path.join(home, '.codex', 'hooks.json'), 'utf8'));
    assert.deepEqual(codex.hooks.UserPromptSubmit[0].hooks[0], {
      type: 'command',
      command: `${CMD} hook codex`,
      timeout: 30,
    });
    assert.ok(codex.hooks.Stop);
    assert.match(results[1].note, /\/hooks/);

    const gemini = JSON.parse(fs.readFileSync(path.join(home, '.gemini', 'settings.json'), 'utf8'));
    assert.deepEqual(gemini.hooks.BeforeAgent[0], {
      matcher: '*',
      hooks: [{ type: 'command', name: 'scratch-that', command: `${CMD} hook gemini`, timeout: 30000 }],
    });
    assert.ok(gemini.hooks.AfterAgent);
  });
});

test('init respects CODEX_HOME', () => {
  withHome(() => {
    const codexHome = tmpDir();
    process.env.CODEX_HOME = codexHome;
    const [r] = installHooks({ cwd: tmpDir(), agents: ['codex'], global: true, command: CMD });
    assert.equal(r.file, path.join(codexHome, 'hooks.json'));
  });
});

test('init --remove takes only our hooks out', () => {
  withHome(() => {
    const dir = makeRepo();
    write(dir, '.claude/settings.local.json', fixture('claude-settings.json'));
    installHooks({ cwd: dir, agents: ['claude'], command: CMD });
    const [r] = installHooks({ cwd: dir, agents: ['claude'], remove: true, command: CMD });
    assert.equal(r.status, 'removed');
    const s = JSON.parse(fs.readFileSync(path.join(dir, '.claude', 'settings.local.json'), 'utf8'));
    assert.deepEqual(s, JSON.parse(fixture('claude-settings.json')));
  });
});

test('init --dry-run writes nothing; unparseable settings are left alone', () => {
  withHome(() => {
    const dir = makeRepo();
    const [r] = installHooks({ cwd: dir, agents: ['claude'], dryRun: true, command: CMD });
    assert.equal(r.status, 'installed');
    assert.equal(fs.existsSync(r.file), false);

    write(dir, '.gemini/settings.json', '{ // comment\n "a": 1 }');
    const [bad] = installHooks({ cwd: dir, agents: ['gemini'], command: CMD });
    assert.equal(bad.status, 'error');
    assert.equal(fs.readFileSync(path.join(dir, '.gemini/settings.json'), 'utf8'), '{ // comment\n "a": 1 }');
  });
});

test('project init outside a git repo is refused', () => {
  withHome(() => {
    assert.throws(() => installHooks({ cwd: tmpDir(), agents: ['claude'], command: CMD }), /not inside a git repository/);
  });
});

test('hooks written under the old name (agent-ctrlz) are replaced by init and removed by --remove', () => {
  const old = { type: 'command', command: "node '/opt/agent-ctrlz/bin/agent-ctrlz.js' hook claude", timeout: 30 };
  const settings = { hooks: { UserPromptSubmit: [{ hooks: [old] }], Stop: [{ hooks: [old] }] } };
  const events = {
    UserPromptSubmit: { hooks: [{ type: 'command', command: `${CMD} hook claude`, timeout: 30 }] },
    Stop: { hooks: [{ type: 'command', command: `${CMD} hook claude`, timeout: 30 }] },
  };
  const next = mergeHooks(settings, events);
  assert.deepEqual(next.hooks.UserPromptSubmit, [events.UserPromptSubmit]);
  assert.deepEqual(next.hooks.Stop, [events.Stop]);
  assert.deepEqual(mergeHooks(settings, events, true), {});
});
