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
import { useHistoryShortcuts } from './useHistoryShortcuts';

export function useHistoryCommands(disabled = false) {
  const history = useSyncExternalStore(
    historyStore.subscribe,
    historyStore.getSnapshot,
    historyStore.getSnapshot,
  );
  const [status, setStatus] = useState(
    'Ctrl+Z 撤销；Ctrl+Y 或 Ctrl+Shift+Z 重做。',
  );
  const [error, setError] = useState<string | null>(null);
  const run = useCallback((direction: 'undo' | 'redo') => {
    if (disabled) return;
    const isUndo = direction === 'undo';
    const { nextUndoLabel, nextRedoLabel } = historyStore.getSnapshot();
    const label = isUndo ? nextUndoLabel : nextRedoLabel;
    const verb = isUndo ? '撤销' : '重做';
    try {
      const applied = isUndo ? editorProjectStore.undo() : editorProjectStore.redo();
      setError(null);
      setStatus(applied ? `已${verb}：${label ?? '编辑操作'}` : `没有可${verb}的操作。`);
    } catch (reason) {
      setError(reason instanceof Error && reason.message.trim() ? reason.message : `${verb}失败，请重试。`);
    }
  }, [disabled]);
  const undo = useCallback(() => run('undo'), [run]);
  const redo = useCallback(() => run('redo'), [run]);
  useEffect(() => {
    if (history.undoCount === 0 && history.redoCount === 0) {
      setStatus('当前项目尚无可撤销操作。');
      setError(null);
    }
  }, [history.redoCount, history.undoCount]);
  const clearError = useCallback(() => setError(null), []);
  useHistoryShortcuts(undo, redo);

  return { history, undo, redo, status, error, clearError };
}
