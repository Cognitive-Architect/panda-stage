import { prepareLayerAdjustmentPasses } from '../adjustment-layer-effects';
import { isTemporalLayerEffect } from '../layer-effect-stack';
import type { Layer } from '../models/layer';
import type { Shot } from '../models/shot';
import { resolveLayerParentBindingAtTime } from '../layer-parent-space';
import { sameAnimationTarget } from '../models/animationCore';
import { NativeCharacterAmplitudeSchema, type NativeCharacterAmplitude } from '../models/characterAmplitude';
import { ProjectSchema, type Project } from '../models/project';
import { assertShotEditable } from '../models/shotFinal';
import { stableReceiptJson } from '../scene/stable-receipt-json';
import { resolveLayerCharacter } from '../selectors/layerCharacterAppearance';
import { characterBoneProtectedPartIds, clampCharacterBonePoseRotation, resolveCharacterBoneTree } from '../character-bone-pose';
import { canInsertLayerRootMotion } from '../layer-animation';
import { resolveOccurrenceExclusiveBounds } from './EditorialCueRetimeService';
import { shotTakeOverrides } from './RehearsalChanges';
import { refineAnimationPropertyAmplitude } from './AnimationPropertyCurveService';

// Attachments already follow the part in local space. Do not rewrite their
// keys or change a release that comes after the selected interval.
function amplitudeFollowers(shot: Shot, actor: Layer, entries: NativeCharacterAmplitude['entries']): string[] {
  const attached = shot.layers.filter(row => row.parentLayerId === actor.id ||
    row.parentKeys?.some(key => key.parentLayerId === actor.id));
  if (!actor.parentLayerId && !attached.length) return [];
  const target = entries[0]!.target;
  const group = shot.layers.find(row => row.id === actor.parentLayerId);
  const hasTrail = (row: Layer) => row.effectStack?.some(effect => effect.enabled && isTemporalLayerEffect(effect.settings));
  if (hasTrail(actor)) throw Error('角色启用了残影、拖尾或运动模糊，请关闭对应效果后重试。');
  if (target.kind !== 'character-part' || entries.some(row => !sameAnimationTarget(row.target, target)) ||
      (actor.parentLayerId && (group?.source.kind !== 'control' || group.locked)) ||
      !actor.shotMotion?.adaptiveBasis?.parts.some(part => sameAnimationTarget(part.target, target)))
    throw Error('请单独选择已绑定的角色分件。');
  const start = Math.min(...entries.map(row => row.expectedKeys[0]!.timeMs));
  const end = Math.max(...entries.map(row => row.expectedKeys.at(-1)!.timeMs));
  const followers = attached.flatMap(row => {
    const binding = resolveLayerParentBindingAtTime(row, start);
    const switches = row.parentKeys?.filter(key => key.timeMs > start && key.timeMs < end);
    if (binding.parentLayerId !== actor.id && !switches?.some(key => key.parentLayerId === actor.id)) return [];
    const part = binding.parentAttachment?.target;
    if (hasTrail(row)) throw Error('挂件启用了残影、拖尾或运动模糊，请关闭对应效果后重试。');
    if (row.locked || row.source.kind !== 'asset' || row.contactPasses?.length || row.doorGrip ||
        row.controllerTracks?.length || row.maskTargets || row.animationTimeLink || row.particleEmitter ||
        binding.parentLayerId !== actor.id || part?.kind !== 'character-part' || part.partId !== target.partId || switches?.length)
      throw Error('挂件受保护或在选段中换手，请缩小调整范围。');
    return [row.id];
  });
  // A mask moves the grade on other artwork, even when no other layer is parented.
  for (const row of shot.layers) {
    const scope = row.adjustment?.scope;
    if (!row.visible || !row.adjustment?.enabled || scope?.kind !== 'mask' ||
        (scope.maskLayerId !== actor.id && !followers.includes(scope.maskLayerId))) continue;
    const times = [start, ...(row.effectStack ?? []).flatMap(effect => (effect.keys ?? [])
      .filter(key => key.property === 'enabled' && key.value === true && key.timeMs > start && key.timeMs < end)
      .map(key => key.timeMs))];
    for (const time of times) {
      const passes = prepareLayerAdjustmentPasses(shot, time);
      if (passes && shot.layers.some(layer => passes(layer).some(pass => pass.id === row.id)))
        throw Error('角色或挂件还用作调色遮罩，请保留原演法。');
    }
  }
  return followers;
}

/** Extends the I1 native curve calculation to explicit Character instance
 * channels, not to shared character definitions or arbitrary deformers. */
export function planCharacterTransformAmplitude(project: Project, shotId: string, layerId: string, raw: NativeCharacterAmplitude,
  createId = () => crypto.randomUUID()) {
  const input = NativeCharacterAmplitudeSchema.parse(raw);
  assertShotEditable(project, shotId);
  const source = project.shots.find(row => row.id === shotId);
  if (!source) throw Error('镜头已不存在。');
  const bounds = input.sequenceId && input.occurrenceId
    ? resolveOccurrenceExclusiveBounds(project, input.sequenceId, input.occurrenceId) : undefined;
  if (bounds && (bounds.span.shot.id !== shotId || bounds.span.rate !== 1 || bounds.picked.cueRetimeSelection ||
      bounds.picked.intentionalAirborne?.length || bounds.picked.intentionalMisses?.length))
    throw Error('所选出场或保护范围不适用。');
  const set = project.shotTakes?.find(row => row.shotId === shotId);
  if (!bounds && (set || project.editorialSequences?.some(row => row.occurrences.some(item => item.shotId === shotId))))
    throw Error('共享镜头必须明确指定独立出场。');
  const shot = bounds?.span.shot ?? source;
  const layer = shot.layers.find(row => row.id === layerId);
  if (!layer || layer.locked || layer.source.kind !== 'character' || !layer.shotMotion ||
      shot.sharedSceneLink || shot.projectedCompositionId || shot.recurringRules?.length ||
      layer.parentKeys?.length || layer.parentAttachment || (layer.parentSpaceOffset && !layer.parentLayerId) || layer.maskTargets ||
      layer.contactPasses?.length || layer.doorGrip || layer.pinWarp || layer.proceduralMotion ||
      layer.controllerTracks?.length || layer.animationTimeLink || layer.depthKeys?.length)
    throw Error('角色存在共享、接触或控制依赖，请保留原演法。');
  const followLayerIds = amplitudeFollowers(shot, layer, input.entries);
  const linked = new Set([layerId, ...followLayerIds]);
  const affects = (id?: string | null) => !!id && linked.has(id);
  if (shot.layers.some(row =>
        (row.parentLayerId !== layerId && affects(row.parentLayerId)) ||
        row.parentKeys?.some(key => key.parentLayerId !== layerId && affects(key.parentLayerId)) ||
        row.maskTargets?.some(affects) || affects(row.animationTimeLink?.sourceLayerId) ||
        affects(row.particleEmitter?.anchor?.layerId) || row.contactPasses?.some(pass =>
          affects(pass.handoffLink?.rightPropId) || affects(pass.handoffSource?.propId))) ||
      shot.effectCues?.some(cue => cue.layerIds.some(affects) || affects(cue.sourceLayerId) || affects(cue.anchorLayerId)))
    throw Error('角色存在共享、接触或控制依赖，请保留原演法。');
  const character = resolveLayerCharacter(project, layer);
  if (!character) throw Error('角色定义不可用。');
  const protectedParts = character.mode === 'adaptive-parts' ? characterBoneProtectedPartIds(character) : new Set<string>();
  const tree = character.mode === 'adaptive-parts' ? resolveCharacterBoneTree(character) : undefined;
  const base = bounds ? { ...project, shots: project.shots.map(row => row.id === shotId ? shot : row) } : project;
  let edited = base;
  for (const entry of input.entries) {
    const { target, property, expectedKeys, factor } = entry;
    const start = expectedKeys[0]!.timeMs, end = expectedKeys.at(-1)!.timeMs;
    const track = layer.shotMotion.tracks.find(row => sameAnimationTarget(row.target, target) && row.property === property);
    if (target.layerId !== layerId || !track || track.localControllerBakeId ||
        stableReceiptJson(track.keys.filter(key => key.timeMs >= start && key.timeMs <= end)) !== stableReceiptJson(expectedKeys) ||
        end > shot.durationMs || (bounds && (start < bounds.sourceMin || end >= bounds.sourceMax)))
      throw Error('选段已变化或超出可编辑范围。');
    // A contact solver or a separate source action can own evaluated pose in
    // this interval. Do not rewrite those channels through the Shot clip.
    if (layer.endEffectorLocks?.some(lock => (lock.activeRange?.startMs ?? 0) < end &&
        (lock.activeRange?.endMs ?? shot.durationMs) > start) ||
        shot.timelineEvents.some(event => event.layerId === layerId && (
          (event.type === 'character-action' && event.startMs < end && event.endMs > start && target.kind !== 'layer') ||
          (event.type === 'character-skin' && event.startMs <= end && target.kind !== 'layer') ||
          (['move', 'scale', 'rotate'].includes(event.type) && event.startMs < end && event.endMs > start && target.kind === 'layer'))))
      throw Error('所选区段由现有动作源、锁定或其他变换控制。');
    if (target.kind === 'layer') {
      if (!canInsertLayerRootMotion(shot, layer)) throw Error('角色根轨道不可编辑。');
    } else {
      if (character.mode !== 'adaptive-parts' || !tree?.ok) throw Error('此角色无已验证的原生分件或骨骼。');
      if (target.kind === 'character-bone') {
        const bone = tree.byId.get(target.boneId);
        if (!bone || (bone.partId && protectedParts.has(bone.partId))) throw Error('所选骨骼不可编辑。');
      } else {
        const partId = target.kind === 'character-part' ? target.partId :
          target.nodeId.startsWith('part:') ? target.nodeId.slice(5) : undefined;
        if (!partId || protectedParts.has(partId) || !character.parts.some(row => row.partId === partId))
          throw Error('所选分件不存在或由脸部、口型、随头控制。');
      }
    }
    edited = refineAnimationPropertyAmplitude(edited, { shotId, target, property }, start, end, factor);
    if (target.kind === 'character-bone' && property === 'transform.rotationDeg' && tree?.ok) {
      const bone = tree.byId.get(target.boneId)!;
      const changed = edited.shots.find(row => row.id === shotId)!.layers.find(row => row.id === layerId)!
        .shotMotion!.tracks.find(row => sameAnimationTarget(row.target, target) && row.property === property)!;
      if (changed.keys.some(key => key.timeMs > start && key.timeMs < end &&
          clampCharacterBonePoseRotation(bone, key.value) !== key.value)) throw Error('幅度超出骨骼旋转约束。');
    }
  }
  const alternate = edited.shots.find(row => row.id === shotId)!;
  const entries = input.entries.map(({ target, property }) => ({ target, property,
    keys: alternate.layers.find(row => row.id === layerId)!.shotMotion!.tracks.find(row =>
      sameAnimationTarget(row.target, target) && row.property === property)!.keys }));
  if (edited === base) return { project, previewProject: base, entries, followLayerIds };
  if (!bounds) return { project: edited, previewProject: edited, entries, followLayerIds };
  const existing = set ?? { shotId, activeId: createId(), takes: [] };
  const prior = existing.takes.length ? existing.takes : [{ id: existing.activeId, name: '原版', overrides: [] }];
  const takeId = createId();
  return { project: ProjectSchema.parse({ ...project,
    shotTakes: [...(project.shotTakes ?? []).filter(row => row.shotId !== shotId),
      { ...existing, takes: [...prior, { id: takeId, name: '角色幅度精修 ' + takeId, overrides: shotTakeOverrides(source, alternate) }] }],
    editorialSequences: project.editorialSequences!.map(row => row.id !== bounds.sequence.id ? row : {
      ...row, occurrences: row.occurrences.map(item => item.id !== bounds.picked.id ? item : { ...item, takeId }),
    }),
  }), previewProject: edited, entries, followLayerIds, takeId };
}
