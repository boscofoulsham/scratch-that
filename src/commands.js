import { gitInherit } from './git.js';
import {
  openRepo,
  snapshotTree,
  listCheckpoints,
  createCheckpoint,
  deleteRefs,
  loadState,
  saveState,
} from './repo.js';
import { diffTrees, applyTree, actionable, skippedNested } from './restore.js';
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

async function applyPlan(ctx, plan) {
  const { repo, currentTree, state } = ctx;
  const { targetTree, title, yes, dryRun, saveKind, saveMeta, mutateState, doneMessage } = plan;
  const changes = diffTrees(repo, currentTree, targetTree);
  const todo = actionable(changes);
  out(c.bold(title));
  if (!todo.length) {
    out('Nothing to change: the working tree already matches that state.');
    return 0;
  }
  out(`\n${todo.length} file${todo.length === 1 ? '' : 's'} will change:`);
  for (const line of describeChanges(todo)) out(line);
  const nested = skippedNested(changes);
  if (nested.length) {
    out(c.yellow(`\nSkipping ${nested.length} nested git repo(s): ${nested.map((x) => x.path).join(', ')}`));
  }
  out(c.dim('Files ignored by .gitignore are not touched.'));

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

  // Save the current state first, so this operation can itself be reverted.
  const saved = createCheckpoint(repo, { kind: saveKind, ...saveMeta }, currentTree);
  mutateState(state, saved);
  state.lastApplied = { tree: targetTree, time: new Date().toISOString() };
  saveState(repo, state);

  applyTree(repo, currentTree, targetTree, changes);

  const after = snapshotTree(repo);
  if (after !== targetTree) {
    const left = actionable(diffTrees(repo, after, targetTree));
    if (left.length) {
      err(c.yellow(`\nWarning: ${left.length} path(s) could not be restored exactly:`));
      for (const line of describeChanges(left)) err(line);
    }
  }
  if (doneMessage) out(`\n${doneMessage}`);
  return 0;
}

// ---------------------------------------------------------------- undo

export async function cmdUndo({ cwd, n = 1, yes = false, dryRun = false }) {
  const ctx = load(cwd);
  const { turns, state, currentTree } = ctx;
  if (!turns.length) {
    err(NO_TURNS);
    return 1;
  }
  // Repeated undos walk further back, like an editor.
  const pos = currentPosition(state, currentTree);
  const base = pos && pos.targetSeq != null ? turnsBackOf(turns, pos.targetSeq) : 0;
  const k = base + n;
  const t = turns[k - 1];
  if (!t) {
    err(`Can't go back ${k} turn(s): only ${turns.length} recorded.`);
    return 1;
  }
  return applyPlan(ctx, {
    targetTree: t.start.tree,
    title: `Undo to the state before ${describeTurn(t)}`,
    yes,
    dryRun,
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

export async function cmdRedo({ cwd, yes = false, dryRun = false }) {
  const ctx = load(cwd);
  const { state, currentTree } = ctx;
  const top = state.stack[state.stack.length - 1];
  if (!top) {
    err('Nothing to redo.');
    return 1;
  }
  const moved = top.targetTree !== currentTree;
  if (moved) {
    out(c.yellow('Files changed since the undo. They are saved as a checkpoint before redo runs.'));
  }
  return applyPlan(ctx, {
    targetTree: top.savedTree,
    title: 'Redo: put back the state from before the last undo',
    yes,
    dryRun,
    saveKind: 'redo',
    saveMeta: { note: `before redo of checkpoint ${top.savedSeq}`, agent: 'agent-ctrlz' },
    mutateState(s) {
      s.stack.pop();
    },
    doneMessage: 'Done.',
  });
}

// ---------------------------------------------------------------- restore

export async function cmdRestore({ cwd, id, yes = false, dryRun = false }) {
  const ctx = load(cwd);
  const cp = ctx.checkpoints.find((x) => x.seq === id);
  if (!cp) {
    err(`No checkpoint with id ${id}. See \`npx agent-ctrlz list --all\`.`);
    return 1;
  }
  const pos = currentPosition(ctx.state, ctx.currentTree);
  return applyPlan(ctx, {
    targetTree: cp.tree,
    title: `Restore checkpoint ${cp.seq} (${cp.kind}, ${ago(cp.time)})`,
    yes,
    dryRun,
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
