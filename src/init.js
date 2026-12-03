import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { findRepo, NotARepoError } from './repo.js';
import { gitRaw } from './git.js';
import { AGENTS } from './hook.js';
import { VERSION } from './version.js';

const homeDir = () => process.env.HOME || process.env.USERPROFILE || os.homedir();
const codexHome = () => process.env.CODEX_HOME || path.join(homeDir(), '.codex');

/** Quote for a POSIX shell (agents run hook commands through one). */
export function shQuote(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

/** The command agents should run. Prefers a stable local path over npx. */
export function defaultRunner() {
  const script = fileURLToPath(new URL('../bin/scratch-that.js', import.meta.url));
  // Running from the npx cache: that path can disappear, so pin the version.
  if (/[\\/]_npx[\\/]/.test(script)) return `npx -y scratch-that@${VERSION}`;
  // Use `node` from PATH only if it is the same version running init now;
  // otherwise pin this exact node binary.
  const r = spawnSync('node', ['--version'], { encoding: 'utf8' });
  const samePathNode = r.status === 0 && r.stdout.trim() === process.version;
  const node = samePathNode ? 'node' : shQuote(process.execPath);
  return `${node} ${shQuote(script)}`;
}

// Per-agent config targets. Formats checked against the docs on 2026-12-01:
//
// Claude Code: https://code.claude.com/docs/en/hooks
//   ~/.claude/settings.json (user), .claude/settings.local.json (project, not
//   shared). { "hooks": { "UserPromptSubmit": [ { "hooks": [ { "type":
//   "command", "command": "...", "timeout": 30 } ] } ] } }. Timeout is seconds.
//   UserPromptSubmit and Stop take no matcher.
//
// Codex CLI: https://developers.openai.com/codex/hooks
//   $CODEX_HOME/hooks.json (user), .codex/hooks.json (trusted project). Same
//   three-level shape as Claude Code; timeout in seconds; matcher unused for
//   UserPromptSubmit and Stop. New hooks are skipped until trusted in /hooks.
//
// Gemini CLI: https://geminicli.com/docs/hooks/
//   ~/.gemini/settings.json (user), .gemini/settings.json (project).
//   Events BeforeAgent / AfterAgent; entries { matcher, hooks: [ { type:
//   "command", name, command, timeout } ] }; timeout in milliseconds.
export function targets({ top, global }) {
  return {
    claude: {
      label: 'Claude Code',
      file: global ? path.join(homeDir(), '.claude', 'settings.json') : path.join(top, '.claude', 'settings.local.json'),
      events: (cmd) => ({
        UserPromptSubmit: { hooks: [{ type: 'command', command: cmd, timeout: 30 }] },
        Stop: { hooks: [{ type: 'command', command: cmd, timeout: 30 }] },
      }),
    },
    codex: {
      label: 'Codex CLI',
      file: global ? path.join(codexHome(), 'hooks.json') : path.join(top, '.codex', 'hooks.json'),
      events: (cmd) => ({
        UserPromptSubmit: { hooks: [{ type: 'command', command: cmd, timeout: 30 }] },
        Stop: { hooks: [{ type: 'command', command: cmd, timeout: 30 }] },
      }),
      note:
        'Codex skips new hooks until you trust them: open Codex, run /hooks and approve the two scratch-that hooks.' +
        (global ? '' : ' Project hooks in .codex/ also need the project to be trusted.'),
    },
    gemini: {
      label: 'Gemini CLI',
      file: global ? path.join(homeDir(), '.gemini', 'settings.json') : path.join(top, '.gemini', 'settings.json'),
      events: (cmd) => ({
        BeforeAgent: { matcher: '*', hooks: [{ type: 'command', name: 'scratch-that', command: cmd, timeout: 30000 }] },
        AfterAgent: { matcher: '*', hooks: [{ type: 'command', name: 'scratch-that', command: cmd, timeout: 30000 }] },
      }),
      note: global
        ? undefined
        : 'Gemini CLI asks before running new project hooks. .gemini/settings.json may be committed: use --global to keep it out of the repo.',
    },
  };
}

/** Agents whose config folder exists. `defaulted` when none were found. */
export function detectAgents() {
  const found = [];
  if (fs.existsSync(path.join(homeDir(), '.claude'))) found.push('claude');
  if (fs.existsSync(codexHome())) found.push('codex');
  if (fs.existsSync(path.join(homeDir(), '.gemini'))) found.push('gemini');
  return found.length ? { agents: found, defaulted: false } : { agents: ['claude'], defaulted: true };
}

/** Make sure `rel` (relative to the work tree) is git-ignored, via .git/info/exclude. */
function ensureExcluded(repo, rel) {
  const r = gitRaw(['check-ignore', '-q', '--no-index', '--', rel], { cwd: repo.top });
  if (r.status === 0) return false; // already ignored
  const file = path.join(repo.commonDir, 'info', 'exclude');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    /* new file */
  }
  const sep = text && !text.endsWith('\n') ? '\n' : '';
  fs.appendFileSync(file, `${sep}# added by scratch-that init (local agent settings)\n/${rel}\n`);
  return true;
}

// Hooks written under the tool's name before its first release
// (agent-ctrlz) count as ours too, so init replaces them and --remove removes them.
export function isOurHook(h) {
  return (
    h &&
    typeof h.command === 'string' &&
    (h.command.includes('scratch-that') || h.command.includes('agent-ctrlz')) &&
    /\bhook\b/.test(h.command)
  );
}

/** Pure: return new settings with our hooks added (or removed). */
export function mergeHooks(settings, events, remove = false) {
  const next = structuredClone(settings || {});
  if (next.hooks !== undefined && (typeof next.hooks !== 'object' || Array.isArray(next.hooks))) {
    throw new Error('"hooks" in this file is not an object; refusing to edit it');
  }
  next.hooks = next.hooks || {};
  for (const [event, entry] of Object.entries(events)) {
    let groups = Array.isArray(next.hooks[event]) ? next.hooks[event] : [];
    groups = groups
      .map((g) => (Array.isArray(g.hooks) ? { ...g, hooks: g.hooks.filter((h) => !isOurHook(h)) } : g))
      .filter((g) => !Array.isArray(g.hooks) || g.hooks.length);
    if (!remove) groups.push(entry);
    if (groups.length) next.hooks[event] = groups;
    else delete next.hooks[event];
  }
  if (!Object.keys(next.hooks).length) delete next.hooks;
  return next;
}

function stamp() {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

/**
 * Install (or remove) hooks. Returns a list of { agent, file, status, backup, note }.
 */
export function installHooks({ cwd, agents, global = false, remove = false, dryRun = false, command }) {
  let top = null;
  let repo = null;
  if (!global) {
    repo = findRepo(cwd);
    if (!repo) {
      throw new NotARepoError(
        `${cwd} is not inside a git repository. Run \`git init\` first, or use --global to install for every repo.`,
      );
    }
    top = repo.top;
  }
  const cmdBase = command || defaultRunner();
  const all = targets({ top, global });
  const results = [];
  for (const agent of agents) {
    if (!AGENTS.includes(agent)) throw new Error(`Unknown agent "${agent}". Use one of: ${AGENTS.join(', ')}`);
    const t = all[agent];
    const cmd = `${cmdBase} hook ${agent}`;
    let before = null;
    let settings = {};
    if (fs.existsSync(t.file)) {
      before = fs.readFileSync(t.file, 'utf8');
      try {
        settings = before.trim() ? JSON.parse(before) : {};
      } catch (e) {
        results.push({
          agent,
          label: t.label,
          file: t.file,
          status: 'error',
          message: `could not parse it as JSON (${e.message}). Add these hooks by hand:\n${JSON.stringify({ hooks: wrapEvents(t.events(cmd)) }, null, 2)}`,
        });
        continue;
      }
    }
    let next;
    try {
      next = mergeHooks(settings, t.events(cmd), remove);
    } catch (e) {
      results.push({ agent, label: t.label, file: t.file, status: 'error', message: e.message });
      continue;
    }
    const text = `${JSON.stringify(next, null, 2)}\n`;
    if (before !== null && JSON.stringify(settings) === JSON.stringify(next)) {
      results.push({ agent, label: t.label, file: t.file, status: remove ? 'absent' : 'unchanged' });
      continue;
    }
    if (remove && before === null) {
      results.push({ agent, label: t.label, file: t.file, status: 'absent' });
      continue;
    }
    let backup = null;
    let excluded = false;
    const emptied = remove && Object.keys(next).length === 0;
    if (!dryRun) {
      fs.mkdirSync(path.dirname(t.file), { recursive: true });
      if (before !== null) {
        // Project backups go inside .git so they never show up as new files.
        const dir = repo ? path.join(repo.stateDir, 'backups') : path.dirname(t.file);
        fs.mkdirSync(dir, { recursive: true });
        const name = repo ? path.relative(repo.top, t.file).split(path.sep).join('__') : path.basename(t.file);
        backup = path.join(dir, `${name}.scratch-that-backup-${stamp()}`);
        fs.writeFileSync(backup, before);
      }
      if (emptied) {
        fs.rmSync(t.file, { force: true });
        try {
          fs.rmdirSync(path.dirname(t.file)); // only if now empty
        } catch {
          /* not empty */
        }
      }
      else fs.writeFileSync(t.file, text);
      // Claude Code's settings.local.json is meant to stay out of git.
      if (repo && agent === 'claude' && !remove) excluded = ensureExcluded(repo, '.claude/settings.local.json');
    }
    results.push({
      agent,
      label: t.label,
      file: t.file,
      status: remove ? 'removed' : 'installed',
      backup,
      excluded,
      deletedFile: emptied && !dryRun,
      note: remove ? undefined : t.note,
      command: cmd,
      dryRun,
    });
  }
  return results;
}

function wrapEvents(events) {
  return Object.fromEntries(Object.entries(events).map(([k, v]) => [k, [v]]));
}
