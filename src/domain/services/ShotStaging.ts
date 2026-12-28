import { evaluateShotAtTime } from '../evaluate-shot-at-time';
import { resolveLayerParentBindingAtTime } from '../layer-parent-space';
import type { Layer } from '../models/layer';
import type { Project } from '../models/project';
import type { Shot } from '../models/shot';
import { prepareShotCamera } from '../shot-camera';

export interface ShotStagingSelection { timeMs: number; layerIds: readonly string[] }

/** Base cast and set dressing at a chosen camera position. Performance stays in the source Shot. */
export function captureShotStaging(project: Project, source: Shot, { timeMs, layerIds }: ShotStagingSelection) {
  if (!Number.isInteger(timeMs) || timeMs < 0 || timeMs >= source.durationMs) throw new Error('请选择镜头内的时间。');
  const selected = new Set(layerIds);
  const picked = source.layers.filter(layer => selected.has(layer.id));
  if (picked.length !== selected.size) throw new Error('部分布景图层已不存在，请重新选择。');
  // Nested stories, video audio and generators need their own authoring choices.
  const skippedLayerIds: string[] = [];
  for (const layer of picked) {
    if (layer.source.kind === 'composition' || layer.source.kind === 'video' || layer.source.kind === 'particle' ||
        layer.particleEmitter || layer.adjustment) {
      skippedLayerIds.push(layer.id);
      selected.delete(layer.id);
    }
  }
  const frame = evaluateShotAtTime(source, timeMs, project, { includeShake: false });
  const poses = new Map(frame.layers.map(pose => [pose.id, pose]));
  const layers: Layer[] = [];
  for (const layer of picked) {
    if (!selected.has(layer.id)) continue;
    const pose = poses.get(layer.id);
    if (!pose) throw new Error('找不到图层“' + layer.name + '”的站位。');
    const binding = resolveLayerParentBindingAtTime(layer, timeMs);
    const attached = binding.parentLayerId && selected.has(binding.parentLayerId);
    // Keep local coordinates when the parent comes too. Otherwise retain its
    // sampled space so a prop can travel on its own without jumping.
    const { x, y, scaleX, scaleY, rotationDeg, flipX, opacity, visible } = pose;
    const result: Layer = {
      id: layer.id, name: layer.name, source: layer.source, anchor: layer.anchor, locked: layer.locked, zIndex: layer.zIndex,
      x, y, scaleX, scaleY, rotationDeg, flipX, opacity, visible,
      ...(attached ? { parentLayerId: binding.parentLayerId, parentAttachment: binding.parentAttachment,
        parentSpaceOffset: binding.parentSpaceOffset } : { parentSpaceOffset: pose.parentSpace }),
      depth: attached && binding.depthMode !== 'preserve' && layer.depth === undefined && !layer.depthKeys ? undefined : pose.effectiveDepth,
      cameraSpace: attached ? binding.cameraSpace : pose.effectiveCameraSpace,
      maskTargets: layer.maskTargets?.filter(id => selected.has(id)),
      visualPlaceholder: layer.visualPlaceholder, visualEffects: layer.visualEffects,
    };
    if (layer.source.kind === 'animation') {
      result.startTimeMs = 0;
      result.animationFirstFrame = pose.animationFrame?.frameOrdinal ?? layer.animationFirstFrame ?? 0;
      result.animationPlayback = { mode: 'single-frame', endBehavior: 'hold' };
      result.flaGraphicInstanceTransformOverrides = layer.flaGraphicInstanceTransformOverrides;
      result.flaGraphicInstanceShapeOverrides = layer.flaGraphicInstanceShapeOverrides;
      result.flaGraphicInstanceTextOverrides = layer.flaGraphicInstanceTextOverrides;
      result.flaGraphicHiddenLayers = layer.flaGraphicHiddenLayers;
      result.flaGraphicPaletteSteps = layer.flaGraphicPaletteSteps;
    }
    if (layer.source.kind === 'character') {
      result.characterAppearance = pose.activeSkinId !== undefined
        ? { ...layer.characterAppearance, skinId: pose.activeSkinId } : layer.characterAppearance;
      result.characterPartOverrides = layer.characterPartOverrides;
      // Joint pivots are rig calibration. Dropping them makes the same leg
      // rotations orbit the centre of the drawing on the next performance.
      if (layer.shotMotion?.adaptiveBasis) result.shotMotion = { tracks: [], adaptiveBasis: layer.shotMotion.adaptiveBasis };
    }
    layers.push(result);
  }
  const view = prepareShotCamera(project, source, 'static')(timeMs);
  const shot: Shot = {
    id: source.id, name: source.name, durationMs: source.durationMs, defaultSubtitleStyleId: source.defaultSubtitleStyleId,
    backgroundLayerId: source.backgroundLayerId && selected.has(source.backgroundLayerId) ? source.backgroundLayerId : null,
    layers, dialogues: [], timelineEvents: [], audioClips: [],
    camera: view ? { mode: 'manual', keys: [{ ...view, rotationDeg: view.rotationDeg ?? 0, timeMs: 0, interpolationToNext: 'linear' }] } : { mode: 'static', keys: [] },
  };
  const unmaskedLayerIds = source.layers.flatMap(mask => selected.has(mask.id) ? []
    : mask.maskTargets?.filter(id => selected.has(id)) ?? []);
  return { shot, skippedLayerIds, unmaskedLayerIds };
}
