import fs from 'node:fs';
import path from 'node:path';
import { gitInherit } from './git.js';
import {
  openRepo,
  snapshot,
  snapshotTree,
  listCheckpoints,
  createCheckpoint,
  deleteRefs,
  loadState,
  saveState,
} from './repo.js';
import { diffTrees, applyTree, actionable, plan, treeDirs, verifyRecoverable } from './restore.js';
import { buildTurns, turnsBackOf } from './turns.js';
import { out, err, c, ago, oneLine, table, describeChanges, confirm } from './ui.js';

function load(cwd) {
  const repo = openRepo(cwd);
  const checkpoints = listCheckpoints(repo);
  const currentTree = snapshotTree(repo);
  const turns = buildTurns(checkpoints, currentTree);
  const state = loadState(repo);
  return { repo, checkpoints, currentTree, turns, state };
}

/** If the tree is still where the last undo/redo left it, return that entry. */
function currentPosition(state, currentTree) {
  const top = state.stack[state.stack.length - 1];
  return top && top.targetTree === currentTree ? top : null;
}

function filesSummary(changes, max = 2) {
  if (!changes.length) return '0';
  const names = changes.slice(0, max).map((ch) => ch.path);
  const more = changes.length > max ? `, +${changes.length - max}` : '';
  return `${changes.length} (${names.join(', ')}${more})`;
}

function describeTurn(t) {
  const prompt = t.start.prompt ? `"${oneLine(t.start.prompt, 70)}"` : c.dim('(no prompt recorded)');
  return `turn #${t.number} (${ago(t.start.time)}, ${t.start.agent || 'unknown'}): ${prompt}`;
}

const NO_TURNS =
  'No checkpoints yet. One is saved each time your agent gets a prompt (after `npx agent-ctrlz init`),\n' +
  'or whenever files change while `npx agent-ctrlz watch` is running.';

// ---------------------------------------------------------------- list

export function cmdList({ cwd, all = false, limit = 20 }) {
  const { repo, checkpoints, currentTree, turns, state } = load(cwd);
  if (all) {
    if (!checkpoints.length) {
      out(NO_TURNS);
      return 0;
    }
    const rows = [['id', 'kind', 'when', 'agent', 'detail']];
    for (const cp of [...checkpoints].reverse()) {
      rows.push([
        String(cp.seq),
        cp.kind,
        ago(cp.time),
        cp.agent || '-',
        cp.prompt ? `"${oneLine(cp.prompt, 60)}"` : cp.note || '',
      ]);
    }
    out(table(rows));
    out(c.dim(`\nRestore any of these with: npx agent-ctrlz restore <id>`));
    return 0;
  }
  if (!turns.length) {
    out(NO_TURNS);
    return 0;
  }
  const rows = [[c.bold('#'), c.bold('when'), c.bold('agent'), c.bold('files changed'), c.bold('prompt')]];
  for (const t of turns.slice(0, limit)) {
    const changes = diffTrees(repo, t.start.tree, t.afterTree);
    rows.push([
      String(t.number),
      ago(t.start.time),
      t.start.agent || '-',
      filesSummary(changes),
      t.start.prompt ? `"${oneLine(t.start.prompt, 60)}"` : c.dim('-'),
    ]);
  }
  out(table(rows));
  if (turns.length > limit) out(c.dim(`… ${turns.length - limit} older turns (use --limit N)`));
  const pos = currentPosition(state, currentTree);
  if (pos) {
    const back = pos.targetSeq != null ? turnsBackOf(turns, pos.targetSeq) : 0;
    if (back) {
      out(`\n${c.cyan('Working tree is at the state before turn #' + back)} (after an undo). \`npx agent-ctrlz redo\` puts it back.`);
    }
  }
  out(c.dim('\nnpx agent-ctrlz undo [n] | diff <n> | redo'));
  return 0;
}

// ---------------------------------------------------------------- diff

export function cmdDiff({ cwd, n = 1, stat = false }) {
  const { repo, turns } = load(cwd);
  const t = turns[n - 1];
  if (!t) {
    err(turns.length ? `There are only ${turns.length} turns recorded.` : NO_TURNS);
    return 1;
  }
  out(c.bold(describeTurn(t)));
  const args = ['diff', '--no-ext-diff'];
  if (stat) args.push('--stat');
  args.push(t.start.tree, t.afterTree);
  return gitInherit(args, { cwd: repo.top });
}

// ---------------------------------------------------------------- shared apply

const LOCK_STALE_MS = 10 * 60 * 1000;

/** Start time of a process (Linux only), to tell a reused PID from the original. */
function procStart(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] || null;
  } catch {
    return null;
  }
}

function lockIsStale(file) {
  let info;
  try {
    info = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    // Unreadable or old format: judge by age only.
    try {
      return Date.now() - fs.statSync(file).mtimeMs > LOCK_STALE_MS;
    } catch {
      return true;
    }
  }
  try {
    process.kill(info.pid, 0);
  } catch (e) {
    if (e.code === 'ESRCH') return true; // the holder is gone (Ctrl+C, crash, kill -9)
  }
  const start = procStart(info.pid);
  if (start && info.start && start !== info.start) return true; // PID reused
  return Date.now() - (info.time || 0) > LOCK_STALE_MS;
}

/** One undo/redo/restore at a time per work tree. */
function acquireLock(repo) {
  fs.mkdirSync(repo.stateDir, { recursive: true });
  const file = path.join(repo.stateDir, 'apply.lock');
  const me = JSON.stringify({ pid: process.pid, start: procStart(process.pid), time: Date.now() });
  for (let i = 0; i < 3; i++) {
    try {
      fs.writeFileSync(file, me, { flag: 'wx' });
      return () => fs.rmSync(file, { force: true });
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      if (!lockIsStale(file)) {
        throw new Error(
          `another agent-ctrlz undo/redo/restore is running in this work tree.\n` +
            `If you're sure none is running, delete ${file} and try again.`,
        );
      }
      fs.rmSync(file, { force: true });
    }
  }
  throw new Error('could not take the agent-ctrlz lock');
}

/** Plan from the current files, saving ignored files the plan would touch. */
function makePlan(repo, targetTree, force) {
  let forcePaths = [];
  let snap = snapshot(repo);
  let p = plan(repo, snap.tree, targetTree, { force, skipped: snap.skipped });
  for (let i = 0; i < 3 && p.forcePaths.some((f) => !forcePaths.includes(f)); i++) {
    forcePaths = [...new Set([...forcePaths, ...p.forcePaths])];
    snap = snapshot(repo, { forcePaths });
    p = plan(repo, snap.tree, targetTree, { force, skipped: snap.skipped });
  }
  return { snap, usedForcePaths: forcePaths, ...p };
}

const samePlan = (a, b) =>
  JSON.stringify(a.changes.map((x) => [x.status, x.path]).sort()) ===
    JSON.stringify(b.changes.map((x) => [x.status, x.path]).sort()) &&
  JSON.stringify(a.excluded.map((x) => x.path).sort()) === JSON.stringify(b.excluded.map((x) => x.path).sort());

async function applyPlan(ctx, opts) {
  const { repo } = ctx;
  const { target, title, yes, dryRun, force, saveKind, saveMeta, mutateState, doneMessage, flagged = new Set() } = opts;
  const targetTree = target.tree;

  const pl = makePlan(repo, targetTree, force);
  const todo = pl.changes.filter((ch) => !(ch.status === 'D' && pl.keep.has(ch.path)));
  out(c.bold(title));
  if (pl.blocked.length) {
    err(c.red('\nRefusing: this would destroy files that are not saved anywhere.'));
    for (const b of pl.blocked) err(`  ${b.path} ${b.reason}`);
    if (pl.blocked.every((b) => b.forceable)) {
      err('\nRe-run with --force to save those files in the safety checkpoint and replace them anyway.');
    } else {
      err('\nMove that out of the way yourself (or make it readable), then run this again.');
    }
    out('Nothing changed.');
    return 1;
  }
  const excludedNote = () => {
    if (!pl.excluded.length) return;
    out(c.yellow(`\nNot touching ${pl.excluded.length} path(s) the target state has differently:`));
    for (const x of pl.excluded.slice(0, 20)) out(c.yellow(`  ${x.path}  (${x.reason})`));
    if (pl.excluded.length > 20) out(c.yellow(`  … and ${pl.excluded.length - 20} more`));
  };
  if (!todo.length) {
    out('Nothing to change: the working tree already matches that state.');
    excludedNote();
    return 0;
  }
  out(`\n${todo.length} file${todo.length === 1 ? '' : 's'} will change:`);
  const lines = describeChanges(todo);
  todo.forEach((ch, i) => {
    out(flagged.has(ch.path) ? `${lines[i]}  ${c.yellow('(changed after the last agent turn)')}` : lines[i]);
  });
  const flaggedHere = todo.filter((ch) => flagged.has(ch.path));
  if (flaggedHere.length) {
    out(c.yellow(`\n${flaggedHere.length} of these changed after the agent's last turn (your own edits?). They are saved first, so redo brings them back, but only together with the agent's changes.`));
  }
  excludedNote();
  if (pl.keep.size) {
    out(c.dim(`Leaving ${pl.keep.size} file(s) alone that the target state ignored (e.g. ${[...pl.keep][0]}).`));
  }
  if (pl.nested.length) {
    out(c.yellow(`Skipping ${pl.nested.length} nested git repo(s): ${pl.nested.map((x) => x.path).join(', ')}`));
  }
  out(c.dim('Files ignored by .gitignore that are in no checkpoint are not touched.'));

  if (dryRun) {
    out('\nDry run: nothing changed.');
    return 0;
  }
  if (!yes) {
    if (!process.stdin.isTTY) {
      out('\nNothing changed. No terminal to confirm in, so re-run with --yes to apply.');
      return 1;
    }
    const ok = await confirm('\nApply?');
    if (!ok) {
      out('Cancelled. Nothing changed.');
      return 1;
    }
  }

  // From here on, Ctrl+C / SIGTERM wait for the (synchronous) apply to finish:
  // node only runs a signal handler once the sync work is done, and by then the
  // lock has been released and the tree is consistent. Then we exit as usual.
  installSignalExit();
  const release = acquireLock(repo);
  try {
    return applyLocked(repo, { pl, target, targetTree, force, saveKind, saveMeta, mutateState, doneMessage });
  } finally {
    release();
  }
}

let signalsInstalled = false;
function installSignalExit() {
  if (signalsInstalled) return;
  signalsInstalled = true;
  for (const [sig, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]]) {
    process.on(sig, () => {
      err(`\nagent-ctrlz: stopped (${sig}). Anything that was being applied finished first.`);
      process.exit(code);
    });
  }
}

function applyLocked(repo, { pl, target, targetTree, force, saveKind, saveMeta, mutateState, doneMessage }) {
  // Re-check after the prompt: anything written while it was open must be in
  // the safety checkpoint, and the plan must still be the one shown.
  const snap = snapshot(repo, { forcePaths: pl.usedForcePaths });
  const now = plan(repo, snap.tree, targetTree, { force, skipped: snap.skipped });
  const newForce = now.forcePaths.filter((f) => !pl.usedForcePaths.includes(f));
  if (now.blocked.length || !samePlan(now, pl) || snap.tree !== pl.snap.tree || newForce.length) {
    err(c.yellow('\nFiles changed while waiting, so the plan above is out of date. Nothing changed; run the command again.'));
    return 1;
  }

  // Save the current state first, so this operation can itself be reverted.
  const saved = createCheckpoint(repo, { kind: saveKind, ...saveMeta }, snap);
  const before = loadState(repo);
  const state = loadState(repo);
  mutateState(state, saved);
  state.lastApplied = { tree: targetTree, time: new Date().toISOString() };
  saveState(repo, state);

  // Last gate: every existing file about to be written over or deleted must
  // have exactly its current bytes in the checkpoint just saved.
  const problems = verifyRecoverable(repo, snap.tree, now);
  if (problems.length) {
    saveState(repo, before);
    err(c.red('\nRefusing: these files are not saved exactly as they are now, so changing them could lose work:'));
    for (const pr of problems.slice(0, 20)) err(`  ${pr}`);
    err('Nothing changed. Run the command again (if a file keeps changing, stop whatever is writing it).');
    return 1;
  }

  const keepDirs = new Set([...(target.emptyDirs || []), ...treeDirs(repo, targetTree)]);
  try {
    applyTree(repo, snap.tree, targetTree, { changes: now.changes, keep: now.keep, keepDirs });
  } catch (e) {
    err(c.red(`\nStopped part way: ${e.message}`));
    err(`Your files from before were saved as a checkpoint (id ${saved.seq}). Run \`npx agent-ctrlz redo\` (or \`npx agent-ctrlz restore ${saved.seq}\`) to put them back.`);
    throw e;
  }

  // Force the written paths into agent-ctrlz's index: a file put back while
  // a .gitignore rule hides it must still be in the next snapshots.
  const written = now.changes.filter((ch) => ch.status !== 'D').map((ch) => ch.path);
  const after = snapshot(repo, { forcePaths: written });
  const excluded = new Set(now.excluded.map((x) => x.path));
  const left = actionable(diffTrees(repo, after.tree, targetTree)).filter(
    (ch) => !(ch.status === 'D' && now.keep.has(ch.path)) && !excluded.has(ch.path),
  );
  if (left.length) {
    err(c.yellow(`\nWarning: ${left.length} path(s) could not be restored exactly:`));
    for (const line of describeChanges(left)) err(line);
  }
  out(`\nEvery file this changed was saved first, as checkpoint ${saved.seq}; \`npx agent-ctrlz restore ${saved.seq}\` brings them back.`);
  if (doneMessage) out(doneMessage);
  return 0;
}

function checkpointBySeq(ctx, seq) {
  return ctx.checkpoints.find((x) => x.seq === seq) || null;
}

// ---------------------------------------------------------------- undo

/**
 * `undo` with no number steps back one turn from where you are (repeat to go
 * further). `undo N` goes to the state before turn #N as numbered by `list`.
 */
export async function cmdUndo({ cwd, n, yes = false, dryRun = false, force = false }) {
  const ctx = load(cwd);
  const { turns, state, currentTree } = ctx;
  if (!turns.length) {
    err(NO_TURNS);
    return 1;
  }
  const pos = currentPosition(state, currentTree);
  let k;
  if (n == null) {
    const base = pos && pos.targetSeq != null ? turnsBackOf(turns, pos.targetSeq) : 0;
    k = base + 1;
  } else {
    k = n;
  }
  const t = turns[k - 1];
  if (!t) {
    err(`Can't go back to before turn #${k}: only ${turns.length} turn(s) recorded.`);
    return 1;
  }
  // Paths changed since the newest turn ended were (probably) edited by you.
  const newest = turns[0];
  const flagged = new Set(
    newest.end && !pos ? diffTrees(ctx.repo, newest.end.tree, currentTree).map((ch) => ch.path) : [],
  );
  return applyPlan(ctx, {
    target: t.start,
    title: `Undo to the state before ${describeTurn(t)}`,
    yes,
    dryRun,
    force,
    flagged,
    saveKind: 'undo',
    saveMeta: { note: `before undo to turn start ${t.start.seq}`, agent: 'agent-ctrlz' },
    mutateState(s, saved) {
      if (!pos) s.stack = []; // the old redo chain no longer applies
      s.stack.push({
        savedSeq: saved.seq,
        savedTree: saved.tree,
        targetSeq: t.start.seq,
        targetTree: t.start.tree,
      });
    },
    doneMessage: `Done. ${c.cyan('npx agent-ctrlz redo')} puts it back.`,
  });
}

// ---------------------------------------------------------------- redo

export async function cmdRedo({ cwd, yes = false, dryRun = false, force = false }) {
  const ctx = load(cwd);
  const { state, currentTree } = ctx;
  const top = state.stack[state.stack.length - 1];
  if (!top) {
    err('Nothing to redo.');
    return 1;
  }
  if (top.targetTree !== currentTree) {
    out(c.yellow('Files changed since the undo. They are saved as a checkpoint before redo runs.'));
  }
  const target = checkpointBySeq(ctx, top.savedSeq) || { tree: top.savedTree };
  return applyPlan(ctx, {
    target,
    title: 'Redo: put back the state from before the last undo',
    yes,
    dryRun,
    force,
    saveKind: 'redo',
    saveMeta: { note: `before redo of checkpoint ${top.savedSeq}`, agent: 'agent-ctrlz' },
    mutateState(s) {
      s.stack.pop();
    },
    doneMessage: 'Done.',
  });
}

// ---------------------------------------------------------------- restore

export async function cmdRestore({ cwd, id, yes = false, dryRun = false, force = false }) {
  const ctx = load(cwd);
  const cp = checkpointBySeq(ctx, id);
  if (!cp) {
    err(`No checkpoint with id ${id}. See \`npx agent-ctrlz list --all\`.`);
    return 1;
  }
  const pos = currentPosition(ctx.state, ctx.currentTree);
  return applyPlan(ctx, {
    target: cp,
    title: `Restore checkpoint ${cp.seq} (${cp.kind}, ${ago(cp.time)})`,
    yes,
    dryRun,
    force,
    saveKind: 'restore',
    saveMeta: { note: `before restore of checkpoint ${cp.seq}`, agent: 'agent-ctrlz' },
    mutateState(s, saved) {
      if (!pos) s.stack = [];
      s.stack.push({
        savedSeq: saved.seq,
        savedTree: saved.tree,
        targetSeq: cp.kind === 'turn-start' ? cp.seq : null,
        targetTree: cp.tree,
      });
    },
    doneMessage: `Done. ${c.cyan('npx agent-ctrlz redo')} puts it back.`,
  });
}

// ---------------------------------------------------------------- prune

export async function cmdPrune({ cwd, keep = 50, yes = false, dryRun = false }) {
  const { repo, checkpoints, turns, state } = load(cwd);
  if (turns.length <= keep) {
    out(`${turns.length} turn(s) recorded, keeping up to ${keep}. Nothing to prune.`);
    return 0;
  }
  const oldestKept = turns[keep - 1].start.seq;
  const pinned = new Set(state.stack.flatMap((e) => [e.savedSeq, e.targetSeq]));
  const victims = checkpoints.filter((cp) => cp.seq < oldestKept && !pinned.has(cp.seq));
  const dropTurns = turns.length - keep;
  out(`Will delete ${victims.length} checkpoint(s) covering the ${dropTurns} oldest turn(s); keeping the newest ${keep}.`);
  if (!victims.length) return 0;
  if (dryRun) {
    out('Dry run: nothing deleted.');
    return 0;
  }
  if (!yes) {
    if (!process.stdin.isTTY) {
      out('Nothing deleted. No terminal to confirm in, so re-run with --yes.');
      return 1;
    }
    if (!(await confirm('Delete them?'))) {
      out('Cancelled.');
      return 1;
    }
  }
  deleteRefs(repo, victims.map((v) => v.ref));
  out(`Deleted ${victims.length} checkpoint ref(s). Git frees the space at its next gc.`);
  return 0;
}
