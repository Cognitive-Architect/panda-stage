import { editorLayerAtTime } from '../canvas/editorShotFrame';
import { InspectorNumericFields, NumericField } from '../../ui/NumericField';
import { useContext, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import {
  applyScopedLayerDepthEdit,
  canEditLayerDepth,
  depthToParallaxSlider,
  LAYER_DEPTH_MAX,
  LAYER_DEPTH_MIN,
  PARALLAX_SLIDER_ZERO_POSITION,
  parallaxSliderToDepth,
  resolveLayerDepthSource,
  type Layer,
  type LayerDepthSourceInfo,
  type Shot,
} from '../../../domain';
import {
  depthPreviewStore,
  useDepthPreview,
  type DepthPreviewHandle,
} from '../../stores/depthPreviewStore';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { shotStore } from '../../stores/shotStore';
import { timelineUiStore, useTimelineCommittedTime } from '../timeline/timelineUiStore';
import './inspector-layer-details.css';

const SLIDER_RESOLUTION = 1_000;

function formatDepthNumber(depth: number): number {
  const rounded = Number(depth.toFixed(2));
  return Object.is(rounded, -0) ? 0 : rounded;
}

function describeDepthSource(source: LayerDepthSourceInfo): string {
  switch (source.kind) {
    case 'depth-keys':
      return '当前帧深度键';
    case 'dynamic-preserve':
      return '当前交接段独立';
    case 'dynamic-inherit':
      return source.parentLayerName ? `交接段继承 · ${source.parentLayerName}` : '交接段继承';
    case 'own-static':
      return '独立深度';
    case 'inherited-static':
      return source.parentLayerName ? `继承自 ${source.parentLayerName}` : '继承父级';
    case 'default':
      return '默认 0';
  }
}

export function LayerDepthControl({ layer, shot, snapshot }: {
  layer: Layer;
  shot: Shot;
  snapshot: EditorProjectSnapshot;
}): React.JSX.Element {
  const docked = useContext(InspectorNumericFields);
  const currentTimeMs = useTimelineCommittedTime();
  const depthPreview = useDepthPreview();
  const [error, setError] = useState('');
  const sessionRef = useRef<DepthPreviewHandle | null>(null);
  const editable = canEditLayerDepth(layer, shot);
  const hasKeys = Boolean(layer.depthKeys?.length);

  const activePreview =
    depthPreview &&
    depthPreview.revision === snapshot.revision &&
    depthPreview.shotId === shot.id &&
    depthPreview.layerId === layer.id &&
    depthPreview.timeMs === currentTimeMs
      ? depthPreview
      : null;

  const evaluatedLayer = useMemo(
    () =>
      editorLayerAtTime(shot, currentTimeMs, snapshot.project, layer.id),
    [currentTimeMs, layer.id, shot, snapshot.project],
  );
  const evaluatedDepth = evaluatedLayer?.effectiveDepth ?? 0;
  const effectiveCameraSpace = evaluatedLayer?.effectiveCameraSpace ?? layer.cameraSpace ?? 'world';
  const depthSource = useMemo(
    () => resolveLayerDepthSource(shot, layer, currentTimeMs),
    [currentTimeMs, layer, shot],
  );

  const displayedDepth = activePreview ? activePreview.depth : evaluatedDepth;
  const formattedEffectiveDepth = formatDepthNumber(displayedDepth);
  const sliderPosition = depthToParallaxSlider(displayedDepth);
  const sliderValue = Math.round(sliderPosition * SLIDER_RESOLUTION);

  const isInheriting =
    depthSource.kind === 'inherited-static' || depthSource.kind === 'dynamic-inherit';
  const inputDefaultValue = activePreview
    ? formattedEffectiveDepth
    : hasKeys || depthSource.kind === 'dynamic-preserve'
      ? formattedEffectiveDepth
      : isInheriting
        ? ''
        : layer.depth ?? '';

  useEffect(() => {
    return () => {
      sessionRef.current?.cancel();
      sessionRef.current = null;
    };
  }, [layer.id, shot.id, snapshot.revision, currentTimeMs]);

  const isContextCurrent = (): boolean => {
    const liveUi = timelineUiStore.getSnapshot();
    return (
      editorProjectStore.getSnapshot() === snapshot &&
      shotStore.getCurrentShotId() === shot.id &&
      (liveUi.currentTimeMs === currentTimeMs || liveUi.playbackActive)
    );
  };

  const commitDepth = (depth: number | undefined, label = '设置图层深度'): void => {
    if (!isContextCurrent()) return;
    const liveTimeMs = timelineUiStore.getCurrentTime();
    const next = applyScopedLayerDepthEdit(
      snapshot.project,
      shot.id,
      layer.id,
      liveTimeMs,
      depth,
    );
    if (next !== snapshot.project) {
      editorProjectStore.updateProject(next, label);
      if (timelineUiStore.getSnapshot().playbackActive) {
        timelineUiStore.commitVisibleTime();
      }
    }
    setError('');
  };

  const beginSliderPreview = (): DepthPreviewHandle | null => {
    if (!editable || !isContextCurrent()) return null;
    if (sessionRef.current) return sessionRef.current;
    const handle = depthPreviewStore.begin(layer.id, evaluatedDepth);
    sessionRef.current = handle;
    return handle;
  };

  const finishSliderPreview = (): void => {
    const handle = sessionRef.current;
    if (!handle) return;
    sessionRef.current = null;
    handle.finish((final) => {
      if (!isContextCurrent()) return;
      if (final.previewProject !== snapshot.project) {
        editorProjectStore.updateProject(final.previewProject, '设置图层深度');
      }
      setError('');
    });
  };

  const cancelSliderPreview = (): void => {
    const handle = sessionRef.current;
    if (!handle) return;
    sessionRef.current = null;
    handle.cancel();
  };

  const handleSliderChange = (rawSlider: number): void => {
    if (!editable) return;
    const nextDepth = formatDepthNumber(
      parallaxSliderToDepth(rawSlider / SLIDER_RESOLUTION),
    );
    const handle = beginSliderPreview();
    if (handle) {
      handle.setDepth(nextDepth);
    }
  };

  const sliderStyle = {
    '--depth-zero': `${PARALLAX_SLIDER_ZERO_POSITION * 100}%`,
    '--depth-span-start': `${Math.min(PARALLAX_SLIDER_ZERO_POSITION, sliderPosition) * 100}%`,
    '--depth-span-end': `${Math.max(PARALLAX_SLIDER_ZERO_POSITION, sliderPosition) * 100}%`,
  } as CSSProperties;
  const depthInputId = `layer-depth-input-${layer.id}`;
  const depthLabel = <label htmlFor={depthInputId}>图层深度</label>;

  return (
    <div data-testid="layer-depth-control" className="layer-depth-control">
      <div className="layer-depth-heading">
        {!docked && depthLabel}
        <span data-testid="layer-depth-source" className="layer-depth-source">
          {describeDepthSource(depthSource)}
          {effectiveCameraSpace === 'screen' ? ' · 屏幕空间' : ''}
        </span>
      </div>

      <div className="layer-depth-value-row">
        {docked && depthLabel}
        <div className="layer-depth-fields">
          <NumericField id={depthInputId} label="图层深度" scrubLabel="深度" value={String(inputDefaultValue)}
            placeholder={String(formattedEffectiveDepth)} fallbackValue={displayedDepth}
            step={0.01} min={LAYER_DEPTH_MIN} max={LAYER_DEPTH_MAX} disabled={!editable}
            scope={JSON.stringify([editorProjectStore.getProjectInstanceId(), shot.id, layer.id, snapshot.revision, currentTimeMs])}
            onPreview={value => beginSliderPreview()?.setDepth(value)} onCancel={cancelSliderPreview}
            onEmptyCommit={() => {
              try {
                if (hasKeys || (depthSource.kind === 'dynamic-preserve' && !depthSource.parentLayerId)) {
                  throw new Error('请输入范围内的深度数值。');
                }
                commitDepth(undefined);
              }
              catch (cause) { setError(cause instanceof Error ? cause.message : '无法设置图层深度。'); }
            }}
            onCommit={value => {
              try {
                cancelSliderPreview();
                commitDepth(value);
              } catch (cause) { setError(cause instanceof Error ? cause.message : '无法设置图层深度。'); }
            }} />
          <div className="layer-depth-slider-control" data-testid="layer-depth-slider-control" style={sliderStyle}>
            <div className="layer-depth-slider-field">
              <div className="layer-depth-slider-overlay" aria-hidden="true">
                {displayedDepth !== 0 && <span className="layer-depth-slider-fill" data-testid="layer-depth-slider-fill" />}
                <span className="layer-depth-zero-tick" data-testid="layer-depth-zero-tick" />
              </div>
              <input
                aria-label="视差深度滑条"
                aria-valuetext={String(formattedEffectiveDepth)}
                data-testid="layer-depth-slider"
                disabled={!editable}
                max={SLIDER_RESOLUTION}
                min={0}
                onBlur={finishSliderPreview}
                onChange={(event) => handleSliderChange(event.currentTarget.valueAsNumber)}
                onKeyDown={(event) => {
                  if (event.key === 'Escape') {
                    event.preventDefault();
                    cancelSliderPreview();
                    event.currentTarget.blur();
                  } else if (event.key === 'Enter') {
                    finishSliderPreview();
                  }
                }}
                onPointerCancel={cancelSliderPreview}
                onPointerDown={() => { beginSliderPreview(); }}
                onPointerUp={finishSliderPreview}
                step={1}
                type="range"
                value={sliderValue}
              />
            </div>
            <div className="layer-depth-scale" aria-hidden="true">
              <span>近 ({LAYER_DEPTH_MIN})</span>
              <span className="layer-depth-scale-zero">0</span>
              <span>远 ({LAYER_DEPTH_MAX})</span>
            </div>
          </div>
        </div>
        {isInheriting && editable ? (
          <button
            type="button"
            data-testid="layer-depth-make-independent"
            data-ui-button
            data-ui-variant="secondary"
            onClick={() => {
              try {
                commitDepth(
                  formattedEffectiveDepth,
                  depthSource.kind === 'dynamic-inherit'
                    ? '当前交接段转为独立深度'
                    : '转为独立深度',
                );
              } catch (cause) {
                setError(cause instanceof Error ? cause.message : '无法转为独立深度。');
              }
            }}
          >
            {depthSource.kind === 'dynamic-inherit' ? '当前段独立' : '转为独立'}
          </button>
        ) : null}
      </div>

      {error && <div role="alert">{error}</div>}
    </div>
  );
}
