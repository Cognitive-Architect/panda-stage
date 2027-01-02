import { CREATIVE_TOOL_GROUPS, type CreativeToolId } from '../features/tools/creativeToolCatalog';
import { useEffect, useSyncExternalStore, type ReactNode, type Ref } from 'react';
import { canvasViewportStore } from '../stores/canvasViewportStore';
import * as Menu from '@radix-ui/react-dropdown-menu';
import { Check, Download, LoaderCircle, Pause, Play, Redo2, Save, Undo2, X } from 'lucide-react';
import { useHistoryCommands } from '../features/editor/HistoryControls';
import { isEditableKeyboardTarget, isImeComposingEvent, isMenuOrModalKeyboardTarget } from '../ui/keyboard';
import { formatTimecode } from '../features/timeline/timeGeometry';
import { useTimelineCurrentTime } from '../features/timeline/timelineUiStore';
import { historyStore, type EditorProjectSnapshot } from '../stores/EditorProjectStore';
import { Button, DecorativeIcon, IconButton } from '../ui';

export type ProjectSaveState = 'saved' | 'dirty' | 'saving' | 'failed';

interface WorkbenchCommandBarProps {
  windowMenu: ReactNode;
  fileMenuTrigger?: Ref<HTMLButtonElement>;
  snapshot: EditorProjectSnapshot;
  shotId: string | null;
  busy: boolean;
  navigationBlocked: boolean;
  modalOpen: boolean;
  previewOpen: boolean;
  exportBusy: boolean;
  exportOpen: boolean;
  saveState: ProjectSaveState;
  savingRevision?: number | null;
  saveConflict?: boolean;
  onReopenDisk?(): void;
  saveFailureFeedbackDismissed?: boolean;
  status: string;
  recoveryWriteFailed?: boolean;
  onDismissStatus?(): void;
  onShotChange(id: string): void;
  onNew(): void;
  onOpen(): void;
  onSave(): void;
  onSaveCopy(): void;
  onProjectHandoff?(): void;
  onClose(): void;
  onProjectCenter(): void;
  onFolder(): void;
  onImport(kind: 'files' | 'fla' | 'project'): void;
  onPreview(): void;
  onRehearsal?(): void;
  playbackStatus?: 'idle' | 'preparing' | 'playing';
  playbackAvailable?: boolean;
  onPlaybackToggle?(): void;
  onPlaybackStep?(direction: -1 | 1): void;
  onExport(): void;
  onExportSettings(): void;
  onExportQueue?(): void;
  onOpenPerformanceNotes?(): void;
  onCanvasView(mode: 'fit' | 'actual'): void;
  onOpenTool?(tool: CreativeToolId): void;
}

const QUIET_STATUS_MESSAGES = new Set([
  'Ready',
  '项目已打开，暂无未保存更改。',
  '已从最近项目打开，暂无未保存更改。',
  '新项目已创建并打开，暂无未保存更改。',
  '已返回编辑器，当前镜头与编辑状态保持不变。',
  '已打开项目文件夹。',
  '项目已保存。',
  '已取消关闭，当前项目保持打开。',
  '已忽略本次恢复内容，恢复文件仍保留。',
]);

function CommandMenu({ label, children, testId, triggerRef }: {
  label: string; children: ReactNode; testId?: string; triggerRef?: Ref<HTMLButtonElement>;
}) {
  return <Menu.Root>
    <Menu.Trigger asChild><Button ref={triggerRef} variant="secondary" data-testid={testId}>{label}</Button></Menu.Trigger>
    <Menu.Portal><Menu.Content className="workbench-menu" align="start" sideOffset={4}>
      {children}
    </Menu.Content></Menu.Portal>
  </Menu.Root>;
}

function WorkbenchPlayheadReadout(): React.JSX.Element {
  const currentTimeMs = useTimelineCurrentTime();
  return <output aria-label="播放头位置">{formatTimecode(currentTimeMs)}</output>;
}

export function WorkbenchCommandBar({
  windowMenu, fileMenuTrigger, snapshot, shotId, busy, navigationBlocked, modalOpen, previewOpen,
  exportBusy, exportOpen, saveState, savingRevision, saveConflict, recoveryWriteFailed, onReopenDisk, saveFailureFeedbackDismissed = false, status, onDismissStatus, onShotChange, onNew, onOpen,
  onSave, onSaveCopy, onProjectHandoff, onClose, onProjectCenter, onFolder, onImport, onPreview, onExport,
  onExportSettings, onExportQueue, onOpenPerformanceNotes, onCanvasView, onRehearsal, onOpenTool, playbackStatus = 'idle', playbackAvailable = true, onPlaybackToggle, onPlaybackStep,
}: WorkbenchCommandBarProps) {
  const blocked = busy || modalOpen || previewOpen;
  const lightPlayback = useSyncExternalStore(canvasViewportStore.subscribe, canvasViewportStore.getLightPlayback,
    canvasViewportStore.getLightPlayback);
  const navigationDisabled = blocked || navigationBlocked;
  const saveDisabled = blocked || !snapshot.dirty ||
    (saveState === 'saving' && (savingRevision == null || savingRevision >= snapshot.revision));
  const previewDisabled = blocked || !shotId;
  const playbackDisabled = previewDisabled || !playbackAvailable;
  const playing = playbackStatus === 'playing';
  const preparing = playbackStatus === 'preparing';
  const playbackLabel = preparing ? '取消播放' : playing ? '暂停' : '播放';
  const settingsDisabled = blocked || exportBusy;
  const {
    history, undo, redo, repeatLast, lastRepeatable, status: historyStatus, error: historyError, clearError: clearHistoryError,
  } = useHistoryCommands(blocked);
  const saveTitle = saveState === 'saving' ? (saveDisabled ? '保存中' : '保存当前修订') : saveState === 'failed' ? '保存失败，重试保存' : saveState === 'dirty' ? '保存项目（有未保存更改）' : '保存项目';
  const exportLabel = exportBusy || exportOpen ? '显示导出任务' : ({
    mp4: '导出视频', webm: '导出 WebM', gif: '导出 GIF',
    'png-sequence': '导出 PNG 序列', 'sprite-sheet': '导出精灵图',
  })[snapshot.project.exportPreferences?.format ?? 'mp4'];
  // Let later workbench feedback replace a previous history rejection in the same slot.
  useEffect(clearHistoryError, [clearHistoryError, status, saveState, snapshot.projectRoot]);
  const feedback = historyError ?? status.trim();
  const feedbackVisible =
    (saveState === 'failed' && !saveFailureFeedbackDismissed) ||
    (Boolean(feedback) && !QUIET_STATUS_MESSAGES.has(feedback));

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.altKey || event.shiftKey || event.repeat || isImeComposingEvent(event) ||
        isEditableKeyboardTarget(event.target) || isMenuOrModalKeyboardTarget(event.target)) return;
      if (!event.ctrlKey && !event.metaKey) {
        if (playbackDisabled || (event.target instanceof Element && event.target.closest(
          'button, summary, a[href], [role="button"], [role="tab"], [role="slider"], [role="listbox"], [role="treeitem"]',
        ))) return;
        if (event.code === 'Space' && onPlaybackToggle) {
          if (playbackStatus === 'idle' && document.querySelector('[data-testid="project-canvas-viewport"][data-view-mode="actual"]:hover')) return;
          event.preventDefault();
          onPlaybackToggle();
        } else if ((event.key === 'ArrowLeft' || event.key === 'ArrowRight') && onPlaybackStep) {
          event.preventDefault();
          onPlaybackStep(event.key === 'ArrowLeft' ? -1 : 1);
        }
        return;
      }
      const key = event.key.toLowerCase();
      if (key === 's' && !saveDisabled) {
        event.preventDefault();
        onSave();
      } else if (key === 'm' && !settingsDisabled) {
        event.preventDefault();
        onExportSettings();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onExportSettings, onSave, saveDisabled, settingsDisabled, playbackDisabled, playbackStatus, onPlaybackToggle, onPlaybackStep]);

  return <header className="workbench-command-bar" data-testid="workbench-command-bar">
    <div className="workbench-menu-bar">
      <span className="workbench-brand">Panda Stage</span>
      <CommandMenu label="文件" testId="workbench-file-menu" triggerRef={fileMenuTrigger}>
        <Menu.Item disabled={navigationDisabled} onSelect={onNew}>新建项目…</Menu.Item>
        <Menu.Item disabled={navigationDisabled} onSelect={onOpen}>打开项目…</Menu.Item>
        <Menu.Item disabled={saveDisabled} onSelect={onSave}>保存项目 <kbd>Ctrl+S</kbd></Menu.Item>
        <Menu.Item disabled={blocked} onSelect={onSaveCopy} data-testid="quick-action-save-copy">保存工程副本…</Menu.Item>
        {onProjectHandoff && <Menu.Item disabled={navigationDisabled} onSelect={onProjectHandoff} data-testid="quick-action-project-handoff">工程封存与接收…</Menu.Item>}
        <Menu.Item disabled={blocked} onSelect={onFolder} data-testid="quick-action-folder">打开项目文件夹</Menu.Item>
        <Menu.Separator />
        <Menu.Item disabled={navigationDisabled} onSelect={() => onImport('files')}>导入素材…</Menu.Item>
        <Menu.Item disabled={navigationDisabled} onSelect={() => onImport('fla')}>导入 FLA / XFL…</Menu.Item>
        <Menu.Item disabled={navigationDisabled} onSelect={() => onImport('project')} data-testid="quick-action-import-project">从其他工程导入…</Menu.Item>
        <Menu.Separator />
        <Menu.Item disabled={settingsDisabled} onSelect={onExportSettings} data-testid="quick-action-export-settings">导出设置… <kbd>Ctrl+M</kbd></Menu.Item>
        {onExportQueue && <Menu.Item disabled={blocked} onSelect={onExportQueue}>导出队列…</Menu.Item>}
        <Menu.Item disabled={navigationDisabled} onSelect={onProjectCenter} data-testid="quick-action-home" data-task4-core="project-center">项目中心</Menu.Item>
        <Menu.Item disabled={navigationDisabled} onSelect={onClose} data-testid="quick-action-close" data-task4-core="close-project">关闭当前项目…</Menu.Item>
      </CommandMenu>
      <CommandMenu label="编辑">
        <Menu.Item disabled={blocked || history.undoCount === 0} onSelect={undo}>撤销 <kbd>Ctrl+Z</kbd></Menu.Item>
        <Menu.Item disabled={blocked || history.redoCount === 0} onSelect={redo}>重做 <kbd>Ctrl+Y</kbd></Menu.Item>
        <Menu.Separator />
        <Menu.Item
          disabled={blocked || !lastRepeatable}
          onSelect={repeatLast}
          data-testid="menu-repeat-last"
        >
          重复上次操作{lastRepeatable ? `（${lastRepeatable.label}）` : ''} <kbd>Shift+R</kbd>
        </Menu.Item>
      </CommandMenu>
      <CommandMenu label="视图">
        <Menu.Item disabled={blocked} onSelect={() => onCanvasView('fit')}>画布适合窗口</Menu.Item>
        <Menu.Item disabled={blocked} onSelect={() => onCanvasView('actual')}>画布实际大小</Menu.Item>
        <Menu.CheckboxItem disabled={blocked} checked={lightPlayback} onCheckedChange={canvasViewportStore.setLightPlayback}>
          <Menu.ItemIndicator><DecorativeIcon icon={Check} /></Menu.ItemIndicator>工作台轻量回放
        </Menu.CheckboxItem>
        <Menu.Item disabled={previewDisabled} onSelect={onPreview} data-testid="quick-action-preview">成片预览…</Menu.Item>
        {onOpenPerformanceNotes && <Menu.Item disabled={blocked || playbackStatus !== 'idle'}
          onSelect={onOpenPerformanceNotes} data-testid="workbench-performance-notes">表演场记…</Menu.Item>}
        {onRehearsal && <Menu.Item disabled={previewDisabled} onSelect={onRehearsal}>排练…</Menu.Item>}
      </CommandMenu>
      {onOpenTool && <CommandMenu label="工具" testId="workbench-tool-menu">
        {CREATIVE_TOOL_GROUPS.map(({ label, tools }) => <Menu.Group key={label}>
          <Menu.Label className="workbench-tool-menu-label">{label}</Menu.Label>
          {tools.map(({ id, label: toolLabel }) => <Menu.Item key={id} disabled={blocked || playbackStatus !== 'idle'}
            onSelect={() => onOpenTool(id)}>{toolLabel}…</Menu.Item>)}
        </Menu.Group>)}
      </CommandMenu>}
      {windowMenu}
      <span className="workbench-project-name" title={snapshot.project.name}>{snapshot.project.name}</span>
    </div>
    <div className="workbench-command-row">
      <div className="workbench-command-history" data-testid="history-controls" data-undo-count={history.undoCount} data-redo-count={history.redoCount}>
        <IconButton variant="secondary" aria-label="撤销" title={history.nextUndoLabel ? '撤销 · ' + history.nextUndoLabel + '（' + historyStore.origin('undo') + '）' : '撤销'}
          icon={<DecorativeIcon icon={Undo2} />} disabled={blocked || history.undoCount === 0} onClick={undo} />
        <IconButton variant="secondary" aria-label="重做" title={history.nextRedoLabel ? '重做 · ' + history.nextRedoLabel + '（' + historyStore.origin('redo') + '）' : '重做'}
          icon={<DecorativeIcon icon={Redo2} />} disabled={blocked || history.redoCount === 0} onClick={redo} />
        <output className="workbench-history-status" aria-live="polite" data-testid="history-status">{historyStatus}</output>
      </div>
      <select aria-label="切换镜头" value={shotId ?? ''} disabled={navigationDisabled}
        onChange={event => onShotChange(event.target.value)}>
        {snapshot.project.shots.map(shot => <option key={shot.id} value={shot.id}>{shot.name}</option>)}
      </select>
      <div className="workbench-command-preview">
        <IconButton variant="secondary" aria-label={playbackLabel} title={playbackLabel}
          icon={<DecorativeIcon icon={preparing ? LoaderCircle : playing ? Pause : Play} />}
          disabled={playbackDisabled} onClick={onPlaybackToggle ?? onPreview} aria-pressed={playing} aria-busy={preparing}
          data-playback-status={playbackStatus} data-task4-core="product-preview" data-testid="quick-action-play" />
        <WorkbenchPlayheadReadout />
      </div>
      <div className="workbench-command-output">
        <IconButton variant="secondary" aria-label={saveTitle} title={saveState === 'saved' ? '保存项目（已保存）' : saveTitle} data-task4-core="save-project" aria-busy={saveState === 'saving'}
          icon={<DecorativeIcon icon={saveState === 'saving' ? LoaderCircle : Save} />} disabled={saveDisabled}
          onClick={onSave} data-testid="quick-action-save" data-save-state={saveState} />
        <Button className="ui-icon-label workbench-export" aria-busy={exportBusy} disabled={blocked} onClick={onExport}
          title={exportLabel} data-testid="quick-action-export">
          <DecorativeIcon icon={exportBusy ? LoaderCircle : Download} />{exportLabel}
        </Button>
      </div>
    </div>
    {saveConflict || feedbackVisible ? <div className="workbench-command-feedback" data-testid="editor-action-feedback">
      <output data-testid="editor-action-status" role="status">
        {feedback || '保存失败，请重试。'}
      </output>
      {(saveConflict || (recoveryWriteFailed && !historyError)) && <Button variant="secondary" disabled={blocked} onClick={onSaveCopy}>另存当前副本</Button>}
      {saveConflict && onReopenDisk && <Button variant="secondary" disabled={navigationDisabled} onClick={onReopenDisk}>重开磁盘稿</Button>}
      {onDismissStatus || historyError ? <IconButton
        aria-label="关闭提示"
        className="workbench-feedback-dismiss"
        data-testid="dismiss-editor-status"
        icon={<DecorativeIcon icon={X} size={14} />}
        onClick={() => {
          clearHistoryError();
          onDismissStatus?.();
        }}
        title="关闭提示"
        variant="secondary"
      /> : null}
    </div> : saveState === 'saving' ? <output className="workbench-command-feedback" role="status">保存中</output> : null}
  </header>;
}
