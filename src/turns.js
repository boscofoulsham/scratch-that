// A "turn" is one agent response to one prompt (or, in watch mode, one burst
// of file changes). Each turn starts with a `turn-start` checkpoint (the state
// of the tree right before the agent acted) and usually ends with a
// `turn-end` checkpoint. Undoing a turn means restoring its start tree.

const sameTurn = (start, cp) => {
  if (start.turn && cp.turn) return start.turn === cp.turn;
  if (start.session && cp.session) return start.session === cp.session;
  return start.agent === cp.agent;
};

/**
 * Build the list of turns, newest first. `currentTree` is used as the "after"
 * state of the newest turn when it has not ended yet.
 * Each turn: { number, start, end, afterTree }
 */
export function buildTurns(checkpoints, currentTree) {
  const turns = [];
  checkpoints.forEach((cp, i) => {
    if (cp.kind !== 'turn-start') return;
    const later = checkpoints.slice(i + 1);
    // The matching end for this turn, unless another turn of the same
    // session started first (then this one was interrupted).
    let end = null;
    for (const next of later) {
      const sameSession = cp.session ? next.session === cp.session : next.agent === cp.agent;
      if (next.kind === 'turn-start' && sameSession) break;
      if (next.kind === 'turn-end' && sameTurn(cp, next)) {
        end = next;
        break;
      }
    }
    const afterTree = end ? end.tree : later.length ? later[0].tree : currentTree;
    turns.push({ start: cp, end, afterTree });
  });
  turns.reverse();
  turns.forEach((t, i) => {
    t.number = i + 1;
  });
  return turns;
}

/** Index (1-based turns-back) of the turn whose start has this seq, or 0. */
export function turnsBackOf(turns, seq) {
  const t = turns.find((x) => x.start.seq === seq);
  return t ? t.number : 0;
}
