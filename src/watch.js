import { snapshotTree, createCheckpoint, loadState } from './repo.js';

const sleep = (ms, signal) =>
  new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(t);
      resolve();
    }, { once: true });
  });

/**
 * Agent-agnostic fallback: poll the working tree and record one turn per
 * burst of changes. When a change is first seen, the state from just before
 * it is saved as a turn-start; once nothing has changed for `quiet` ms, the
 * settled state is saved as the turn-end.
 *
 * Polling (not fs.watch) keeps behaviour the same on every OS and Node version,
 * and `git add` on a copied index only re-reads files whose stat changed.
 */
export async function watch(repo, { interval = 1000, quiet = 2000, signal, onEvent = () => {} } = {}) {
  let stable = snapshotTree(repo);
  let pending = null;
  let seenApplied = loadState(repo).lastApplied?.time;
  onEvent({ type: 'ready', tree: stable });
  while (!signal?.aborted) {
    await sleep(interval, signal);
    if (signal?.aborted) break;
    let tree;
    try {
      tree = snapshotTree(repo);
    } catch (e) {
      onEvent({ type: 'error', error: e });
      continue;
    }
    // Our own undo/redo/restore moved the tree: adopt it, don't record a turn.
    const applied = loadState(repo).lastApplied;
    if (applied && applied.time !== seenApplied) {
      seenApplied = applied.time;
      if (applied.tree === tree) {
        stable = tree;
        pending = null;
        onEvent({ type: 'adopted', tree });
        continue;
      }
    }
    const now = Date.now();
    if (!pending) {
      if (tree !== stable) {
        const start = createCheckpoint(
          repo,
          { kind: 'turn-start', agent: 'watch', session: `watch-${process.pid}`, prompt: null },
          stable,
        );
        pending = { latest: tree, changedAt: now, turn: start.seq };
        onEvent({ type: 'turn-start', checkpoint: start });
      }
    } else if (tree !== pending.latest) {
      pending.latest = tree;
      pending.changedAt = now;
    } else if (now - pending.changedAt >= quiet) {
      const end = createCheckpoint(
        repo,
        { kind: 'turn-end', agent: 'watch', session: `watch-${process.pid}` },
        tree,
      );
      onEvent({ type: 'turn-end', checkpoint: end });
      stable = tree;
      pending = null;
    }
  }
  // Close an open burst on exit so its end state is recorded too.
  if (pending) {
    try {
      const tree = snapshotTree(repo);
      const end = createCheckpoint(repo, { kind: 'turn-end', agent: 'watch', session: `watch-${process.pid}` }, tree);
      onEvent({ type: 'turn-end', checkpoint: end });
    } catch {
      /* ignore */
    }
  }
}
