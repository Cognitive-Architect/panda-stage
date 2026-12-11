export type BatchLineEdit =
  | { kind: 'insert'; after: number; text: string }
  | { kind: 'replace'; line: number; text: string }
  | { kind: 'move'; line: number; direction: -1 | 1 }
  | { kind: 'remove'; line: number }
  | { kind: 'remove-many'; positions: ReadonlySet<number> };

/** Preserve editor identities even when two displayed lines contain identical text. */
export function editBatchSourceLines(raw: string, edit: BatchLineEdit) {
  let lines = (raw ? raw.split(/\r?\n/u) : []).map((text, index) => ({ text, from: index + 1 }));
  if (edit.kind === 'remove-many') {
    lines = lines.filter(({ from }) => !edit.positions.has(from));
  } else if (edit.kind === 'insert') {
    lines.splice(edit.after, 0, { from: 0, text: edit.text });
  } else {
    const index = edit.line - 1;
    const current = lines[index];
    if (!current) return null;
    if (edit.kind === 'replace') {
      if (current.text === edit.text || /[\r\n]/u.test(edit.text)) return null;
      lines[index] = { ...current, text: edit.text };
    } else if (edit.kind === 'remove') {
      lines.splice(index, 1);
    } else {
      let target = index + edit.direction;
      while (lines[target] && !lines[target]!.text.trim()) target += edit.direction;
      if (!lines[target]) return null;
      [lines[index], lines[target]] = [lines[target]!, current];
    }
  }
  const newPosition = new Map<number, number>();
  for (const [index, row] of lines.entries()) {
    if (row.from !== 0) newPosition.set(row.from, index + 1);
  }
  return { raw: lines.map(({ text }) => text).join('\n'), newPosition };
}
