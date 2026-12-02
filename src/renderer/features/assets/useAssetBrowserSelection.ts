import { useEffect, useMemo, useState, type KeyboardEvent } from 'react';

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
  const ids = current?.ids.filter(id => visible.has(id)) ?? [];
  const selectedIds = new Set(ids);
  const focusedId = available(current?.focused) ? current.focused : ids.at(-1) ?? null;
  const anchor = available(current?.anchor) ? current.anchor : focusedId;

  useEffect(() => {
    setSelection(previous => {
      if (!previous || previous.projectIdentity !== projectIdentity) return null;
      const retained = previous.ids.filter(id => visible.has(id));
      const focused = previous.focused && visible.has(previous.focused) ? previous.focused : retained.at(-1) ?? null;
      const nextAnchor = previous.anchor && visible.has(previous.anchor) ? previous.anchor : focused;
      return retained.length === previous.ids.length && focused === previous.focused && nextAnchor === previous.anchor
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
      const next = mode === 'extend-range' ? Array.from(new Set([...ids, ...range])) : range;
      setSelection({ projectIdentity, ids: next, anchor: anchor ?? id, focused: id });
      return;
    }
    const next = mode === 'toggle' ? (selectedIds.has(id) ? ids.filter(item => item !== id) : [...ids, id]) : [id];
    setSelection({ projectIdentity, ids: next, anchor: id, focused: id });
  };

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229) return;
    const target = event.target;
    if (!(target instanceof HTMLElement) || !event.currentTarget.contains(target) ||
        target.closest('input, textarea, select, [contenteditable], [role="menu"], [role="dialog"]')) return;
    if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 'a') {
      event.preventDefault();
      event.stopPropagation();
      setSelection({ projectIdentity, ids: orderedIds, anchor: anchor ?? orderedIds[0] ?? null, focused: focusedId });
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
