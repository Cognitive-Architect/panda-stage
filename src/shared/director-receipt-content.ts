import type { StoryLocation } from '../domain/models/editorialStoryLocation';
import type { DirectorReceipt } from './desktop-automation-director-api';

/** Only match recorded content or labels. Do not mistake internal IDs, file
 * paths or current same-named assets for historical evidence. */
export function directorReceiptMatchesContent(receipt: DirectorReceipt, query: string): boolean {
  const term = query.trim().normalize('NFC').toLocaleLowerCase();
  const matches = (value: unknown) => typeof value === 'string' && value.normalize('NFC').toLocaleLowerCase().includes(term);
  const contentKeys = new Set(['text', 'name', 'label']);
  function recorded(value: unknown): boolean {
    if (Array.isArray(value)) return value.some(recorded);
    if (!value || typeof value !== 'object') return false;
    return Object.entries(value).some(([key, child]) => (contentKeys.has(key) && matches(child)) || recorded(child));
  }
  return !!term && (matches(receipt.title) || matches(receipt.styleChoice?.label) ||
    matches(receipt.styleChoice?.source) || receipt.changes.some(change => {
      const last = change.path.at(-1);
      return !!change.sources?.some(source => matches(source.label)) ||
        (!!last && 'field' in last && contentKeys.has(last.field) &&
          (matches(change.before) || matches(change.after))) ||
        recorded(change.before) || recorded(change.after);
    }));
}

/** Old receipts without occurrence identity remain source-only evidence. */
export function directorReceiptStoryScope(receipt: DirectorReceipt, target: StoryLocation): 'exact-event' | 'same-appearance' | 'source-only' | 'other-appearance' {
  const locations = receipt.reviewLocations?.filter(row => row.shotId === target.shotId) ?? [];
  const matched = locations.filter(row => row.sequenceId === target.sequenceId && row.occurrenceId === target.occurrenceId &&
    (row.takeId ?? row.nativeTakeId) === target.takeId);
  if (matched.some(row => row.contextEventIds.includes(target.eventId))) return 'exact-event';
  if (matched.length) return 'same-appearance';
  const style = receipt.styleRevisionScope?.occurrence ?? receipt.styleChoice?.occurrence;
  if (style && receipt.shotIds.includes(target.shotId)) {
    return style.sequenceId === target.sequenceId && style.occurrenceId === target.occurrenceId &&
      (style.takeId ?? style.nativeTakeId) === target.takeId ? 'same-appearance' : 'other-appearance';
  }
  return locations.length ? 'other-appearance' : 'source-only';
}
