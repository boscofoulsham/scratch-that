import fs from 'node:fs';
import path from 'node:path';
import { findRepo, createCheckpoint } from './repo.js';

// Which hook events start and end a turn, per agent. Payload shapes:
//
// Claude Code - https://code.claude.com/docs/en/hooks
//   UserPromptSubmit stdin: { session_id, prompt_id?, transcript_path, cwd,
//     permission_mode, hook_event_name: "UserPromptSubmit", prompt }
//   Stop stdin: { session_id, transcript_path, cwd, permission_mode,
//     hook_event_name: "Stop", stop_hook_active, last_assistant_message }
//   Exit 0 with empty stdout = proceed. Plain-text stdout on UserPromptSubmit
//   would be added to the model's context, so we print nothing.
//
// Codex CLI - https://developers.openai.com/codex/hooks (now served from
//   https://learn.chatgpt.com/docs/hooks)
//   UserPromptSubmit / Stop stdin: { session_id, transcript_path, cwd,
//     hook_event_name, model, permission_mode, turn_id, prompt | stop_hook_active,
//     last_assistant_message }. "Exit 0 with no output is treated as success."
//
// Gemini CLI - https://geminicli.com/docs/hooks/reference
//   BeforeAgent stdin: { session_id, transcript_path, cwd, hook_event_name,
//     timestamp, prompt }; AfterAgent adds prompt_response, stop_hook_active.
//   stdout must be JSON only, so we print "{}".
const START_EVENTS = new Set(['UserPromptSubmit', 'BeforeAgent']);
const END_EVENTS = new Set(['Stop', 'AfterAgent']);

export const AGENTS = ['claude', 'codex', 'gemini'];

/** What the hook prints on stdout for each agent. */
export function hookStdout(agent) {
  return agent === 'gemini' ? '{}\n' : '';
}

/**
 * Handle one hook invocation. Returns the checkpoint written, or null when
 * the event is not one we act on or the folder is not a git repo.
 * Throws on unexpected errors (the CLI wrapper swallows them).
 */
export function handleHook(agent, payload, env = process.env) {
  if (env.SCRATCH_THAT_DISABLE) return null;
  const event = payload.hook_event_name;
  let kind = null;
  if (START_EVENTS.has(event)) kind = 'turn-start';
  else if (END_EVENTS.has(event)) kind = 'turn-end';
  if (!kind) return null;

  const dir =
    payload.cwd || env.CLAUDE_PROJECT_DIR || env.GEMINI_PROJECT_DIR || env.GEMINI_CWD || process.cwd();
  const repo = findRepo(dir);
  if (!repo) return null;

  const meta = {
    kind,
    agent,
    event,
    session: payload.session_id || null,
    turn: payload.turn_id || payload.prompt_id || null,
  };
  if (kind === 'turn-start' && typeof payload.prompt === 'string') meta.prompt = payload.prompt;
  try {
    return createCheckpoint(repo, meta);
  } catch (e) {
    logError(repo, e);
    throw e;
  }
}

export function logError(repo, e) {
  try {
    fs.mkdirSync(repo.stateDir, { recursive: true });
    fs.appendFileSync(
      path.join(repo.stateDir, 'hook-errors.log'),
      `${new Date().toISOString()} ${e && e.stack ? e.stack : e}\n`,
    );
  } catch {
    /* ignore */
  }
}

/**
 * Read all of stdin. Agents hand hooks a pipe that may be non-blocking and
 * may not have the payload in it yet, so a synchronous read can fail with
 * EAGAIN. Read asynchronously to EOF instead, with a generous timeout.
 */
export function readStdin(timeoutMs = Number(process.env.SCRATCH_THAT_STDIN_TIMEOUT_MS) || 10000) {
  if (process.stdin.isTTY) return Promise.resolve({ text: '', timedOut: false });
  return new Promise((resolve) => {
    const chunks = [];
    let done = false;
    const finish = (timedOut = false) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      // Stop reading, but don't close stdin: destroy() closes fd 0 when
      // stdin is a file (`hook claude < payload.json`) on Node 24 (macOS),
      // the next pipe made to run git then gets fd 0, and libuv aborts when
      // it closes that pipe end. Unref'd, a pipe left open can't keep the
      // process alive.
      process.stdin.removeAllListeners('data');
      process.stdin.pause();
      process.stdin.unref?.();
      resolve({ text: Buffer.concat(chunks).toString('utf8'), timedOut });
    };
    const timer = setTimeout(() => finish(true), timeoutMs);
    process.stdin.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    process.stdin.on('end', finish);
    process.stdin.on('error', finish);
  });
}

/**
 * CLI entry: read the hook JSON from stdin and checkpoint.
 * Exit codes: 0 when the checkpoint was written or there was nothing to do
 * (unknown event, not a git repo, unreadable payload); 1 with a one-line
 * stderr message when a checkpoint should have been written but failed, so
 * the agent shows a (non-blocking) hook error. Never 2, which would block.
 */
export async function runHookCli(agent) {
  let payload = null;
  const { text: raw, timedOut } = await readStdin();
  let complete = false;
  try {
    JSON.parse(raw);
    complete = raw.trim() !== '';
  } catch {
    complete = false;
  }
  if (timedOut && !complete) {
    // The agent never finished sending the event: we can't know the folder
    // or event for sure, so no checkpoint. Say so instead of exiting quietly.
    const msg = `no complete hook payload within the stdin timeout (${raw.length} bytes read); no checkpoint written`;
    process.stderr.write(`scratch-that: ${msg}\n`);
    logUnreadable(raw, new Error(msg));
    process.stdout.write(hookStdout(agent));
    return 1;
  }
  try {
    payload = raw.trim() ? JSON.parse(raw) : {};
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) payload = {};
  } catch (e) {
    payload = {};
    process.stderr.write(`scratch-that: could not read hook payload: ${oneLineMsg(e)}\n`);
    logUnreadable(raw, e);
  }
  let code = 0;
  try {
    handleHook(agent, payload);
  } catch (e) {
    process.stderr.write(`scratch-that: checkpoint failed: ${oneLineMsg(e)}\n`);
    code = 1;
  }
  process.stdout.write(hookStdout(agent));
  return code;
}

function oneLineMsg(e) {
  return String((e && e.message) || e).split('\n')[0].slice(0, 300);
}

function logUnreadable(raw, e) {
  try {
    const repo = findRepo(process.cwd());
    if (repo) logError(repo, `unreadable hook payload (${raw.length} bytes): ${e.message}`);
  } catch {
    /* ignore */
  }
}
