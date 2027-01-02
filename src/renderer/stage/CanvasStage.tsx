import type { ActiveSubtitleCaption } from '../../shared/preview/dialogue-subtitle';
import { useLayoutEffect, useRef, useState } from 'react';
import { calculateViewportTransform } from '../../domain/geometry/viewportTransform';
import type { CameraView, EvaluatedShot, LayerVisualParts, Project, SubtitleStyle } from '../../domain';
import type { ExportDrawMode } from '../../shared/export-draw-mode';
import type { StageAssetUrlMap } from '../../shared/stage/render-model';
import type { DirectExportViewport } from '../../shared/stage/direct-export-viewport';
import type { LayerEffectPreview } from './LayerEffectPreview';
import { StageRenderer, type StageReadiness } from './StageRenderer';
import {
  previewDiagnosticNow,
  recordPreviewDuration,
} from './previewDiagnostics';
import type { StageImageResourceFailure } from './stageImageResourceSession';

type CanvasStageProps = StageReadiness & {
  project: Project;
  evaluatedShot: EvaluatedShot;
  precomputedVisuals?: ReadonlyMap<string, LayerVisualParts>;
  assetUrls: StageAssetUrlMap;
  prewarmAssetIds?: readonly string[];
  caption: string | null;
  captionStyle?: SubtitleStyle;
  captions?: readonly ActiveSubtitleCaption[];
  overlayCaptions?: readonly ActiveSubtitleCaption[];
  camera?: CameraView;
  onDisplayReady?: () => void;
  onError?: (error: Error) => void;
  onImageResourceFailure?: (failure: StageImageResourceFailure) => void;
  renderToken?: string | number;
  degraded?: boolean;
  showStageLabel?: boolean;
  suppressDebugAttrs?: boolean;
  drawMode?: ExportDrawMode;
  solidClear?: boolean;
  stageSize?: { width: number; height: number };
  directOutput?: DirectExportViewport;
  dirtyRectScope?: string;
  previewDirtyRectScope?: string;
  layerEffectPreview?: LayerEffectPreview;
};

export function CanvasStage(props: CanvasStageProps): React.JSX.Element {
  const renderStartedAt = previewDiagnosticNow();
  const width = props.stageSize?.width ?? props.project.width;
  const height = props.stageSize?.height ?? props.project.height;
  const viewportRef = useRef<HTMLDivElement>(null);
  const [transform, setTransform] = useState(() =>
    calculateViewportTransform(
      { width, height },
      'fit',
      { width, height },
    ),
  );

  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) {
      return;
    }

    const updateScale = (): void => {
      setTransform(
        calculateViewportTransform(
          {
            width: viewport.clientWidth,
            height: viewport.clientHeight,
          },
          'fit',
          {
            width, height,
          },
        ),
      );
    };
    const observer = new ResizeObserver(updateScale);
    observer.observe(viewport);
    updateScale();
    return () => observer.disconnect();
  }, [height, width]);

  useLayoutEffect(() => {
    recordPreviewDuration('canvas-stage-render-to-commit', renderStartedAt, {
      timeMs: props.evaluatedShot.timeMs,
    });
  });
  recordPreviewDuration('canvas-stage-render-pre-jsx', renderStartedAt, {
    timeMs: props.evaluatedShot.timeMs,
  });

  return (
    <div
      ref={viewportRef}
      className="stage-viewport"
      data-display-scale={transform.scale.toFixed(6)}
      data-testid="stage-viewport"
    >
      <div
        className="stage-scale"
        style={{
          left: transform.offsetX,
          top: transform.offsetY,
          transform: `scale(${transform.scale})`,
        }}
      >
        <StageRenderer {...props} displayScale={transform.scale} />
      </div>
    </div>
  );
}
