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
  if (env.AGENT_CTRLZ_DISABLE) return null;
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

/** CLI entry: read stdin JSON, checkpoint, never fail the agent. */
export function runHookCli(agent) {
  let payload = {};
  try {
    const raw = process.stdin.isTTY ? '' : fs.readFileSync(0, 'utf8');
    payload = raw.trim() ? JSON.parse(raw) : {};
  } catch (e) {
    process.stderr.write(`agent-ctrlz: could not read hook payload: ${e.message}\n`);
  }
  try {
    handleHook(agent, payload);
  } catch (e) {
    process.stderr.write(`agent-ctrlz: checkpoint failed: ${e.message}\n`);
  }
  process.stdout.write(hookStdout(agent));
  return 0;
}
