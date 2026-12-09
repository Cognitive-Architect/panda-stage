export function toggleSelectionId<Id>(ids: readonly Id[], id: Id): Id[] {
  return ids.includes(id) ? ids.filter((candidate) => candidate !== id) : [...ids, id];
}

export function eligibleSelectionIds<Id>(ids: readonly Id[], eligible: ReadonlySet<Id>): Id[] {
  return [...new Set(ids.filter((id) => eligible.has(id)))];
}

export function sameSelectionIds<Id>(left: readonly Id[], right: readonly Id[]): boolean {
  return left.length === right.length && left.every((id, index) => id === right[index]);
}
