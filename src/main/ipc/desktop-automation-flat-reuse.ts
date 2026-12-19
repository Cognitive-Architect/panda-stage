import { createHash } from 'node:crypto';
import type { Asset, Project, Shot } from '../../domain';
import { collectExportPreparationMedia } from '../../domain/export-preparation';

export type FlatShotProof = { key: string; assets: Asset[] };

/**
 * Only a standalone ordinary still-image Shot is supported here. Retain every
 * input except other Shots and the Project update timestamp; nothing is inferred
 * from a revision number, an asset name or the absence of a visible movement.
 */
export function flatShotProof(project: Project, shot: Shot): FlatShotProof | undefined {
  if (project.activeEditorialSequenceId || shot.projectedCompositionId || shot.sharedSceneLink || shot.timelineEvents.length ||
      shot.dialogues.length || shot.audioClips.length || shot.effectCues?.length || shot.camera?.autoFraming ||
      (shot.camera && shot.camera.mode !== 'manual') || !shot.layers.length || shot.layers.length > 12 ||
      shot.layers.some(layer => layer.source.kind !== 'asset' || layer.parentLayerId || layer.parentKeys?.length ||
        layer.parentSpaceOffset || layer.parentAttachment || layer.pinWarp || layer.maskTargets ||
        layer.proceduralMotion || layer.effectStack || layer.visualEffects || layer.adjustment || layer.particleEmitter)) return;
  const assets = collectExportPreparationMedia({ ...project, shots: [shot] }, undefined, undefined, []).map(row => row.asset);
  if (!assets.length || assets.length > 12 || assets.some(asset => asset.kind !== 'image' ||
      (asset.mimeType !== 'image/png' && asset.mimeType !== 'image/jpeg') || !asset.sha256) ||
      shot.layers.some(({ source }) => source.kind !== 'asset' || !assets.some(asset => asset.id === source.assetId))) return;
  const projected = { ...project, shots: [shot], updatedAt: undefined };
  return { key: createHash('sha256').update(JSON.stringify(projected)).digest('hex'), assets };
}

/** Motion is the only input allowed to differ. Hold the formal render model to
 * independent, unmasked still-image layers and exclude visual-clock consumers. */
export function flatMotionProof(project: Project, shot: Shot): FlatShotProof | undefined {
  if (shot.camera || shot.retainedBeyondDuration || shot.layers.some(layer =>
    layer.visualPlaceholder || layer.startTimeMs || layer.animationPlayback || layer.animationTimeLink ||
    layer.depthKeys?.length || layer.endEffectorLocks?.length || layer.controllerTracks?.length)) return;
  return flatShotProof(project, { ...shot, layers: shot.layers.map(layer => ({ ...layer, shotMotion: undefined })) });
}
