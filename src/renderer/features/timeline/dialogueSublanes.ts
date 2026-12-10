import type { Dialogue } from '../../../domain';

/** First available row in start order is optimal for intervals; touching ends may reuse a row. */
export function placeDialogueSublanes(dialogues: readonly Dialogue[]) {
  const rows = new Map<string, number>();
  const occupiedThrough: number[] = [];
  const scheduled = dialogues.filter(({ startMs, endMs }) => startMs < endMs).sort((a, b) =>
    a.startMs - b.startMs || a.endMs - b.endMs || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  for (const dialogue of scheduled) {
    const vacant = occupiedThrough.findIndex((endMs) => endMs <= dialogue.startMs);
    const row = vacant === -1 ? occupiedThrough.length : vacant;
    occupiedThrough[row] = dialogue.endMs;
    rows.set(dialogue.id, row);
  }
  return { rowByDialogue: rows, rowCount: Math.max(1, occupiedThrough.length) };
}
