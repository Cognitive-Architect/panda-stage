type Relationship = { before: string | null; after: string | null };
type ReviewRecord = { changes: readonly { semantics?: Relationship }[] };
const encoder = new TextEncoder();
// A compact file from another machine must not expand into hundreds of MB
// when the review is sent to the editor. The ordinary file limit still applies.
const maxExpandedBytes = 16 * 1024 * 1024;

/** Preserve the original JSON whenever possible. Only the on-disk form of a
 * large take may point to a previous row's identical layer relationships. */
export function serializeRehearsalRecord(record: ReviewRecord, budget: number): string {
  const plain = JSON.stringify(record);
  const size = encoder.encode(plain).length;
  if (size <= budget || size > maxExpandedBytes) return plain;
  const first = new Map<string, number>();
  const changes = record.changes.map((change, index) => {
    if (!change.semantics) return change;
    const key = JSON.stringify(change.semantics);
    const earlier = first.get(key);
    if (earlier !== undefined) return { ...change, semantics: earlier };
    first.set(key, index);
    return change;
  });
  return JSON.stringify({ ...record, changes });
}

/** Restore the native shape before running the full draft or receipt schema.
 * A reference can name only a preceding literal, never another reference. */
export function parseRehearsalRecord(text: string): unknown {
  const record = JSON.parse(text);
  if (!Array.isArray(record?.changes)) return record;
  const originals = new Map<number, { value: unknown; bytes: number }>();
  let size = encoder.encode(text).length;
  for (const [index, change] of record.changes.entries()) {
    const rel = change?.semantics;
    if (typeof rel === 'number') {
      const original = originals.get(rel);
      if (!original) throw new Error('Invalid rehearsal relationship reference.');
      size += original.bytes - String(rel).length;
      if (size > maxExpandedBytes) throw new Error('The expanded rehearsal record is too large.');
      change.semantics = original.value;
    } else if (rel && typeof rel === 'object') {
      originals.set(index, { value: rel, bytes: encoder.encode(JSON.stringify(rel)).length });
    }
  }
  return record;
}
