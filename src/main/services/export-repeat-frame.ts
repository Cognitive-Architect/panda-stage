import { createHash } from 'node:crypto';
import { prepareShotCamera, resolveExportFrameAuthoringTime, type Shot } from '../../domain';
import { evaluateFormalExportFrame } from '../../export-renderer/evaluateExportShotAtTime';
import { buildDialogueSubtitleCues, resolveActiveSubtitleCaptions } from '../../shared/preview/dialogue-subtitle';
import { buildStageRenderModel } from '../../shared/stage/render-model';
import type { FrozenExportInput } from './ExportPreparationService';

/** Same frozen job only. Follow the export renderer through part selection
 * before dropping the clocks that chose those parts. Asset IDs stand in for
 * that job's immutable image URLs. */
export function prepareRepeatFrame(candidate: FrozenExportInput['candidate'], shot: Shot,
  images: Readonly<Record<string, string>>, fontEnvironment?: string) {
  const { project } = candidate;
  if (shot.sharedSceneLink || shot.layers.some(layer => {
    if (layer.pinWarp || layer.visualEffects) return true;
    const { source } = layer;
    if (source.kind === 'asset') return !images[source.assetId];
    if (source.kind !== 'character') return source.kind !== 'control';
    const character = project.characters.find(item => item.id === source.characterId);
    return !character || character.mode === 'adaptive-parts';
  })) return;
  const cues = buildDialogueSubtitleCues(shot.dialogues);
  const cameraAt = prepareShotCamera(project, shot, candidate.cameraMode);
  const authoringClock = shot.camera?.mode === 'manual' || shot.camera?.mode === 'hybrid';
  let last: { time: number; key: string } | undefined;
  return (time: number) => {
    if (last?.time === time) return last.key;
    const { evaluatedShot } = evaluateFormalExportFrame(project, shot, time, cues, candidate.dialogueSilence);
    if (evaluatedShot.layers.some(layer => layer.characterAction || layer.layeredCharacterAction || layer.animationFrame)) return;
    const { timeMs } = evaluatedShot;
    const camera = cameraAt(authoringClock ? resolveExportFrameAuthoringTime(timeMs, shot.durationMs) : timeMs);
    const captions = resolveActiveSubtitleCaptions(project.subtitleStyles, cues, timeMs, shot, project.characters);
    const model = buildStageRenderModel(project, evaluatedShot, images, undefined, { camera });
    if (model.layers.some(layer => layer.visual?.flaGraphic || layer.parts.some(part => part.flaGraphic))) return;
    const layers = model.layers.map(layer => ({
      ...layer, animationTimeMs: undefined, talkingAnimationElapsedMs: undefined,
    }));
    const key = 'local:pose:' + createHash('sha256').update(JSON.stringify([
      shot.id, camera, layers, captions, captions.length ? fontEnvironment : null,
    ])).digest('hex');
    last = { time, key };
    return key;
  };
}
