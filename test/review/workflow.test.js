// Independent review: undo/redo/prune workflows and CLI hardening.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeRepo, write, read, exists, cli } from '../helpers.js';
import { openRepo, listCheckpoints } from '../../src/repo.js';
import { cmdPrune } from '../../src/commands.js';
import { turn, undo, redo, restore, quiet } from './_util.js';

test('review: undo, then user edits, then redo: the edits are saved and restorable by id', async () => {
  const dir = makeRepo();
  turn(dir, 'agent', () => write(dir, 'a.txt', 'agent\n'));
  await undo(dir);
  write(dir, 'b.txt', 'typed after undo\n');
  const r = await redo(dir);
  assert.equal(r.code, 0);
  assert.match(r.output, /saved as a checkpoint/);
  assert.equal(read(dir, 'a.txt'), 'agent\n');
  assert.equal(exists(dir, 'b.txt'), false);
  const saved = listCheckpoints(openRepo(dir)).filter((c) => c.kind === 'redo').pop();
  assert.ok(saved);
  // The redo output should tell the user which id holds their edits.
  assert.match(r.output, new RegExp(`\\b${saved.seq}\\b`), 'redo does not say which checkpoint holds the edits it overwrote');
  await restore(dir, saved.seq);
  assert.equal(read(dir, 'b.txt'), 'typed after undo\n');
});

test('review: prune keeps what redo needs', async () => {
  const dir = makeRepo();
  for (let i = 0; i < 5; i++) turn(dir, `t${i}`, () => write(dir, 'n.txt', `${i}\n`));
  await undo(dir, 5); // back to before t0
  assert.equal(exists(dir, 'n.txt'), false);
  const p = await quiet(() => cmdPrune({ cwd: dir, keep: 1, yes: true }));
  assert.equal(p.code, 0);
  const r = await redo(dir);
  assert.equal(r.code, 0);
  assert.equal(read(dir, 'n.txt'), '4\n');
});

test('review: hook survives garbage, empty and huge stdin and still exits 0 with no stdout', () => {
  const dir = makeRepo();
  for (const input of ['not json', '', '{"hook_event_name": 5}', JSON.stringify({ hook_event_name: 'UserPromptSubmit', cwd: dir, prompt: 'x'.repeat(2_000_000) })]) {
    const r = cli(['hook', 'claude'], { cwd: dir, input });
    assert.equal(r.code, 0);
    assert.equal(r.stdout, '');
  }
  const g = cli(['hook', 'gemini'], { cwd: dir, input: 'nope' });
  assert.equal(g.code, 0);
  assert.equal(g.stdout, '{}\n');
  const cps = listCheckpoints(openRepo(dir));
  assert.equal(cps.length, 1);
  assert.ok(cps[0].prompt.length <= 4001);
});

test('review: hook outside a git repo exits 0 silently', () => {
  const r = cli(['hook', 'claude'], { cwd: '/', input: JSON.stringify({ hook_event_name: 'UserPromptSubmit', cwd: '/', prompt: 'x' }) });
  assert.equal(r.code, 0);
  assert.equal(r.stdout, '');
});

test('review: bad arguments give usage errors, not stack traces', () => {
  const dir = makeRepo();
  for (const args of [['undo', '0'], ['undo', 'abc'], ['restore'], ['restore', '999'], ['diff', '-1'], ['--limit'], ['frobnicate']]) {
    const r = cli(args, { cwd: dir });
    assert.notEqual(r.code, 0, args.join(' '));
    assert.doesNotMatch(r.stderr, /\n\s+at /, `stack trace for ${args.join(' ')}`);
  }
});
