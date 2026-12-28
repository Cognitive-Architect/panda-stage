import {
  useEffect,
  useState,
  useSyncExternalStore,
} from 'react';
import {
  ArrowDown,
  ArrowUp,
  BringToFront,
  ClipboardPaste,
  Copy,
  Lock,
  SendToBack,
  ShieldCheck,
  Trash2,
  Unlock,
} from 'lucide-react';
import type { LayerOrderAction } from '../../../domain';
import { editorProjectStore } from '../../stores/EditorProjectStore';
import { layerStore } from '../../stores/layerStore';
import { selectionStore } from '../../stores/selectionStore';
import { shotStore } from '../../stores/shotStore';
import { Button, DecorativeIcon } from '../../ui';
import { hasVisibleModal } from '../../ui/hasVisibleModal';
import { isEditableKeyboardTarget, isImeComposingEvent, isMenuOrModalKeyboardTarget, type ImeKeyboardEvent } from '../../ui/keyboard';
import { timelineUiStore } from '../timeline/timelineUiStore';
import {
  analyzeLayerDeleteImpact,
  sameLayerDeleteImpact,
  type LayerDeleteImpact,
} from './layerDeleteSafety';
import './inspector-layer-details.css';

export function isShotListKeyboardTarget(target: EventTarget | null): boolean {
  return typeof Element !== 'undefined' && target instanceof Element &&
    Boolean(target.closest('[data-shot-list-keyboard-scope="true"]'));
}
export function isLayerListKeyboardTarget(target: EventTarget | null): boolean {
  return typeof Element !== 'undefined' && target instanceof Element &&
    Boolean(target.closest('[data-layer-list-keyboard-scope="true"]'));
}
export function shouldDeleteSelectedLayer(
  event: Pick<KeyboardEvent, 'key' | 'target' | 'defaultPrevented'> & ImeKeyboardEvent,
  selectedLayerId: string | null,
  backgroundLayerSelected = false,
): boolean {
  return (
    Boolean(selectedLayerId) &&
    !backgroundLayerSelected &&
    !event.defaultPrevented &&
    (event.key === 'Delete' || event.key === 'Backspace') &&
    !isImeComposingEvent(event) &&
    !isEditableKeyboardTarget(event.target) &&
    !isMenuOrModalKeyboardTarget(event.target) &&
    !isShotListKeyboardTarget(event.target) &&
    !isLayerListKeyboardTarget(event.target)
  );
}

export interface LayerOrderControlsProps {
  compact?: boolean;
  backgroundLayerSelected?: boolean;
  showLockControl?: boolean;
  organizationDocked?: boolean;
  presentation?: 'portrait' | 'landscape';
}

export function isLayerOrderActionDisabled(
  action: LayerOrderAction,
  orderIndex: number,
  total: number,
  controlsDisabled: boolean,
): boolean {
  if (controlsDisabled || orderIndex < 0 || total <= 0) return true;
  return action === 'forward' || action === 'front'
    ? orderIndex >= total - 1
    : orderIndex <= 0;
}

export function getLayerLockLabel(
  locked: boolean,
  presentation: 'portrait' | 'landscape' = 'portrait',
): string {
  if (locked) return '图层已锁定';
  return presentation === 'landscape' ? '未锁定' : '锁定图层';
}

export function getLayerLockAriaLabel(
  locked: boolean,
  presentation: 'portrait' | 'landscape' = 'portrait',
): string {
  if (locked) return '图层已锁定';
  return presentation === 'landscape' ? '图层未锁定' : '锁定图层';
}

export function getLayerDeleteDescription(
  presentation: 'portrait' | 'landscape' = 'portrait',
): string {
  return presentation === 'landscape'
    ? '从当前镜头中移除'
    : '此操作会从当前镜头中移除此图层。';
}

export function getLayerOrderSuccessStatus(
  presentation: 'portrait' | 'landscape' = 'portrait',
): string {
  return presentation === 'landscape'
    ? '已调整层级。'
    : '图层顺序已写入项目并同步画布。';
}

export function getLayerDeleteSuccessStatus(
  layerName: string,
  presentation: 'portrait' | 'landscape' = 'portrait',
): string {
  return presentation === 'landscape'
    ? '已删除图层。'
    : `已删除图层“${layerName}”并清理选择。`;
}

export function formatLayerOrderPosition(
  orderIndex: number,
  total: number,
  protectedLayer = false,
): string {
  return !protectedLayer && orderIndex >= 0 && total > 0
    ? `${orderIndex + 1} / ${total}`
    : '';
}

export function LayerOrderControls({
  compact = false,
  backgroundLayerSelected,
  showLockControl = false,
  organizationDocked = false,
  presentation = 'portrait',
}: LayerOrderControlsProps = {}): React.JSX.Element {
  const snapshot = useSyncExternalStore(
    editorProjectStore.subscribePresentation,
    editorProjectStore.getSnapshot,
  );
  const shotId = useSyncExternalStore(
    shotStore.subscribe,
    shotStore.getCurrentShotId,
  );
  const selectedLayerId = useSyncExternalStore(
    selectionStore.subscribe,
    selectionStore.getSelectedLayerId,
  );
  const shot =
    snapshot?.project.shots.find((candidate) => candidate.id === shotId) ??
    null;
  const layer =
    shot?.layers.find((candidate) => candidate.id === selectedLayerId) ??
    null;
  const isBackgroundLayer =
    Boolean(backgroundLayerSelected) ||
    Boolean(shot && layer && shot.backgroundLayerId === layer.id);
  const [status, setStatus] = useState('');
  const [pendingDelete, setPendingDelete] = useState<{
    projectInstanceId: number | null;
    shotId: string;
    layerId: string;
    impact: LayerDeleteImpact;
  } | null>(null);
  const [, refreshClipboard] = useState(0);
  const clipboardActions = shot && (layer || layerStore.hasLayerClipboard()) ? (
    <div className="layer-order-actions layer-clipboard-actions inspector-layer-actions">
      <Button type="button" variant="secondary" disabled={!layer || isBackgroundLayer || layer.locked}
        onClick={() => {
          if (!layer) return;
          layerStore.copyLayer(layer.id, timelineUiStore.getSnapshot().currentTimeMs);
          refreshClipboard((value) => value + 1);
        }}><DecorativeIcon icon={Copy} size={14} />复制图层</Button>
      <Button type="button" variant="secondary" disabled={!layerStore.hasLayerClipboard()}
        onClick={() => {
          try {
            layerStore.pasteLayer();
            setStatus('');
          } catch (error) {
            setStatus(error instanceof Error ? error.message : '无法粘贴图层。');
          }
        }}><DecorativeIcon icon={ClipboardPaste} size={14} />粘贴图层</Button>
    </div>
  ) : null;
  const orderedContent =
    shot?.layers
      .filter((candidate) => candidate.id !== shot.backgroundLayerId)
      .sort((left, right) => left.zIndex - right.zIndex) ?? [];
  const orderIndex = layer
    ? orderedContent.findIndex((candidate) => candidate.id === layer.id)
    : -1;

  useEffect(() => {
    if (!pendingDelete) return;
    const liveInstanceId = editorProjectStore.getProjectInstanceId();
    const target = shot?.layers.find((candidate) => candidate.id === pendingDelete.layerId);
    if (
      !shot ||
      liveInstanceId !== pendingDelete.projectInstanceId ||
      shot.id !== pendingDelete.shotId ||
      selectedLayerId !== pendingDelete.layerId ||
      !target ||
      shot.backgroundLayerId === target.id ||
      target.locked
    ) {
      setPendingDelete(null);
    }
  }, [pendingDelete, selectedLayerId, shot]);

  const activePendingDelete =
    pendingDelete &&
    shot &&
    layer &&
    pendingDelete.projectInstanceId === editorProjectStore.getProjectInstanceId() &&
    pendingDelete.shotId === shot.id &&
    pendingDelete.layerId === layer.id &&
    !isBackgroundLayer &&
    !layer.locked
      ? pendingDelete
      : null;

  const commitDeleteLayer = (confirmedImpact?: LayerDeleteImpact): void => {
    const liveInstanceId = editorProjectStore.getProjectInstanceId();
    const liveSnapshot = editorProjectStore.getSnapshot();
    const liveShot = liveSnapshot?.project.shots.find((candidate) => candidate.id === shot?.id);
    const liveLayer = liveShot?.layers.find((candidate) => candidate.id === layer?.id);
    if (!liveShot || !liveLayer || shotStore.getCurrentShotId() !== liveShot.id) {
      setPendingDelete(null);
      return;
    }
    if (liveShot.backgroundLayerId === liveLayer.id) {
      setPendingDelete(null);
      setStatus('正式背景不能在此进行排序或删除。');
      return;
    }
    if (confirmedImpact) {
      if (
        !activePendingDelete ||
        liveInstanceId !== activePendingDelete.projectInstanceId ||
        liveShot.id !== activePendingDelete.shotId ||
        liveLayer.id !== activePendingDelete.layerId
      ) {
        setPendingDelete(null);
        return;
      }
      const liveImpact = analyzeLayerDeleteImpact(liveShot, liveLayer.id);
      if (!liveImpact || !liveImpact.canDelete) {
        setPendingDelete(null);
        if (liveImpact?.blockedReason) setStatus(liveImpact.blockedReason);
        return;
      }
      if (liveImpact.requiresConfirmation && !sameLayerDeleteImpact(confirmedImpact, liveImpact)) {
        setPendingDelete({ ...activePendingDelete, impact: liveImpact });
        return;
      }
    }
    try {
      layerStore.deleteLayer(liveLayer.id, timelineUiStore.getSnapshot().currentTimeMs);
      setPendingDelete(null);
      setStatus(getLayerDeleteSuccessStatus(liveLayer.name, presentation));
    } catch (error) {
      setStatus(
        error instanceof Error ? error.message : '图层删除失败。',
      );
    }
  };

  const deleteLayer = (): void => {
    const liveShot = editorProjectStore
      .getSnapshot()
      ?.project.shots.find((candidate) => candidate.id === shot?.id);
    const liveLayer = liveShot?.layers.find((candidate) => candidate.id === layer?.id);
    if (!liveLayer || !liveShot) return;
    if (liveShot.backgroundLayerId === liveLayer.id) {
      setStatus('正式背景不能在此进行排序或删除。');
      return;
    }
    const impact = analyzeLayerDeleteImpact(liveShot, liveLayer.id);
    if (!impact) return;
    if (!impact.canDelete) {
      setStatus(impact.blockedReason ?? '图层当前无法删除。');
      return;
    }
    if (impact.requiresConfirmation) {
      setPendingDelete({
        projectInstanceId: editorProjectStore.getProjectInstanceId(),
        shotId: liveShot.id,
        layerId: liveLayer.id,
        impact,
      });
      return;
    }
    commitDeleteLayer();
  };

  const deleteConfirmBanner = activePendingDelete ? (
    <div className="layer-delete-confirm" data-testid="layer-order-delete-confirm" role="alert">
      <p>{activePendingDelete.impact.summary}</p>
      <div className="layer-order-actions">
        <button
          type="button"
          data-ui-button
          data-ui-variant="danger"
          onClick={() => commitDeleteLayer(activePendingDelete.impact)}
        >
          确认删除
        </button>
        <button
          type="button"
          data-ui-button
          data-ui-variant="secondary"
          onClick={() => setPendingDelete(null)}
        >
          取消
        </button>
      </div>
    </div>
  ) : null;

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (
        !shouldDeleteSelectedLayer(
          event,
          selectedLayerId,
          isBackgroundLayer,
        )
      ) {
        return;
      }
      // Window listeners still see keys during modal focus handoff, when the target can be body.
      if (hasVisibleModal()) return;
      event.preventDefault();
      deleteLayer();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  });

  useEffect(() => {
    if (presentation === 'landscape') setStatus('');
  }, [
    isBackgroundLayer,
    layer?.id,
    layer?.locked,
    presentation,
    selectedLayerId,
    shotId,
  ]);

  const reorder = (action: LayerOrderAction): void => {
    if (!layer) return;
    if (isBackgroundLayer) {
      setStatus('正式背景不能在此进行排序或删除。');
      return;
    }
    try {
      layerStore.reorder(layer.id, action);
      setStatus(getLayerOrderSuccessStatus(presentation));
    } catch (error) {
      setStatus(
        error instanceof Error ? error.message : '图层排序失败。',
      );
    }
  };

  const setLock = (locked: boolean): void => {
    if (!layer) return;
    try {
      layerStore.setLocked(layer.id, locked);
      setStatus(locked ? '图层已锁定。' : '图层已解锁。');
    } catch (error) {
      setStatus(
        error instanceof Error ? error.message : '锁定状态更新失败。',
      );
    }
  };

  const disabled = !layer || layer.locked || isBackgroundLayer;
  const orderPosition = formatLayerOrderPosition(
    orderIndex,
    orderedContent.length,
    isBackgroundLayer,
  );

  if (organizationDocked) {
    return <section className="layer-order-controls">
      {clipboardActions}
      {deleteConfirmBanner}
      <output data-testid="layer-order-status">{status}</output>
    </section>;
  }

  if (compact) {
    return (
      <section
        className="layer-order-controls"
        data-background-protected={String(isBackgroundLayer)}
        data-compact="true"
        data-presentation={presentation}
        data-testid="layer-order-controls"
      >
        {isBackgroundLayer ? (
          <div
            className="layer-order-protected-state"
            data-testid="layer-order-protected-state"
          >
            <div className="layer-order-protected-heading">
              <DecorativeIcon icon={ShieldCheck} size={18} />
              <strong>正式背景受到保护</strong>
            </div>
            <p data-testid="layer-order-guidance">
              正式背景不参与普通图层排序，也不能在此处删除。请前往「外观 →
              画布背景」管理。
            </p>
          </div>
        ) : !layer ? (
          <div className="layer-order-empty-state">
            <p data-testid="layer-order-guidance">
              请先在画布中选择普通图层。
            </p>
          </div>
        ) : (
          <>
            <div className="layer-order-compact-heading">
              <h3>层级顺序</h3>
              {orderPosition ? (
                <span
                  className="layer-order-position"
                  data-testid="layer-order-position"
                >
                  <span aria-hidden="true">◫</span> {orderPosition}
                </span>
              ) : null}
            </div>
            <div className="layer-order-actions">
              <button
                aria-label="上移"
                disabled={isLayerOrderActionDisabled(
                  'forward',
                  orderIndex,
                  orderedContent.length,
                  disabled,
                )}
                onClick={() => reorder('forward')}
                type="button"
              >
                <span className="ui-icon-label">
                  <DecorativeIcon icon={ArrowUp} size={16} />
                  <span>上移</span>
                </span>
              </button>
              <button
                aria-label="下移"
                disabled={isLayerOrderActionDisabled(
                  'backward',
                  orderIndex,
                  orderedContent.length,
                  disabled,
                )}
                onClick={() => reorder('backward')}
                type="button"
              >
                <span className="ui-icon-label">
                  <DecorativeIcon icon={ArrowDown} size={16} />
                  <span>下移</span>
                </span>
              </button>
              <button
                aria-label="置顶"
                disabled={isLayerOrderActionDisabled(
                  'front',
                  orderIndex,
                  orderedContent.length,
                  disabled,
                )}
                onClick={() => reorder('front')}
                type="button"
              >
                <span className="ui-icon-label">
                  <DecorativeIcon icon={BringToFront} size={16} />
                  <span>置顶</span>
                </span>
              </button>
              <button
                aria-label="置底"
                disabled={isLayerOrderActionDisabled(
                  'back',
                  orderIndex,
                  orderedContent.length,
                  disabled,
                )}
                onClick={() => reorder('back')}
                type="button"
              >
                <span className="ui-icon-label">
                  <DecorativeIcon icon={SendToBack} size={16} />
                  <span>置底</span>
                </span>
              </button>
            </div>

            <div className="layer-order-state">
              <p className="layer-order-subheading">图层状态</p>
              <div className="layer-lock-state">
                <button
                  aria-checked={Boolean(layer?.locked)}
                  aria-describedby={layer?.locked ? 'layer-lock-state-help' : undefined}
                  aria-label={getLayerLockAriaLabel(
                    Boolean(layer?.locked),
                    presentation,
                  )}
                  className="layer-lock-switch"
                  disabled={!layer}
                  onClick={() => setLock(!layer?.locked)}
                  onKeyDown={(event) => {
                    if (event.key === 'Delete' || event.key === 'Backspace') {
                      event.preventDefault();
                    }
                  }}
                  role="switch"
                  type="button"
                >
                  <span className="layer-lock-switch-label">
                    <DecorativeIcon
                      icon={layer?.locked ? Lock : Unlock}
                      size={18}
                    />
                    <span>
                      {getLayerLockLabel(Boolean(layer?.locked), presentation)}
                    </span>
                  </span>
                  <span
                    aria-hidden="true"
                    className="layer-lock-switch-value"
                  >
                    {layer?.locked ? 'ON' : 'OFF'}
                  </span>
                </button>
                {layer?.locked ? (
                  <p id="layer-lock-state-help">排序与删除暂不可用。</p>
                ) : null}
              </div>
            </div>

            <div className="layer-order-danger-zone">
              <button
                aria-label="删除图层"
                className="layer-delete-button"
                disabled={disabled}
                onClick={deleteLayer}
                type="button"
              >
                <span className="ui-icon-label">
                  <DecorativeIcon icon={Trash2} size={16} />
                  <span>删除图层</span>
                </span>
              </button>
            </div>
          </>
        )}
        {clipboardActions}
        {deleteConfirmBanner}
        <output data-testid="layer-order-status">{status}</output>
      </section>
    );
  }

  return (
    <section
      className="layer-order-controls"
      data-background-protected={String(isBackgroundLayer)}
      data-presentation={presentation}
      data-testid="layer-order-controls"
    >
      <h3>层级顺序</h3>
      <div className="layer-order-actions">
        <button
          disabled={isLayerOrderActionDisabled(
            'forward',
            orderIndex,
            orderedContent.length,
            disabled,
          )}
          onClick={() => reorder('forward')}
          type="button"
        >
          上移
        </button>
        <button
          disabled={isLayerOrderActionDisabled(
            'backward',
            orderIndex,
            orderedContent.length,
            disabled,
          )}
          onClick={() => reorder('backward')}
          type="button"
        >
          下移
        </button>
        <button
          disabled={isLayerOrderActionDisabled(
            'front',
            orderIndex,
            orderedContent.length,
            disabled,
          )}
          onClick={() => reorder('front')}
          type="button"
        >
          置顶
        </button>
        <button
          disabled={isLayerOrderActionDisabled(
            'back',
            orderIndex,
            orderedContent.length,
            disabled,
          )}
          onClick={() => reorder('back')}
          type="button"
        >
          置底
        </button>
        <button
          className="layer-delete-button"
          disabled={disabled}
          onClick={deleteLayer}
          type="button"
        >
          删除图层
        </button>
      </div>
      {showLockControl ? (
        <label className="layer-lock-control">
          <input
            checked={Boolean(layer?.locked)}
            disabled={!layer}
            onChange={(event) => setLock(event.target.checked)}
            type="checkbox"
          />
          锁定图层
        </label>
      ) : null}
      {isBackgroundLayer || layer?.locked || !layer ? (
        <p data-testid="layer-order-guidance">
          {isBackgroundLayer
            ? '正式背景受到保护，不能执行普通排序或删除操作。'
            : layer?.locked
              ? '请先解锁图层，再修改顺序或删除。'
              : '请先在画布中选择普通图层。'}
        </p>
      ) : null}
      {clipboardActions}
      {deleteConfirmBanner}
      <output data-testid="layer-order-status">{status}</output>
    </section>
  );
}
