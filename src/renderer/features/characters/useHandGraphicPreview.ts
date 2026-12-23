import { useEffect, useMemo, useState } from 'react';
import type { CharacterPartVisualSource } from '../../../domain';
import { characterPartSkinSourceVisual } from '../../../domain/character-part-instance-deformation';
import type { EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { CanvasImageResourceSession } from '../canvas/canvasImageResources';
import { renderFlaGraphicCanvas } from '../canvas/flaGraphicCanvasRenderer';
import { findVisibleImageBounds, visibleImageRect } from './characterAssemblyPreview';
import type { HandAnchorBounds } from './HandGripAnchorEditor';

type Preview = { src: string; bounds: HandAnchorBounds };

export function useHandGraphicPreview(snapshot: EditorProjectSnapshot, source: CharacterPartVisualSource | null) {
  const { project, projectRoot } = snapshot;
  const graphic = useMemo(() => source?.kind === 'fla-graphic'
    ? characterPartSkinSourceVisual(project, source) : null, [project, source]);
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{ graphic: typeof graphic; preview: Preview | null }>();
  useEffect(() => {
    if (!graphic) return;
    let active = true;
    const session = new CanvasImageResourceSession();
    const ids = new Set(graphic.resourceAssetIds);
    const assets = project.assets.filter(asset => asset.kind === 'image' && ids.has(asset.id));
    const finish = (preview: Preview | null) => {
      if (active) setResult({ graphic, preview });
    };
    session.reconcile({ contextKey: projectRoot, projectRoot, assets }, state => {
      if (!active) return;
      if (assets.length !== ids.size || state.missing.size) return finish(null);
      if ([...ids].some(id => !state.images.has(id))) return;
      try {
        const raster = renderFlaGraphicCanvas(graphic, state.images);
        if (!raster?.visibleRect) return finish(null);
        // Sample just the drawable area. Stage rects are centered; part points are registration-relative.
        const { rect, visibleRect: ink } = raster;
        const scale = Math.min(1, 512 / Math.max(ink.width, ink.height));
        const thumb = document.createElement('canvas');
        thumb.width = Math.max(1, Math.ceil(ink.width * scale));
        thumb.height = Math.max(1, Math.ceil(ink.height * scale));
        const ctx = thumb.getContext('2d');
        if (!ctx) return finish(null);
        const sx = raster.canvas.width / rect.width, sy = raster.canvas.height / rect.height;
        ctx.drawImage(raster.canvas, (ink.x - rect.x) * sx, (ink.y - rect.y) * sy,
          ink.width * sx, ink.height * sy, 0, 0, thumb.width, thumb.height);
        const pixels = ctx.getImageData(0, 0, thumb.width, thumb.height);
        const alpha = findVisibleImageBounds(pixels.data, thumb.width, thumb.height);
        if (!alpha) return finish(null);
        const bounds = visibleImageRect({
          ...ink, x: ink.x + graphic.canvas.width / 2, y: ink.y + graphic.canvas.height / 2,
        }, alpha);
        const crop = document.createElement('canvas');
        crop.width = Math.max(1, Math.round(alpha.width * thumb.width));
        crop.height = Math.max(1, Math.round(alpha.height * thumb.height));
        const context = crop.getContext('2d');
        if (!context) return finish(null);
        context.drawImage(thumb, -Math.round(alpha.x * thumb.width), -Math.round(alpha.y * thumb.height));
        finish({ src: crop.toDataURL(), bounds });
      } catch {
        finish(null);
      }
    });
    return () => { active = false; session.dispose(); };
  }, [graphic, project, projectRoot, attempt]);
  const current = graphic && result?.graphic === graphic ? result.preview : undefined;
  return {
    ...current,
    loading: Boolean(graphic && current === undefined),
    failed: source?.kind === 'fla-graphic' && (!graphic || current === null),
    retry: () => { setResult(undefined); setAttempt(value => value + 1); },
  };
}
