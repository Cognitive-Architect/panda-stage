import { InspectorNumericFields, NumericField } from '../../ui/NumericField';
import { InspectorPropertyMenu } from './InspectorPropertyMenu';
import { useContext, useEffect, useState, useSyncExternalStore, type CSSProperties } from 'react';
import {
  resolveBackgroundSourceDimensions,
  type Layer,
} from '../../../domain';
import type { EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { editorProjectStore } from '../../stores/EditorProjectStore';
import { layerStore } from '../../stores/layerStore';
import { selectionStore } from '../../stores/selectionStore';
import { shotStore } from '../../stores/shotStore';
import type { LayerTransformController } from './LayerTransformPanel';
import { CircleOff, Droplet, Image, ImagePlus, Scan } from 'lucide-react';
import { Button, DecorativeIcon } from '../../ui';
import './inspector-layer-details.css';

export type LayerBackgroundControlState =
  | 'empty'
  | 'invalid'
  | 'background'
  | 'available'
  | 'unsupported'
  | 'locked';

export interface LayerBackgroundControlModel {
  state: LayerBackgroundControlState;
  canSet: boolean;
  canSelect: boolean;
  canClear: boolean;
  canFill: boolean;
  backgroundLayer: Layer | null;
  message: string;
}

export interface LayerBackgroundControlProps {
  /** Compact Appearance uses the same transform draft controller. */
  compact?: boolean;
  /** The compact inspector surface that owns this presentation. */
  presentation?: 'portrait' | 'landscape';
  transformController?: LayerTransformController;
  imagePropertyMenu?: boolean;
}

/** Format the authoritative 0..1 opacity value for the compact UI only. */
export function formatOpacityPercent(opacity: number): string {
  if (!Number.isFinite(opacity)) return '';
  const percent = Number((opacity * 100).toFixed(1));
  return String(Object.is(percent, -0) ? 0 : percent);
}

export function isOpacitySliderKey(key: string): boolean {
  return (
    key === 'ArrowLeft' ||
    key === 'ArrowRight' ||
    key === 'ArrowUp' ||
    key === 'ArrowDown' ||
    key === 'Home' ||
    key === 'End' ||
    key === 'PageUp' ||
    key === 'PageDown'
  );
}

export function LayerOpacityControl({
  controller,
  imagePropertyMenu = false,
  docked = false,
}: {
  controller: LayerTransformController;
  imagePropertyMenu?: boolean;
  docked?: boolean;
}): React.JSX.Element {
  const opacityPercent = formatOpacityPercent(Number(controller.draft.opacity));
  const disabled = !controller.layer || controller.layer.locked || controller.temporalInspection || controller.editingSuspended;
  const sliderFill = { '--opacity-fill': `${opacityPercent || '0'}%` } as CSSProperties;
  const slider = (
    <input
      aria-label="不透明度"
      data-testid="layer-opacity-range"
      disabled={disabled}
      id="layer-opacity-range"
      max="100"
      min="0"
      onChange={event => controller.updateOpacityPercentDraft(event.target.value)}
      onKeyDown={event => {
        if (event.key === 'Escape') {
          event.stopPropagation();
          controller.cancelOpacityPreview();
        } else if (isOpacitySliderKey(event.key)) {
          controller.beginOpacityPreview('keyboard');
        }
      }}
      onKeyUp={(event) => {
        if (isOpacitySliderKey(event.key)) controller.finishOpacityPreview();
      }}
      onPointerDown={event => {
        event.currentTarget.setPointerCapture(event.pointerId);
        controller.beginOpacityPreview('pointer');
      }}
      onPointerUp={() => controller.finishOpacityPreview()}
      onPointerCancel={() => controller.cancelOpacityPreview()}
      onLostPointerCapture={() => controller.cancelOpacityPreview()}
      step="0.1"
      style={sliderFill}
      type="range"
      value={opacityPercent || '0'}
    />
  );
  return (
    <div className="layer-opacity-control" data-testid="layer-opacity-control">
      <div className={`layer-opacity-label-row${docked ? ' layer-opacity-compact-row' : ''}`}>
        <label className="layer-opacity-label" htmlFor="layer-opacity-range">
          <span className="ui-icon-label">
            <DecorativeIcon icon={Droplet} size={16} />
            <span>不透明度</span>
          </span>
        </label>
        <NumericField label="不透明度百分比" scrubLabel="%" value={opacityPercent} step={1} min={0} max={100}
          scrubStartValue={controller.numericScrubStartValue?.('opacity')}
          wrapScrubControl={imagePropertyMenu && !disabled ? control => (
            <InspectorPropertyMenu scope={controller.numericScope ?? ''} clipboardKey="opacity-percent"
              min={0} max={100} resetValue={100}
              isCurrent={() => controller.isCurrentNumericTarget?.() === true}
              read={() => controller.numericScrubStartValue?.('opacity')}
              commit={value => controller.commitNumeric?.('opacity', value)}>
              {control}
            </InspectorPropertyMenu>
          ) : undefined}
          disabled={disabled} scope={controller.numericScope ?? ''} testId="layer-opacity-value"
          onPreview={value => controller.previewNumeric?.('opacity', value)}
          onCommit={value => controller.commitNumeric?.('opacity', value)} onCancel={controller.cancelNumeric} />
        {docked && slider}
      </div>
      {!docked && slider}
      {!docked && <div aria-hidden="true" className="layer-opacity-scale">
        <span>0%</span>
        <span>50%</span>
        <span>100%</span>
      </div>}
    </div>
  );
}

export function getLayerBackgroundControlModel(
  snapshot: EditorProjectSnapshot | null,
  currentShotId: string | null,
  selectedLayerId: string | null,
): LayerBackgroundControlModel {
  const shot = snapshot?.project.shots.find(
    (candidate) => candidate.id === currentShotId,
  );
  const backgroundLayer =
    shot?.layers.find(
      (candidate) => candidate.id === shot.backgroundLayerId,
    ) ?? null;
  const management = {
    canSelect: Boolean(backgroundLayer),
    canClear: Boolean(backgroundLayer),
    canFill: Boolean(backgroundLayer),
    backgroundLayer,
  };

  if (!selectedLayerId) {
    return {
      ...management,
      state: 'empty',
      canSet: false,
      message: backgroundLayer
        ? '当前已有正式背景，请在此选择以管理锁定和变换。'
        : '请先在画布中选择可设为背景的对象。',
    };
  }

  const layer = shot?.layers.find(
    (candidate) => candidate.id === selectedLayerId,
  );
  if (!shot || !layer) {
    return {
      ...management,
      state: 'invalid',
      canSet: false,
      message: '当前选择的图层已不可用，请重新选择。',
    };
  }
  if (shot.backgroundLayerId === layer.id) {
    return {
      ...management,
      state: 'background',
      canSet: false,
      message: layer.locked
        ? '背景已锁定。'
        : '',
    };
  }
  if (layer.locked) {
    return {
      ...management,
      state: 'locked',
      canSet: false,
      message: '请先解锁图层。',
    };
  }
  const dimensions = snapshot
    ? resolveBackgroundSourceDimensions(snapshot.project, layer)
    : null;
  if (!dimensions) {
    return {
      ...management,
      state: 'unsupported',
      canSet: false,
      message: '此对象不能设为背景。',
    };
  }
  return {
    ...management,
    state: 'available',
    canSet: true,
    message: '',
  };
}

export function shouldShowLayerBackgroundControls(
  snapshot: EditorProjectSnapshot | null,
  currentShotId: string | null,
  selectedLayerId: string | null,
): boolean {
  if (!selectedLayerId) return true;
  const shot = snapshot?.project.shots.find(
    (candidate) => candidate.id === currentShotId,
  );
  if (!shot) return true;
  const layer = shot.layers.find(
    (candidate) => candidate.id === selectedLayerId,
  );
  if (!layer) return true;
  if (shot.backgroundLayerId === layer.id) return true;
  if (!snapshot) return false;
  return resolveBackgroundSourceDimensions(snapshot.project, layer) !== null;
}

/**
 * Keep the accepted landscape Appearance surface quiet in its normal state,
 * while retaining a short, actionable explanation for constrained states.
 * This is presentation copy only; the authoritative model and capabilities
 * remain unchanged.
 */
export function getLandscapeBackgroundGuidance(
  model: LayerBackgroundControlModel,
  status = '',
): string {
  if (status) return status;

  switch (model.state) {
    case 'empty':
      return model.backgroundLayer
        ? '请先选择背景图层。'
        : '请先选择可设为背景的对象。';
    case 'invalid':
      return '当前选择不可用，请重新选择。';
    case 'background':
      return model.backgroundLayer?.locked
        ? '背景已锁定。'
        : '';
    case 'locked':
      return '请先解锁图层。';
    case 'unsupported':
      return '此对象不能设为背景。';
    case 'available':
      return '';
  }
}

export function LayerBackgroundControl({
  compact = false,
  presentation = 'portrait',
  transformController,
  imagePropertyMenu,
}: LayerBackgroundControlProps = {}): React.JSX.Element {
  const docked = useContext(InspectorNumericFields);
  const snapshot = useSyncExternalStore(
    editorProjectStore.subscribePresentation,
    editorProjectStore.getSnapshot,
  );
  const currentShotId = useSyncExternalStore(
    shotStore.subscribe,
    shotStore.getCurrentShotId,
  );
  const selectedLayerId = useSyncExternalStore(
    selectionStore.subscribe,
    selectionStore.getSelectedLayerId,
  );
  const model = getLayerBackgroundControlModel(
    snapshot,
    currentShotId,
    selectedLayerId,
  );
  const showBackgroundControls = shouldShowLayerBackgroundControls(
    snapshot,
    currentShotId,
    selectedLayerId,
  );
  const [status, setStatus] = useState('');
  const statusCopy = (landscape: string, portrait: string): string =>
    presentation === 'landscape' ? landscape : portrait;
  const landscapeGuidance = getLandscapeBackgroundGuidance(model, status);

  useEffect(() => {
    if (presentation === 'landscape') setStatus('');
  }, [
    currentShotId,
    model.backgroundLayer?.id,
    model.backgroundLayer?.locked,
    model.state,
    presentation,
    selectedLayerId,
  ]);

  const selectBackground = (): void => {
    if (!model.canSelect) return;
    try {
      selectionStore.selectBackground();
      setStatus('');
    } catch (error) {
      setStatus(
        error instanceof Error
          ? error.message
          : statusCopy('无法选择当前背景。', '无法选择正式背景。'),
      );
    }
  };

  const setAsBackground = (): void => {
    if (!selectedLayerId || !model.canSet) return;
    try {
      const next = layerStore.setBackground(selectedLayerId);
      const nextShot = next.shots.find(
        (candidate) => candidate.id === currentShotId,
      );
      if (nextShot?.backgroundLayerId === selectedLayerId) {
        selectionStore.selectBackground();
        setStatus('');
      }
    } catch (error) {
      setStatus(
        error instanceof Error
          ? error.message
          : statusCopy('无法设置背景。', '无法设置正式背景。'),
      );
    }
  };

  const clearBackground = (): void => {
    if (!model.canClear) return;
    try {
      layerStore.clearBackground();
      setStatus('');
    } catch (error) {
      setStatus(
        error instanceof Error
          ? error.message
          : statusCopy('无法清除背景。', '无法清除正式背景。'),
      );
    }
  };

  const fillBackground = (): void => {
    if (!model.canFill) return;
    try {
      layerStore.fillBackground();
      setStatus('');
    } catch (error) {
      setStatus(
        error instanceof Error
          ? error.message
          : statusCopy('无法填充画布。', '无法填充画布。'),
      );
    }
  };

  return (
    <section
      className={`layer-background-control${
        compact ? ' layer-background-control-compact' : ''
      }${
        compact && presentation === 'landscape'
          ? ' layer-background-control-landscape'
          : ''
      }`}
      data-background-control-state={model.state}
      data-background-layer-id={model.backgroundLayer?.id ?? ''}
      data-background-locked={String(model.backgroundLayer?.locked ?? false)}
      data-compact={String(compact)}
      data-presentation={presentation}
      data-testid="layer-background-control"
    >
      {compact && presentation === 'landscape' ? (
        <>
          <div
            className="layer-appearance-object-group"
            data-testid="layer-object-appearance"
          >
            {showBackgroundControls ? (
              <div className="layer-appearance-group-heading">
                <h3>对象外观</h3>
              </div>
            ) : null}
            {transformController?.layer ? (
              <LayerOpacityControl controller={transformController} imagePropertyMenu={imagePropertyMenu} docked={docked} />
            ) : (
              <p className="layer-appearance-empty">请先在画布中选择一个对象。</p>
            )}
          </div>
          {showBackgroundControls ? (
            <div
              className="layer-canvas-background-group"
              data-testid="layer-canvas-background"
            >
              <div className="layer-background-subgroup-heading">
                <h3>画布背景</h3>
              </div>
              <div
                className="layer-background-current-state"
                data-testid="current-background-state"
              >
                <span>当前背景</span>
                <strong data-testid="current-background-name" title={model.backgroundLayer?.name}>
                  {model.backgroundLayer?.name ?? '未设置'}
                </strong>
              </div>
              {landscapeGuidance ? (
                <p data-testid="layer-background-guidance">
                  {landscapeGuidance}
                </p>
              ) : null}
              {model.canSelect || model.canSet || model.canClear || model.canFill ? (
                <div className="layer-background-actions">
                  {model.canSet ? (
                    <Button
                      aria-label="将选择的图层设为当前镜头背景"
                      className="layer-background-primary"
                      data-testid="set-current-shot-background"
                      onClick={setAsBackground}
                      type="button"
                    >
                      <span className="ui-icon-label">
                        <DecorativeIcon icon={ImagePlus} size={16} />
                        <span>设为背景</span>
                      </span>
                    </Button>
                  ) : null}
                  {model.canSelect ? (
                    <Button variant="secondary"
                      aria-label="选择当前镜头背景"
                      data-testid="select-current-shot-background"
                      onClick={selectBackground}
                      type="button"
                    >
                      <span className="ui-icon-label">
                        <DecorativeIcon icon={Image} size={16} />
                        <span>
                          {model.state === 'background'
                            ? '已选择背景'
                            : '选择当前背景'}
                        </span>
                      </span>
                    </Button>
                  ) : null}
                  {model.canFill ? (
                    <Button variant="secondary"
                      aria-label="将当前镜头背景填充到画布"
                      data-testid="fill-current-shot-background"
                      onClick={fillBackground}
                      type="button"
                    >
                      <span className="ui-icon-label">
                        <DecorativeIcon icon={Scan} size={16} />
                        <span>填充画布</span>
                      </span>
                    </Button>
                  ) : null}
                  {model.canClear ? (
                    <Button variant="secondary"
                      aria-label="清除当前镜头背景标识"
                      data-testid="clear-current-shot-background"
                      onClick={clearBackground}
                      type="button"
                    >
                      <span className="ui-icon-label">
                        <DecorativeIcon icon={CircleOff} size={16} />
                        <span>清除背景</span>
                      </span>
                    </Button>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : null}
        </>
      ) : compact ? (
        <>
          <div
            className="layer-appearance-object-group"
            data-testid="layer-object-appearance"
          >
            {showBackgroundControls ? (
              <div className="layer-appearance-group-heading">
                <h3>对象外观</h3>
              </div>
            ) : null}
            {transformController?.layer ? (
              <LayerOpacityControl controller={transformController} imagePropertyMenu={imagePropertyMenu} docked={docked} />
            ) : (
              <p className="layer-appearance-empty">请先在画布中选择一个对象。</p>
            )}
          </div>
          {showBackgroundControls ? (
            <div
              className="layer-canvas-background-group"
              data-testid="layer-canvas-background"
            >
              <div className="layer-background-subgroup-heading">
                <h3>画布背景</h3>
                <p>为当前镜头选择或更换正式背景。</p>
              </div>
              <strong data-testid="current-background-name" title={model.backgroundLayer?.name}>
                {model.backgroundLayer?.name ?? '未设置'}
              </strong>
              <div className="layer-background-actions">
                <button
                  aria-label="选择当前镜头背景"
                  data-testid="select-current-shot-background"
                  disabled={!model.canSelect}
                  onClick={selectBackground}
                  type="button"
                >
                  <span className="ui-icon-label">
                    <DecorativeIcon icon={Image} size={16} />
                    <span>
                      {model.state === 'background' ? '已选择背景' : '选择背景'}
                    </span>
                  </span>
                </button>
                <button
                  aria-label="将选择的图层设为当前镜头背景"
                  className="layer-background-primary"
                  data-testid="set-current-shot-background"
                  disabled={!model.canSet}
                  onClick={setAsBackground}
                  type="button"
                >
                  <span className="ui-icon-label">
                    <DecorativeIcon icon={ImagePlus} size={16} />
                    <span>设为背景</span>
                  </span>
                </button>
                <button
                  aria-label="清除当前镜头背景标识"
                  data-testid="clear-current-shot-background"
                  disabled={!model.canClear}
                  onClick={clearBackground}
                  type="button"
                >
                  <span className="ui-icon-label">
                    <DecorativeIcon icon={CircleOff} size={16} />
                    <span>清除背景</span>
                  </span>
                </button>
                <button
                  aria-label="将当前镜头背景填充到画布"
                  data-testid="fill-current-shot-background"
                  disabled={!model.canFill}
                  onClick={fillBackground}
                  type="button"
                >
                  <span className="ui-icon-label">
                    <DecorativeIcon icon={Scan} size={16} />
                    <span>填充画布</span>
                  </span>
                </button>
              </div>
              {status || model.message ? <p data-testid="layer-background-guidance">
                {status || model.message}
              </p> : null}
            </div>
          ) : null}
        </>
      ) : (
        <>
          <div>
            <p className="eyebrow">正式背景</p>
            <h3>背景管理</h3>
            <strong data-testid="current-background-name" title={model.backgroundLayer?.name}>
              {model.backgroundLayer?.name ?? '未设置正式背景'}
            </strong>
          </div>
          <div className="layer-background-actions">
            <button
              aria-label="选择当前镜头背景"
              data-testid="select-current-shot-background"
              disabled={!model.canSelect}
              onClick={selectBackground}
              type="button"
            >
              {model.state === 'background' ? '已选择背景' : '选择背景'}
            </button>
            <button
              aria-label="将选择的图层设为当前镜头背景"
              className="layer-background-primary"
              data-testid="set-current-shot-background"
              disabled={!model.canSet}
              onClick={setAsBackground}
              type="button"
            >
              设为背景
            </button>
            <button
              aria-label="清除当前镜头背景标识"
              data-testid="clear-current-shot-background"
              disabled={!model.canClear}
              onClick={clearBackground}
              type="button"
            >
              清除背景
            </button>
            <button
              aria-label="将当前镜头背景填充到画布"
              data-testid="fill-current-shot-background"
              disabled={!model.canFill}
              onClick={fillBackground}
              type="button"
            >
              填充画布
            </button>
          </div>
          {status || model.message ? <p data-testid="layer-background-guidance">{status || model.message}</p> : null}
        </>
      )}
    </section>
  );
}
