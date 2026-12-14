import { useEffect } from 'react';
import { isEditableKeyboardTarget, isImeComposingEvent, isMenuOrModalKeyboardTarget, type ImeKeyboardEvent } from '../../ui/keyboard';

export type HistoryShortcut = 'undo' | 'redo' | 'repeat' | null;

export function resolveHistoryShortcut(
  event: Pick<
    KeyboardEvent,
    | 'key'
    | 'ctrlKey'
    | 'metaKey'
    | 'shiftKey'
    | 'altKey'
    | 'defaultPrevented'
    | 'target'
  > & ImeKeyboardEvent,
): HistoryShortcut {
  if (
    event.defaultPrevented ||
    event.altKey ||
    isImeComposingEvent(event) ||
    isEditableKeyboardTarget(event.target) ||
    isMenuOrModalKeyboardTarget(event.target)
  ) {
    return null;
  }
  const key = event.key.toLowerCase();
  if (!event.ctrlKey && !event.metaKey) {
    if (key === 'r' && event.shiftKey) return 'repeat';
    return null;
  }
  if (key === 'z') return event.shiftKey ? 'redo' : 'undo';
  if (key === 'y' && !event.shiftKey) return 'redo';
  return null;
}

export function useHistoryShortcuts(
  onUndo: () => void,
  onRedo: () => void,
  onRepeat?: () => void,
): void {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      const shortcut = resolveHistoryShortcut(event);
      if (!shortcut) return;
      if (shortcut === 'repeat') {
        if (!onRepeat) return;
        event.preventDefault();
        onRepeat();
        return;
      }
      event.preventDefault();
      if (shortcut === 'undo') onUndo();
      else onRedo();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onRedo, onRepeat, onUndo]);
}
