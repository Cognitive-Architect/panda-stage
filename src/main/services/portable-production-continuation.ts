import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Project } from '../../domain/models/project';
import { TransformAnimationPropertySchema } from '../../domain/models/animationKeys';
import { stableReceiptJson } from '../../domain/scene/stable-receipt-json';
import { observeDirectorRootTrackEvidence } from '../../domain/services/observeDirectorUnitTarget';
import { DirectorUnitRevisionSchema, type DirectorUnitRevision } from '../../shared/desktop-automation-revision-api';

const unitId = z.string().regex(/^[a-zA-Z][\w-]{0,63}$/u);
const rootKey = {
  shotId: z.uuid(), layerId: z.uuid(), assetId: z.uuid(),
  timeMs: z.int().min(0).max(86_400_000), property: TransformAnimationPropertySchema,
  value: z.number().finite(), baselineDigest: z.hash('sha256'), scopeDigest: z.hash('sha256'),
};
export const PortableRootKeyContinuationSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('numeric-root-key'), ...rootKey }),
  z.strictObject({ kind: z.literal('dependent-root-key'), ...rootKey,
    producer: z.strictObject({ unitId, timeMs: rootKey.timeMs, property: rootKey.property,
      value: rootKey.value, trackDigest: z.hash('sha256') }) }),
]);
export type PortableRootKeyContinuation = z.infer<typeof PortableRootKeyContinuationSchema>;
export const PortableClaimOriginSchema = z.strictObject({
  sourceOperationId: z.uuid(), originProjectId: z.uuid(), sourceUnitId: unitId, packageSha256: z.hash('sha256'),
  planDigest: z.hash('sha256'), checkpointDigest: z.hash('sha256'), sourceRevision: z.int().nonnegative().safe(),
});
export type PortableClaimOrigin = z.infer<typeof PortableClaimOriginSchema>;

const hash = (value: unknown) => createHash('sha256').update(stableReceiptJson(value)).digest('hex');

/** Only an ordinary independent bitmap root track is transferable.
 * An unknown optional authoring field fails closed rather than inventing a
 * dependency proof for constraints, effects, rigs, or hidden assets. */
export function portableRootKeyScope(project: Project, revision: DirectorUnitRevision) {
  const { shotId, target } = revision;
  if (target.kind !== 'root-key') return undefined;
  const shot = project.shots.find(row => row.id === shotId);
  const layer = shot?.layers.find(row => row.id === target.layerId);
  if (!shot || !layer || shot.layers.length !== 1 || shot.sharedSceneLink || shot.projectedCompositionId ||
      shot.backgroundLayerId !== null || shot.dialogues.length || shot.audioClips.length || shot.timelineEvents.length ||
      shot.dialogueAnchors?.length || shot.effectCues?.length || shot.recurringRules?.length ||
      shot.retainedBeyondDuration || shot.camera && (shot.camera.mode !== 'static' || shot.camera.autoFraming) ||
      project.shotTakes?.some(set => set.shotId === shot.id) || project.shotFinals?.some(record => record.shotId === shot.id) ||
      target.timeMs >= shot.durationMs || layer.source.kind !== 'asset' || layer.source.artworkRegistration ||
      layer.locked || !layer.visible || layer.opacity <= 0) return undefined;
  const layerKeys = new Set(['id', 'name', 'source', 'anchor', 'x', 'y', 'scaleX', 'scaleY', 'rotationDeg',
    'opacity', 'visible', 'zIndex', 'locked', 'flipX', 'shotMotion', 'depth', 'cameraSpace']);
  if (Object.keys(layer).some(key => !layerKeys.has(key)) || (layer.shotMotion &&
      (Object.keys(layer.shotMotion).some(key => key !== 'tracks') ||
        layer.shotMotion.tracks.some(track => track.target.kind !== 'layer' || track.target.layerId !== layer.id ||
          !TransformAnimationPropertySchema.safeParse(track.property).success)))) return undefined;
  const assetId = layer.source.assetId;
  const asset = project.assets.find(row => row.id === assetId);
  // Match the formal canvas reader's ordinary raster scope, excluding FLA
  // generated SVG/frames and derived/provenance-dependent rendering paths.
  if (!asset || asset.kind !== 'image' || (asset.mimeType !== 'image/png' && asset.mimeType !== 'image/jpeg') ||
      !asset.sha256 || asset.flaGraphicFrame || asset.flaSnapshot || asset.derivedSource || asset.metadata?.status === 'error') return undefined;
  const scopeDigest = hash([project.width, project.height, project.fps, shot,
    { id: asset.id, relativePath: asset.relativePath, sha256: asset.sha256, mimeType: asset.mimeType, width: asset.width, height: asset.height, metadata: asset.metadata }]);
  return { assetId: asset.id, scopeDigest };
}

/** Deliberately reconstruct the narrow formal revision from numeric authored
 * intent only; never copy the original free text, alternatives, or authority. */
export function portableRootKeyRevision(continuation: PortableRootKeyContinuation) {
  return DirectorUnitRevisionSchema.parse({
    goal: continuation.kind === 'dependent-root-key' ? '交接已核验依赖的关键帧修订' : '交接未开始的数值关键帧修订', shotId: continuation.shotId,
    target: { kind: 'root-key', layerId: continuation.layerId, timeMs: continuation.timeMs, property: continuation.property },
    select: 'selected', candidates: [{ id: 'selected', value: continuation.value }],
    budget: { maxCandidates: 1, maxPlanningMs: 5000 },
  });
}

/** The source producer must have a real authored key and its exact native
 * track proof. This is only a read of that output, never a replayed producer. */
export function portableRootKeyProducerMatches(project: Project, continuation: PortableRootKeyContinuation): boolean {
  if (continuation.kind === 'numeric-root-key') return true;
  const { producer } = continuation;
  try {
    const revision = portableRootKeyRevision({ ...continuation, timeMs: producer.timeMs,
      property: producer.property, value: producer.value });
    return observeDirectorRootTrackEvidence(project, revision) === producer.trackDigest;
  } catch { return false; }
}

/** Deterministic, target-local new operation identity. A later package digest
 * can never allocate another operation for the same recipient/source unit. */
export function portableTargetOperationId(recipientProjectId: string, sourceOperationId: string, sourceUnitId: string) {
  const bytes = Buffer.from(hash(['portable-target-claim-v1', recipientProjectId, sourceOperationId, sourceUnitId]).slice(0, 32), 'hex');
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}
