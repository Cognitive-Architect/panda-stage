import { useEffect, useMemo, useState, type KeyboardEvent } from 'react';
import {
  isEditableKeyboardTarget,
  isImeComposingEvent,
  isMenuOrModalKeyboardTarget,
} from '../../ui/keyboard';
import {
  eligibleSelectionIds,
  sameSelectionIds,
  toggleSelectionId,
} from '../../ui/selectionIds';

interface BrowserSelection<Id extends string> {
  projectIdentity: string;
  ids: readonly Id[];
  anchor: Id | null;
  focused: Id | null;
}

type SelectionMode = 'single' | 'toggle' | 'range' | 'extend-range' | 'context';

export function useAssetBrowserSelection<Id extends string>(projectIdentity: string, orderedIds: readonly Id[]) {
  const [selection, setSelection] = useState<BrowserSelection<Id> | null>(null);
  const visible = useMemo(() => new Set(orderedIds), [orderedIds]);
  const available = (id: Id | null | undefined): id is Id => id != null && visible.has(id);
  const current = selection?.projectIdentity === projectIdentity ? selection : null;
  const ids = useMemo(() => current ? eligibleSelectionIds(current.ids, visible) : [], [current, visible]);
  const selectedIds = useMemo(() => new Set(ids), [ids]);
  const focusedId = available(current?.focused) ? current.focused : ids.at(-1) ?? null;
  const anchor = available(current?.anchor) ? current.anchor : focusedId;

  useEffect(() => {
    setSelection(previous => {
      if (!previous || previous.projectIdentity !== projectIdentity) return null;
      const retained = eligibleSelectionIds(previous.ids, visible);
      const focused = previous.focused && visible.has(previous.focused) ? previous.focused : retained.at(-1) ?? null;
      const nextAnchor = previous.anchor && visible.has(previous.anchor) ? previous.anchor : focused;
      return sameSelectionIds(retained, previous.ids) && focused === previous.focused && nextAnchor === previous.anchor
        ? previous : { projectIdentity, ids: retained, anchor: nextAnchor, focused };
    });
  }, [projectIdentity, visible]);

  const select = (id: Id, mode: SelectionMode = 'single') => {
    if (!visible.has(id)) return;
    if (mode === 'context' && selectedIds.has(id)) {
      setSelection({ projectIdentity, ids, anchor, focused: id });
      return;
    }
    if (mode === 'range' || mode === 'extend-range') {
      const start = orderedIds.indexOf(anchor ?? id);
      const end = orderedIds.indexOf(id);
      const range = orderedIds.slice(Math.min(start, end), Math.max(start, end) + 1);
      const next = mode === 'extend-range' ? eligibleSelectionIds([...ids, ...range], visible) : range;
      setSelection({ projectIdentity, ids: next, anchor: anchor ?? id, focused: id });
      return;
    }
    const next = mode === 'toggle' ? toggleSelectionId(ids, id) : [id];
    setSelection({ projectIdentity, ids: next, anchor: id, focused: id });
  };

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.defaultPrevented || isImeComposingEvent(event)) return;
    const target = event.target;
    if (!(target instanceof HTMLElement) || !event.currentTarget.contains(target) ||
        isEditableKeyboardTarget(target) ||
        Boolean(target.closest('[contenteditable]')) ||
        isMenuOrModalKeyboardTarget(target)) return;
    if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 'a') {
      event.preventDefault();
      event.stopPropagation();
      setSelection({ projectIdentity, ids: eligibleSelectionIds(orderedIds, visible), anchor: anchor ?? orderedIds[0] ?? null, focused: focusedId });
    } else if (event.key === 'Escape' && ids.length > 0) {
      event.preventDefault();
      event.stopPropagation();
      setSelection(null);
    }
  };

  return { selectedIds, focusedId, select, clear: () => setSelection(null), onKeyDown };
}

export function assetSelectionMode(event: { ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }): SelectionMode {
  const toggle = event.ctrlKey || event.metaKey;
  if (event.shiftKey) return toggle ? 'extend-range' : 'range';
  return toggle ? 'toggle' : 'single';
}
