import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import type { Project } from '../../domain/models/project';
import { stableReceiptJson } from '../../domain/scene/stable-receipt-json';
import type { RehearsalChange } from '../../domain/services/RehearsalChanges';
import type { RetainedRehearsalSequence } from '../../shared/desktop-automation-api';

type Plan = RetainedRehearsalSequence['plan'];
type Checkpoint = NonNullable<RetainedRehearsalSequence['checkpoint']>;
export function sequenceCheckpointContentDigest(plan: Plan, completed: number, changes: readonly RehearsalChange[]): string {
  return bytesToHex(sha256(stableReceiptJson({ plan, completed, changes })));
}

export function sequencePrefixProof(project: Project, plan: Plan, completed: number, changes: readonly RehearsalChange[]): Checkpoint | undefined {
  if (completed < 1 || completed >= plan.variant.operations.length || changes.length > 192) return undefined;
  const steps = plan.variant.operations.slice(0, completed);
  const shots = new Set<string>(), targets = new Set<string>();
  const assets = new Map<string, Project['assets'][number]>();
  for (const step of steps) {
    if (step.name !== 'layer.keyframe' || step.edit.kind !== 'upsert' ||
        Object.keys(step.edit.values).some(property => !['transform.offsetX', 'transform.offsetY'].includes(property))) return undefined;
    const shot = project.shots.find(row => row.id === step.shotId);
    const layer = shot?.layers.find(row => row.id === step.layerId);
    if (!shot || shot.sharedSceneLink || project.shotFinals?.some(row => row.shotId === shot.id) || !layer ||
        layer.source.kind !== 'asset' || layer.locked || shot.backgroundLayerId === layer.id || layer.parentLayerId ||
        layer.parentKeys?.length || layer.contactPasses?.length || layer.maskTargets ||
        layer.shotMotion?.tracks.some(track => track.target.kind !== 'layer') ||
        shot.timelineEvents.some(row => row.layerId === step.layerId) ||
        shot.layers.some(row => row.parentLayerId === layer.id || row.parentKeys?.some(key => key.parentLayerId === layer.id) ||
          row.maskTargets?.includes(layer.id))) return undefined;
    const assetId = layer.source.assetId;
    const asset = project.assets.find(row => row.id === assetId);
    if (asset?.kind !== 'image' || !asset.sha256) return undefined;
    assets.set(asset.id, asset);
    shots.add(shot.id);
    targets.add(shot.id + ':' + layer.id);
  }
  if (assets.size > 16 || changes.some(({ path: [root, shot, collection, layer, motion] }) =>
    !root || !('field' in root) || root.field !== 'shots' || !shot || !('id' in shot) ||
    !collection || !('field' in collection) || collection.field !== 'layers' ||
    !layer || !('id' in layer) || !targets.has(shot.id + ':' + layer.id) ||
    !motion || !('field' in motion) || motion.field !== 'shotMotion')) return undefined;
  const sealedAssets = [...assets.values()];
  // Normalize the native delta exactly as durable JSON stores it, including
  // missing before/after fields. Bind the pending operations as well as the
  // reused prefix: a same-ID replacement is not the retained authorized plan.
  const delta = JSON.parse(JSON.stringify(changes)) as Checkpoint['changes'];
  const contentDigest = sequenceCheckpointContentDigest(plan, completed, changes);
  const proof = { contentDigest, seal: bytesToHex(sha256(stableReceiptJson({
    schemaVersion: project.schemaVersion, fps: project.fps, width: project.width, height: project.height,
    shots: project.shots.filter(row => shots.has(row.id)), assets: sealedAssets, contentDigest,
  }))), assets: sealedAssets.map(row => ({ id: row.id, relativePath: row.relativePath, sha256: row.sha256! })), changes: delta };
  return JSON.stringify(proof).length * 4 <= 48 * 1024 ? proof : undefined;
}
