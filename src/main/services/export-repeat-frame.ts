import { resolveCompositionDialogues } from '../../domain/composition-playback';
import { createHash } from 'node:crypto';
import { prepareShotCamera, resolveExportFrameAuthoringTime, resolveLayerCameraTransform,
  visualHeadGroupRenderTransform, type Shot } from '../../domain';
import { evaluateFormalExportFrame } from '../../export-renderer/evaluateExportShotAtTime';
import { buildDialogueSubtitleCues, resolveActiveSubtitleCaptions } from '../../shared/preview/dialogue-subtitle';
import { buildStageRenderModel } from '../../shared/stage/render-model';
import { supportsBitmapProjection } from '../../shared/stage/direct-export-viewport';
import { buildFlaGraphicSignature } from '../../shared/stage/fla-graphic-signature';
import type { EvaluatedPinWarpMesh } from '../../domain';
import type { FrozenExportInput } from './ExportPreparationService';

/** No rounding: the raster draws these exact triangles and UVs in order. */
function exactBitmapMesh(mesh: EvaluatedPinWarpMesh): boolean {
  const count = mesh.vertices.length;
  return count > 0 && count <= 256 && mesh.triangles.length > 0 && mesh.triangles.length <= 512 &&
    !mesh.flippedTriangleCount && mesh.uvPerVertex.length === count && mesh.restVertices.length === count &&
    [...mesh.vertices, ...mesh.restVertices, ...mesh.uvPerVertex].every(p => Number.isFinite(p.x) && Number.isFinite(p.y)) &&
    [...Object.values(mesh.rect), mesh.columns, mesh.rows, mesh.seamOverlap].every(Number.isFinite) &&
    mesh.triangles.every(triangle => triangle.length === 3 && triangle.every(index => Number.isInteger(index) && index >= 0 && index < count));
}

/** Use the formal bitmap draw instructions after resolving the camera,
 * speech, head groups, and part order. A cross-job caller must provide
 * verified content digests as source URLs. A local job can use its own IDs. */
export function prepareRepeatFrame(candidate: Pick<FrozenExportInput['candidate'], 'project' | 'cameraMode' | 'dialogueSilence'>, shot: Shot,
  images: Readonly<Record<string, string>>, fontEnvironment?: string, rigidAdaptiveObservation = false) {
  const { project } = candidate;
  if (shot.sharedSceneLink || shot.layers.some(layer => {
    // These passes change the pixels after the bitmap draw instructions below.
    if (layer.pinWarp || layer.visualEffects || layer.maskTargets?.length ||
        layer.effectStack?.length || layer.adjustment || layer.particleEmitter) return true;
    const { source } = layer;
    if (source.kind === 'asset') return !images[source.assetId];
    if (source.kind !== 'character') return source.kind !== 'control';
    const character = project.characters.find(item => item.id === source.characterId);
    return !character || (character.mode === 'adaptive-parts' && !rigidAdaptiveObservation);
  })) return;
  const captionShot = { ...shot, dialogues: resolveCompositionDialogues(project, shot) };
  const cues = buildDialogueSubtitleCues(captionShot.dialogues);
  const cameraAt = prepareShotCamera(project, shot, candidate.cameraMode);
  const projected = supportsBitmapProjection(project, shot);
  const authoringClock = shot.camera?.mode === 'manual' || shot.camera?.mode === 'hybrid';
  // The ordered writer can revisit the current time after predicting two
  // more frames. Keep their keys only, scoped to this frozen shot.
  const recent: { time: number; key: string }[] = [];
  return (time: number) => {
    const hit = recent.find(entry => entry.time === time);
    if (hit) return hit.key;
    const { evaluatedShot } = evaluateFormalExportFrame(project, shot, time, cues, candidate.dialogueSilence);
    if (evaluatedShot.layers.some(layer => layer.characterAction || layer.layeredCharacterAction || layer.animationFrame)) return;
    const { timeMs } = evaluatedShot;
    const camera = cameraAt(authoringClock ? resolveExportFrameAuthoringTime(timeMs, shot.durationMs) : timeMs);
    const captions = resolveActiveSubtitleCaptions(project.subtitleStyles, cues, timeMs, captionShot, project.characters);
    const model = buildStageRenderModel(project, evaluatedShot, images, undefined, { camera, collectCandidates: false });
    if (model.layers.some(layer =>
      (!rigidAdaptiveObservation && (layer.visual?.flaGraphic || layer.parts.some(part => part.flaGraphic))) ||
      (layer.visual?.flaGraphic && layer.visual.flaGraphic.resourceAssetIds.some(id => !images[id])) ||
      layer.parts.some(part => part.flaGraphic && part.flaGraphic.resourceAssetIds.some(id => !images[id]))
    )) return;
    // The adaptive observation path must bind the exact native owner and
    // ordered bitmap drawing instructions. Never approximate a mesh or
    // structured graphic by its rest transform or a bone count.
    if (rigidAdaptiveObservation && model.layers.some(layer => layer.historyGroups?.length ||
        layer.resources?.length || layer.visual?.compositionCrop || layer.visual?.adjustedEffects?.length ||
        layer.parentSpaceUnavailable || layer.parts.some(part => !part.flaGraphic && (!part.sourceUrl || !images[part.asset.id]) ||
          (part.bitmapSkin && !exactBitmapMesh(part.bitmapSkin)) || part.nestedGroup || part.particleBatch || part.compositionClips?.length) ||
        layer.visual?.parts.some(part => part.vectorSkin || (part.bitmapSkinStatus && (part.bitmapSkinStatus.fallback ||
          part.bitmapSkinStatus.deformed !== Boolean(part.bitmapSkin)))))) return;
    let nonFiniteFla = false;
    const layers = model.layers.map(layer => {
      const head = layer.visual?.headGroup;
      const layerFla = buildFlaGraphicSignature(layer.visual?.flaGraphic, images);
      if (layer.visual?.flaGraphic && layerFla === undefined) nonFiniteFla = true;
      return {
        space: layer.parentSpace,
        projection: resolveLayerCameraTransform(layer, camera, model.width, model.height),
        render: { ...layer.render, id: undefined, assetId: undefined },
        ...(rigidAdaptiveObservation && { ownerId: layer.id, headGroup: head }),
        kind: layer.visual?.kind, bounds: layer.visual?.combinedLocalBounds,
        flaGraphic: layerFla,
        head: head && visualHeadGroupRenderTransform(head),
        parts: layer.parts.map(part => {
          const partFla = buildFlaGraphicSignature(part.flaGraphic, images);
          if (part.flaGraphic && partFla === undefined) nonFiniteFla = true;
          return {
            ...(rigidAdaptiveObservation && { id: part.id, slot: part.slot, asset: part.asset, bitmapSkin: part.bitmapSkin }),
            source: part.sourceUrl, order: part.drawOrder, head: head?.partIds.includes(part.id),
            flaGraphic: partFla,
            render: { ...part.render, id: undefined, assetId: undefined },
          };
        }),
      };
    });
    if (nonFiniteFla) return;
    const text = captions.map(({ text, anchorY, style }) => ({
      text, anchorY, style: style && { ...style, name: undefined, id: undefined },
    }));
    const key = 'local:pose:' + createHash('sha256').update(JSON.stringify([
      projected, camera, layers, text, captions.length ? fontEnvironment : null,
    ])).digest('hex');
    if (recent.length === 3) recent.shift();
    recent.push({ time, key });
    return key;
  };
}
