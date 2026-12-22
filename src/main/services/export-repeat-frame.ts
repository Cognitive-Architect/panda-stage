import { resolveCompositionDialogues } from '../../domain/composition-playback';
import { createHash } from 'node:crypto';
import { prepareShotCamera, resolveExportFrameAuthoringTime, resolveLayerCameraTransform,
  visualHeadGroupRenderTransform, type Shot } from '../../domain';
import { evaluateFormalExportFrame } from '../../export-renderer/evaluateExportShotAtTime';
import { buildDialogueSubtitleCues, resolveActiveSubtitleCaptions } from '../../shared/preview/dialogue-subtitle';
import { buildStageRenderModel } from '../../shared/stage/render-model';
import { supportsBitmapProjection } from '../../shared/stage/direct-export-viewport';
import type { FrozenExportInput } from './ExportPreparationService';

/** Use the formal bitmap draw instructions after resolving the camera,
 * speech, head groups, and part order. A cross-job caller must provide
 * verified content digests as source URLs. A local job can use its own IDs. */
export function prepareRepeatFrame(candidate: Pick<FrozenExportInput['candidate'], 'project' | 'cameraMode' | 'dialogueSilence'>, shot: Shot,
  images: Readonly<Record<string, string>>, fontEnvironment?: string) {
  const { project } = candidate;
  if (shot.sharedSceneLink || shot.layers.some(layer => {
    if (layer.pinWarp || layer.visualEffects || layer.maskTargets?.length) return true;
    const { source } = layer;
    if (source.kind === 'asset') return !images[source.assetId];
    if (source.kind !== 'character') return source.kind !== 'control';
    const character = project.characters.find(item => item.id === source.characterId);
    return !character || character.mode === 'adaptive-parts';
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
    const model = buildStageRenderModel(project, evaluatedShot, images, undefined, { camera });
    if (model.layers.some(layer => layer.visual?.flaGraphic || layer.parts.some(part => part.flaGraphic))) return;
    const layers = model.layers.map(layer => {
      const head = layer.visual?.headGroup;
      return {
        space: layer.parentSpace,
        projection: resolveLayerCameraTransform(layer, camera, model.width, model.height),
        render: { ...layer.render, id: undefined, assetId: undefined },
        kind: layer.visual?.kind, bounds: layer.visual?.combinedLocalBounds,
        head: head && visualHeadGroupRenderTransform(head),
        parts: layer.parts.map(part => ({
          source: part.sourceUrl, order: part.drawOrder, head: head?.partIds.includes(part.id),
          render: { ...part.render, id: undefined, assetId: undefined },
        })),
      };
    });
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
