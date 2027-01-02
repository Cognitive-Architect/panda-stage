import {
  useCallback,
  useEffect,
  useState,
  useSyncExternalStore,
} from 'react';
import {
  editorProjectStore,
  historyStore,
} from '../../stores/EditorProjectStore';
import { repeatCommandStore } from '../../stores/repeatCommandStore';
import { useHistoryShortcuts } from './useHistoryShortcuts';

export function useHistoryCommands(disabled = false) {
  const history = useSyncExternalStore(
    editorProjectStore.subscribeHistoryPresentation,
    historyStore.getSnapshot,
    historyStore.getSnapshot,
  );
  const lastRepeatable = useSyncExternalStore(
    repeatCommandStore.subscribe,
    repeatCommandStore.getLastCommand,
    repeatCommandStore.getLastCommand,
  );
  const [status, setStatus] = useState(
    'Ctrl+Z 撤销；Ctrl+Y 或 Ctrl+Shift+Z 重做；Shift+R 重复上次操作。',
  );
  const [error, setError] = useState<string | null>(null);
  const run = useCallback((direction: 'undo' | 'redo') => {
    if (disabled) return;
    const isUndo = direction === 'undo';
    const { nextUndoLabel, nextRedoLabel } = historyStore.getSnapshot();
    const label = isUndo ? nextUndoLabel : nextRedoLabel;
    const verb = isUndo ? '撤销' : '重做';
    try {
      const applied = isUndo ? editorProjectStore.undo(true) : editorProjectStore.redo();
      setError(null);
      setStatus(applied ? `已${verb}：${label ?? '编辑操作'}` : `没有可${verb}的操作。`);
    } catch (reason) {
      setError(reason instanceof Error && reason.message.trim() ? reason.message : `${verb}失败，请重试。`);
    }
  }, [disabled]);
  const undo = useCallback(() => run('undo'), [run]);
  const redo = useCallback(() => run('redo'), [run]);
  const repeatLast = useCallback(() => {
    if (disabled) return;
    const result = repeatCommandStore.repeatOnCurrentSelection();
    if (result.ok) {
      setError(null);
      const skippedNote = result.skippedCount > 0 ? `（跳过 ${result.skippedCount} 项）` : '';
      setStatus(`已重复：${result.label}（作用于 ${result.appliedCount} 项${skippedNote}）`);
    } else {
      setError(result.reason);
    }
  }, [disabled]);
  useEffect(() => {
    if (history.undoCount === 0 && history.redoCount === 0) {
      setStatus('当前项目尚无可撤销操作。');
      setError(null);
    }
  }, [history.redoCount, history.undoCount]);
  const clearError = useCallback(() => setError(null), []);
  useHistoryShortcuts(undo, redo, repeatLast);

  return { history, undo, redo, repeatLast, lastRepeatable, status, error, clearError,
    undoOrigin: historyStore.origin('undo'), redoOrigin: historyStore.origin('redo') };
}
