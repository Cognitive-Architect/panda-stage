import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import type { Project } from '../../domain/models/project';
import { stableReceiptJson } from '../../domain/scene/stable-receipt-json';
import { rehearsalChanges, type RehearsalChange } from '../../domain/services/RehearsalChanges';
import { collectExportPreparationMedia } from '../../domain/export-preparation';
import { resolveActiveSkinIdAtTime, resolveLayerCharacter } from '../../domain/selectors/layerCharacterAppearance';
import { isValidFrameTime } from '../../domain/timeline/frame-grid';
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

type MixedProof = NonNullable<RetainedRehearsalSequence['mixedCheckpoint']>;
type MixedStep = MixedProof['steps'][number];
type Operation = Plan['variant']['operations'][number];

export function isMixedDirectKey(step: Operation): step is Extract<Operation, { name:
  'layer.keyframe' | 'character.part.keyframe' | 'character.bone.keyframe' | 'character.face.keyframe' }> &
  { edit: { kind: 'upsert'; timeMs: number } } {
  return (step.name === 'layer.keyframe' || step.name === 'character.part.keyframe' ||
    step.name === 'character.bone.keyframe' || step.name === 'character.face.keyframe') && step.edit.kind === 'upsert';
}

/** Exact authored state at admission. null/undefined means an unknown
 * or incompatible target, not an empty key on a verified existing target. */
export function mixedTargetKeys(project: Project, step: Operation): MixedStep['beforeKeys'] | undefined {
  if (!isMixedDirectKey(step) || !isValidFrameTime(step.edit.timeMs, project.fps)) return;
  const shot = project.shots.find(row => row.id === step.shotId);
  const layer = shot?.layers.find(row => row.id === step.layerId);
  if (!shot || !layer || step.edit.timeMs > shot.durationMs) return;
  if (step.name === 'layer.keyframe') {
    const assetId = layer.source.kind === 'asset' ? layer.source.assetId : undefined;
    if (!project.assets.some(asset => asset.id === assetId && asset.kind === 'image')) return;
  } else {
    const actorId = layer.source.kind === 'character' ? layer.source.characterId : undefined;
    const definition = project.characters.find(row => row.id === actorId);
    const appearance = resolveLayerCharacter(project, layer, resolveActiveSkinIdAtTime(definition, layer, shot.timelineEvents, step.edit.timeMs));
    if (step.name === 'character.face.keyframe') {
      if (appearance?.mode !== 'composite') return;
    } else if (appearance?.mode !== 'adaptive-parts' || (step.name === 'character.part.keyframe'
      ? !appearance.parts.some(row => row.partId === step.partId)
      : !appearance.bones?.some(row => row.id === step.boneId))) return;
  }
  const matches = (target: NonNullable<typeof layer.shotMotion>['tracks'][number]['target']) =>
    step.name === 'layer.keyframe' ? target.kind === 'layer' :
      step.name === 'character.part.keyframe' ? target.kind === 'character-part' && target.partId === step.partId :
      step.name === 'character.bone.keyframe' ? target.kind === 'character-bone' && target.boneId === step.boneId :
        target.kind === 'character-node' && target.nodeId === 'face';
  const keys = (layer.shotMotion?.tracks ?? []).filter(track => matches(track.target)).flatMap(track =>
    track.keys.filter(key => key.timeMs === step.edit.timeMs).map(key => ({ property: track.property, key })))
    .sort((a, b) => a.property.localeCompare(b.property));
  return JSON.parse(JSON.stringify(keys)) as MixedStep['beforeKeys'];
}

/** Seal a conservative, isolated native target: no shared scene, parent/contact
 * solver, or implicit sibling transport. A changed dependency is replayed
 * through the existing key editor, not by forcing old deltas onto the new base. */
export function mixedStepScope(project: Project, step: Operation) {
  if (!isMixedDirectKey(step)) return;
  const shot = project.shots.find(row => row.id === step.shotId);
  const layer = shot?.layers.find(row => row.id === step.layerId);
  if (!shot || !layer || shot.sharedSceneLink || project.shotFinals?.some(row => row.shotId === shot.id) ||
      layer.locked || layer.id === shot.backgroundLayerId || layer.parentLayerId || layer.parentKeys?.length ||
      layer.contactPasses?.length || layer.maskTargets || layer.endEffectorLocks?.length ||
      shot.layers.some(row => row.parentLayerId === layer.id || row.parentKeys?.some(key => key.parentLayerId === layer.id) || row.maskTargets?.includes(layer.id))) return;
  const actorId = layer.source.kind === 'character' ? layer.source.characterId : undefined;
  const character = project.characters.find(row => row.id === actorId);
  if (step.name === 'layer.keyframe' ? layer.source.kind !== 'asset' : !character) return;
  const keys = mixedTargetKeys(project, step);
  if (!keys) return;
  const timelineEvents = shot.timelineEvents.filter(event => event.layerId === layer.id);
  const eventIds = new Set(timelineEvents.map(event => event.id));
  const dialogueAnchors = (shot.dialogueAnchors ?? []).filter(anchor =>
    anchor.target.kind === 'motion' ? anchor.target.layerId === layer.id :
      anchor.target.kind === 'event' && eventIds.has(anchor.target.eventId));
  const anchoredLines = new Set(dialogueAnchors.map(anchor => anchor.dialogueId));
  const dialogues = shot.dialogues.filter(line => line.speakerLayerId === layer.id || anchoredLines.has(line.id));
  const dialogueIds = new Set(dialogues.map(line => line.id));
  const anchorIds = new Set(dialogueAnchors.map(anchor => anchor.id));
  // The native key editor has no independent proof for a cross-object
  // timing group. Keep that case on the explicit full-rehearsal route.
  if (shot.effectCues?.some(cue => cue.sourceLayerId === layer.id || cue.anchorLayerId === layer.id ||
      cue.layerIds.includes(layer.id) || cue.parentKeys?.some(key => key.layerId === layer.id) ||
      cue.eventIds.some(id => eventIds.has(id)) || cue.dialogueIds?.some(id => dialogueIds.has(id)) ||
      cue.driver.kind === 'event' && eventIds.has(cue.driver.id) ||
      cue.driver.kind === 'dialogue' && dialogueIds.has(cue.driver.id) ||
      cue.driver.kind === 'dialogue-anchor' && anchorIds.has(cue.driver.id))) return;
  const media = collectExportPreparationMedia({ ...project, shots: [shot] }, layer.id, undefined, []).map(row => row.asset);
  if (!media.length || media.length > 16 || media.some(asset => asset.kind !== 'image' || !asset.sha256)) return;
  const assets = media.map(row => ({ id: row.id, relativePath: row.relativePath, sha256: row.sha256! }));
  // Local upserts consume the selected authored instance, its native events,
  // rig, and clock. Other actors' expression/dialogue edits and camera keys
  // do not invalidate these local authored values. Explicit links above
  // fail closed rather than silently eliding a cross-object dependency.
  const shotContext = { id: shot.id, durationMs: shot.durationMs, timelineEvents, dialogues, dialogueAnchors };
  return { keys, assets,
    seal: bytesToHex(sha256(stableReceiptJson({ fps: project.fps, width: project.width, height: project.height,
      shot: shotContext, layer, character, media }))) };
}

export function mixedStepProof(before: Project, after: Project, operation: Operation): MixedStep | undefined {
  const prior = mixedStepScope(before, operation), next = mixedStepScope(after, operation);
  if (!prior || !next || !isMixedDirectKey(operation)) return;
  const changes = rehearsalChanges(before, after, [operation.shotId]);
  if (changes.length > 192 || changes.some(({ path: [root, shot, collection, layer, motion] }) =>
    !root || !('field' in root) || root.field !== 'shots' || !shot || !('id' in shot) || shot.id !== operation.shotId ||
    !collection || !('field' in collection) || collection.field !== 'layers' ||
    !layer || !('id' in layer) || layer.id !== operation.layerId || !motion || !('field' in motion) || motion.field !== 'shotMotion')) return;
  return { seal: prior.seal, assets: prior.assets, beforeKeys: prior.keys, afterKeys: next.keys,
    changes: JSON.parse(JSON.stringify(changes)) as MixedStep['changes'] };
}

export function mixedCheckpointDigest(plan: Plan, steps: MixedProof['steps'],
  retryRequiresNewPlan?: true, conflict?: RetainedRehearsalSequence['mixedConflict'], admittedKeys?: MixedProof['admittedKeys']) {
  return bytesToHex(sha256(stableReceiptJson({ plan, steps, retryRequiresNewPlan, conflict, admittedKeys })));
}


/** Stable native slot: the producer step ID identifies it within the plan;
 * the version binds the exact native key, including its authored locator.
 * Never read a display name or a positional array entry. */
export function sequenceKeyOutput(project: Project, operation: Operation, property: string) {
  if (!isMixedDirectKey(operation) || !('values' in operation.edit) ||
      !Object.hasOwn(operation.edit.values, property)) return;
  const rows = mixedTargetKeys(project, operation);
  const row = rows?.find(entry => entry !== null && typeof entry === 'object' && !Array.isArray(entry) && entry.property === property);
  if (!row || typeof row !== 'object' || Array.isArray(row) || !row.key || typeof row.key !== 'object' ||
      Array.isArray(row.key) || typeof row.key.value !== 'number' || !Number.isFinite(row.key.value)) return;
  const locator = { name: operation.name, shotId: operation.shotId, layerId: operation.layerId,
    partId: 'partId' in operation ? operation.partId : undefined,
    boneId: 'boneId' in operation ? operation.boneId : undefined, timeMs: operation.edit.timeMs, property };
  return { property, version: bytesToHex(sha256(stableReceiptJson([locator, row]))), value: row.key.value };
}
