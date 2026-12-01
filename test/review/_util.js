// Shared helpers for the independent review tests (no tests in this file).
import fs from 'node:fs';
import path from 'node:path';
import { handleHook } from '../../src/hook.js';
import { cmdUndo, cmdRedo, cmdRestore } from '../../src/commands.js';

export const quiet = async (fn) => {
  const o = process.stdout.write;
  const e = process.stderr.write;
  const buf = [];
  process.stdout.write = (s) => (buf.push(String(s)), true);
  process.stderr.write = (s) => (buf.push(String(s)), true);
  try {
    const code = await fn();
    return { code, output: buf.join('') };
  } finally {
    process.stdout.write = o;
    process.stderr.write = e;
  }
};

let n = 0;
export function turn(dir, prompt, edits, { agent = 'claude', session = 'sess-r' } = {}) {
  const id = `rp-${++n}`;
  const base = { session_id: session, prompt_id: id, cwd: dir, transcript_path: '/tmp/t.jsonl', permission_mode: 'default' };
  handleHook(agent, { ...base, hook_event_name: 'UserPromptSubmit', prompt });
  edits();
  handleHook(agent, { ...base, hook_event_name: 'Stop', stop_hook_active: false });
}

export const undo = (dir, n = 1) => quiet(() => cmdUndo({ cwd: dir, n, yes: true }));
export const redo = (dir) => quiet(() => cmdRedo({ cwd: dir, yes: true }));
export const restore = (dir, id) => quiet(() => cmdRestore({ cwd: dir, id, yes: true }));

export function readMaybe(dir, rel) {
  try {
    return fs.readFileSync(path.join(dir, rel), 'utf8');
  } catch {
    return null;
  }
}
