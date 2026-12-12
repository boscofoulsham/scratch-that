import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { gitInherit } from './git.js';
import { procStart, stillRunning } from './proc.js';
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
import {
  diffTrees,
  applyTree,
  actionable,
  plan,
  treeDirs,
  verifyRecoverable,
  recoverInterrupted,
} from './restore.js';
import { buildTurns, turnsBackOf } from './turns.js';
import { out, err, c, ago, oneLine, table, describeChanges, confirm } from './ui.js';

function load(cwd) {
  const repo = openRepo(cwd);
  recoverIfNeeded(repo);
  const checkpoints = listCheckpoints(repo);
  const currentTree = snapshotTree(repo);
  const turns = buildTurns(checkpoints, currentTree);
  const state = loadState(repo);
  const interrupted = interruptedApply(state, checkpoints);
  if (interrupted) reportInterrupted(interrupted);
  return { repo, checkpoints, currentTree, turns, state, interrupted };
}

const sameEntry = (a, b) =>
  !!a && !!b && a.savedSeq === b.savedSeq && a.savedTree === b.savedTree && a.targetTree === b.targetTree;

/**
 * An undo/redo/restore that was killed or failed part way leaves
 * state.applying behind (written before the apply, cleared after it). Its
 * entry is still the top of the redo stack, so:
 *   - `redo` goes to entry.savedTree: the files as they were before the undo
 *     (or restore) that the entry records; after a stopped redo, that is
 *     finishing the redo.
 *   - `undo` with no number goes to entry.targetTree and keeps the entry.
 * Returns the record, or null (none, its process is still running, or an
 * agent turn has started since, so the files have moved on).
 */
function interruptedApply(state, checkpoints) {
  const a = state.applying;
  if (!a || !a.entry) return null;
  if (a.pid !== process.pid && stillRunning(a.pid, a.start)) return null;
  if (checkpoints.some((cp) => cp.kind === 'turn-start' && cp.seq > a.savedSeq)) return null;
  return sameEntry(state.stack[state.stack.length - 1], a.entry) ? a : null;
}

function reportInterrupted(a) {
  const what = a.op === 'redo' ? 'A redo' : a.op === 'restore' ? 'A restore' : 'An undo';
  const lines = [`${what} was stopped part way (killed, or an error), so files may be a mix of before and after it. Nothing is lost.`];
  if (a.op === 'redo') {
    lines.push(`  \`npx scratch-that redo\` finishes it.`);
    lines.push(`  \`npx scratch-that restore ${a.savedSeq}\` puts the files back exactly as they were before it.`);
  } else {
    lines.push(`  \`npx scratch-that redo\` puts the files back exactly as they were before it (checkpoint ${a.savedSeq}).`);
    lines.push(`  \`npx scratch-that ${a.finish}\` finishes it.`);
  }
  err(c.yellow(lines.join('\n')));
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
  'No checkpoints yet. One is saved each time your agent gets a prompt (after `npx scratch-that init`),\n' +
  'or whenever files change while `npx scratch-that watch` is running.';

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
    out(c.dim(`\nRestore any of these with: npx scratch-that restore <id>`));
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
      out(`\n${c.cyan('Working tree is at the state before turn #' + back)} (after an undo). \`npx scratch-that redo\` puts it back.`);
    }
  }
  out(c.dim('\nnpx scratch-that undo [n] | diff <n> | redo'));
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
let lockHeld = false;
const myLocks = new Set(); // ids of the locks this process has written

/** Is the lock whose file text is `text` left over from a process that is gone? */
function lockIsStale(text, file) {
  let info;
  try {
    info = JSON.parse(text);
  } catch {
    // Unreadable or old format: judge by age only.
    try {
      return Date.now() - fs.statSync(file).mtimeMs > LOCK_STALE_MS;
    } catch {
      return true;
    }
  }
  // One of this process's own locks that it no longer holds (its release failed).
  if (info.pid === process.pid && myLocks.has(info.id) && !lockHeld) return true;
  if (!stillRunning(info.pid, info.start)) return true; // Ctrl+C, crash, kill -9, or PID reused
  return Date.now() - (info.time || 0) > LOCK_STALE_MS;
}

/** One undo/redo/restore at a time per work tree. Returns a release function. */
function acquireLock(repo) {
  fs.mkdirSync(repo.stateDir, { recursive: true });
  const file = path.join(repo.stateDir, 'apply.lock');
  const id = crypto.randomBytes(6).toString('hex');
  myLocks.add(id);
  const me = JSON.stringify({ pid: process.pid, start: procStart(process.pid), time: Date.now(), id });
  const release = () => {
    lockHeld = false;
    try {
      if (fs.readFileSync(file, 'utf8') === me) fs.rmSync(file, { force: true });
    } catch {
      /* already gone */
    }
  };
  for (let i = 0; i < 5; i++) {
    try {
      fs.writeFileSync(file, me, { flag: 'wx' });
      lockHeld = true;
      return release;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
    let seen;
    try {
      seen = fs.readFileSync(file, 'utf8');
    } catch {
      continue; // released meanwhile: try again
    }
    if (!lockIsStale(seen, file)) {
      throw new Error(
        `another scratch-that undo/redo/restore is running in this work tree.\n` +
          `If you're sure none is running, delete ${file} and try again.`,
      );
    }
    // Take a stale lock over by moving it aside under a unique name: only one
    // process can move a given file. If what was moved is not the stale lock
    // read above, another process took over first: put its lock back.
    const aside = `${file}.stale.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
    try {
      fs.renameSync(file, aside);
    } catch {
      continue;
    }
    let moved = null;
    try {
      moved = fs.readFileSync(aside, 'utf8');
    } catch {
      /* treat as not ours */
    }
    if (moved !== seen) {
      try {
        fs.linkSync(aside, file); // never replaces a lock taken meanwhile
      } catch {
        /* someone holds it now */
      }
    }
    fs.rmSync(aside, { force: true });
  }
  throw new Error('could not take the scratch-that lock');
}

/** Tell the user about files saved from an undo/redo/restore that was killed part way. */
function reportRecovered(found) {
  for (const f of found) {
    if (f.checkpoints.length) {
      const ids = f.checkpoints.map((cp) => cp.seq).join(', ');
      err(
        c.yellow(
          `An earlier undo/redo/restore was stopped part way. ${f.kept.length} file(s) it had moved aside ` +
            `(e.g. ${f.kept[0]}) are saved as checkpoint ${ids}; \`npx scratch-that restore ${f.checkpoints[0].seq}\` brings them back.`,
        ),
      );
    }
    unsavedNote(f.unsaved);
  }
}

/** Files that changed while an apply ran and could not be saved: say where they are. */
function unsavedNote(unsaved = []) {
  if (!unsaved.length) return;
  err(c.yellow(`\n${unsaved.length} file(s) changed while this ran and could not be saved as a checkpoint. They were not deleted; they are here:`));
  for (const u of unsaved.slice(0, 20)) err(c.yellow(`  ${u.rel}  (at ${u.file})`));
  err(c.yellow('The next scratch-that command (e.g. `npx scratch-that list`) tries to save them again.'));
}

/** If an earlier run was killed mid-apply, save what it left in the trash. */
function recoverIfNeeded(repo) {
  if (!fs.existsSync(path.join(repo.stateDir, 'trash'))) return;
  let release;
  try {
    release = acquireLock(repo);
  } catch {
    return; // another undo/redo/restore is running; it recovers instead
  }
  try {
    reportRecovered(recoverInterrupted(repo));
  } finally {
    release();
  }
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
    err(c.red('\nRefusing: this would destroy files that are not saved anywhere, or can only be done in part:'));
    for (const b of pl.blocked) err(`  ${b.path} ${b.reason}`);
    if (pl.blocked.every((b) => b.forceable)) {
      err('\nRe-run with --force to save those files in the safety checkpoint and replace them anyway.');
    } else {
      err('\nMove that out of the way yourself (or fix its permissions), then run this again.');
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
    if (ctx.interrupted && !dryRun) settleInterrupted(repo, ctx.interrupted, opts.onDone);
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
    reportRecovered(recoverInterrupted(repo));
    return applyLocked(repo, { pl, target, targetTree, force, saveKind, saveMeta, mutateState, doneMessage, onDone: opts.onDone, finish: opts.finish });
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
      err(`\nscratch-that: stopped (${sig}). Anything that was being applied finished first.`);
      process.exit(code);
    });
  }
}

const WAITING =
  '\nFiles changed while waiting, so the plan above is out of date. Nothing changed; run the command again.';

/** The tree already is where an interrupted apply's command would take it: forget the record. */
function settleInterrupted(repo, a, onDone) {
  let release;
  try {
    release = acquireLock(repo);
  } catch {
    return;
  }
  try {
    const s = loadState(repo);
    if (!sameEntry(s.applying?.entry, a.entry)) return;
    delete s.applying;
    if (onDone) onDone(s);
    saveState(repo, s);
  } finally {
    release();
  }
}

function applyLocked(repo, { pl, target, targetTree, force, saveKind, saveMeta, mutateState, doneMessage, onDone, finish }) {
  // Re-check after the prompt: anything written while it was open must be in
  // the safety checkpoint, and the plan must still be the one shown.
  const snap = snapshot(repo, { forcePaths: pl.usedForcePaths });
  const now = plan(repo, snap.tree, targetTree, { force, skipped: snap.skipped });
  const newForce = now.forcePaths.filter((f) => !pl.usedForcePaths.includes(f));
  if (now.blocked.length || !samePlan(now, pl) || snap.tree !== pl.snap.tree || newForce.length) {
    err(c.yellow(WAITING));
    return 1;
  }

  // Save the current state first, so this operation can itself be reverted.
  const saved = createCheckpoint(repo, { kind: saveKind, ...saveMeta }, snap);
  const before = loadState(repo);
  const state = loadState(repo);
  mutateState(state, saved);
  state.lastApplied = { tree: targetTree, time: new Date().toISOString() };
  // Recorded until the apply is done, so that if it's killed or fails part
  // way the next command knows how to go back or finish (interruptedApply).
  const entry = state.stack[state.stack.length - 1];
  if (entry) {
    state.applying = { op: saveKind, pid: process.pid, start: procStart(process.pid), savedSeq: saved.seq, entry, finish: finish || saveKind };
  } else {
    delete state.applying;
  }
  saveState(repo, state);

  // Every existing file about to be replaced or deleted must have exactly its
  // current bytes in the checkpoint just saved. (The apply step checks each
  // file again as it moves it, so this is not the only line of defence, but
  // stopping here, before anything changes, is the clearer outcome.)
  const problems = verifyRecoverable(repo, snap.tree, now);
  if (problems.length && !force) {
    saveState(repo, before);
    err(c.red('\nRefusing: these files are not saved exactly as they are on disk:'));
    for (const pr of problems.slice(0, 20)) err(`  ${pr}`);
    if (problems.length > 20) err(`  … and ${problems.length - 20} more`);
    // Still changing, or stored differently from the bytes on disk?
    const again = snapshot(repo, { forcePaths: pl.usedForcePaths });
    if (again.tree !== snap.tree) {
      err('Nothing changed. Files are still changing: stop whatever is writing them, then run the command again.');
    } else {
      err(
        'Nothing changed. These files are not changing, so git stored them differently from the bytes\n' +
          'on disk (for example because of a rule in .git/info/attributes, or a clean filter).\n' +
          'Re-run with --force to go ahead anyway: each such file is moved aside and saved as its own\n' +
          'checkpoint before it is replaced, never overwritten.',
      );
    }
    return 1;
  }

  const keepDirs = new Set([...(target.emptyDirs || []), ...treeDirs(repo, targetTree)]);
  let result;
  try {
    result = applyTree(repo, snap.tree, targetTree, {
      changes: now.changes,
      keep: now.keep,
      keepDirs,
      meta: { note: `files that changed while ${saveKind} ran (safety checkpoint ${saved.seq})` },
    });
  } catch (e) {
    if (!e.touched) {
      saveState(repo, before);
      err(c.red(`\nCould not apply: ${e.message}`));
      err('Nothing changed.');
      return 1;
    }
    err(c.red(`\nStopped part way: ${e.message}`));
    if (e.result) {
      rescuedNote(e.result);
      unsavedNote(e.result.unsaved);
    }
    if (saveKind === 'redo') {
      err(`Nothing is lost. Run \`npx scratch-that redo\` to finish it, or \`npx scratch-that restore ${saved.seq}\` to put the files back exactly as they were before it.`);
    } else {
      err(`Nothing is lost. Run \`npx scratch-that redo\` to put the files back exactly as they were before this (checkpoint ${saved.seq}), or \`npx scratch-that ${finish || saveKind}\` to finish it.`);
    }
    throw e;
  }
  // Done: forget the in-progress record (and let redo drop its entry now).
  const done = loadState(repo);
  delete done.applying;
  if (onDone) onDone(done);
  saveState(repo, done);

  // Force the written paths into scratch-that's index: a file put back while
  // a .gitignore rule hides it must still be in the next snapshots.
  const written = now.changes.filter((ch) => ch.status !== 'D').map((ch) => ch.path);
  const excluded = new Set(now.excluded.map((x) => x.path));
  let left = [];
  try {
    const after = snapshot(repo, { forcePaths: written });
    left = actionable(diffTrees(repo, after.tree, targetTree)).filter(
      (ch) => !(ch.status === 'D' && now.keep.has(ch.path)) && !excluded.has(ch.path),
    );
  } catch (e) {
    // The apply is done and recorded; only the closing check failed.
    err(c.yellow(`
Applied, but could not check the result afterwards (${e.message}).`));
  }
  if (result.skipped.length) {
    err(c.yellow(`\n${result.skipped.length} path(s) were left as they are:`));
    for (const s of result.skipped.slice(0, 20)) err(c.yellow(`  ${s.path}  (${s.reason})`));
  }
  if (left.length) {
    err(c.yellow(`\nWarning: ${left.length} path(s) could not be restored exactly:`));
    for (const line of describeChanges(left)) err(line);
  }
  rescuedNote(result);
  unsavedNote(result.unsaved);
  if (result.checkpoints.length) {
    out(`\nThe files as they were before this ran are saved as checkpoint ${saved.seq}; \`npx scratch-that restore ${saved.seq}\` brings them back.`);
  } else {
    out(`\nEvery file this changed was saved first, as checkpoint ${saved.seq}; \`npx scratch-that restore ${saved.seq}\` brings them back.`);
  }
  if (doneMessage) out(doneMessage);
  return result.skipped.length || result.unsaved.length ? 1 : 0;
}

/** Explain files that changed while the apply ran and were moved aside, not overwritten. */
function rescuedNote(result) {
  if (!result.checkpoints.length) return;
  const ids = result.checkpoints.map((cp) => cp.seq);
  err(
    c.yellow(
      `\n${result.rescued.length} file(s) changed while this ran (${result.rescued.slice(0, 3).join(', ')}` +
        `${result.rescued.length > 3 ? ', …' : ''}). They were moved aside, not overwritten, and saved as checkpoint ${ids.join(', ')}:\n` +
        `\`npx scratch-that restore ${ids[0]}\` brings them back (with the other files as they were before this ran).`,
    ),
  );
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
  const intr = ctx.interrupted;
  const pos = intr ? null : currentPosition(state, currentTree);
  let k;
  if (n == null && intr && intr.entry.targetSeq != null && turnsBackOf(turns, intr.entry.targetSeq)) {
    // Finish the stopped undo (or go back to where a stopped redo started).
    k = turnsBackOf(turns, intr.entry.targetSeq);
  } else if (n == null) {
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
    saveMeta: { note: `before undo to turn start ${t.start.seq}`, agent: 'scratch-that' },
    finish: n == null ? 'undo' : `undo ${n}`,
    mutateState(s, saved) {
      pushEntry(s, intr, pos, saved, t.start.seq, t.start.tree);
    },
    doneMessage: `Done. ${c.cyan('npx scratch-that redo')} puts it back.`,
  });
}

/**
 * Record an undo/restore on the redo stack. After a stopped apply, the
 * half-done tree is not a state worth going back to: the new entry replaces
 * the stopped one and keeps its "before" state, so redo still goes there.
 */
function pushEntry(s, intr, pos, saved, targetSeq, targetTree) {
  const top = s.stack[s.stack.length - 1];
  if (intr && sameEntry(top, intr.entry)) {
    s.stack[s.stack.length - 1] = { savedSeq: top.savedSeq, savedTree: top.savedTree, targetSeq, targetTree };
    return;
  }
  if (!pos) s.stack = []; // the old redo chain no longer applies
  s.stack.push({ savedSeq: saved.seq, savedTree: saved.tree, targetSeq, targetTree });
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
  // The tree is what counts; the number is only used if it still names that tree.
  const cp = checkpointBySeq(ctx, top.savedSeq);
  const target = cp && cp.tree === top.savedTree ? cp : { tree: top.savedTree };
  return applyPlan(ctx, {
    target,
    title: 'Redo: put back the state from before the last undo',
    yes,
    dryRun,
    force,
    saveKind: 'redo',
    saveMeta: { note: `before redo of checkpoint ${top.savedSeq}`, agent: 'scratch-that' },
    // The entry stays until the redo is done, so a stopped redo can be run again.
    mutateState() {},
    onDone(s) {
      if (sameEntry(s.stack[s.stack.length - 1], top)) s.stack.pop();
    },
    doneMessage: 'Done.',
  });
}

// ---------------------------------------------------------------- restore

export async function cmdRestore({ cwd, id, yes = false, dryRun = false, force = false }) {
  const ctx = load(cwd);
  const cp = checkpointBySeq(ctx, id);
  if (!cp) {
    err(`No checkpoint with id ${id}. See \`npx scratch-that list --all\`.`);
    return 1;
  }
  const intr = ctx.interrupted;
  const pos = intr ? null : currentPosition(ctx.state, ctx.currentTree);
  return applyPlan(ctx, {
    target: cp,
    title: `Restore checkpoint ${cp.seq} (${cp.kind}, ${ago(cp.time)})`,
    yes,
    dryRun,
    force,
    saveKind: 'restore',
    saveMeta: { note: `before restore of checkpoint ${cp.seq}`, agent: 'scratch-that' },
    finish: `restore ${cp.seq}`,
    mutateState(s, saved) {
      pushEntry(s, intr, pos, saved, cp.kind === 'turn-start' ? cp.seq : null, cp.tree);
    },
    doneMessage: `Done. ${c.cyan('npx scratch-that redo')} puts it back.`,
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
