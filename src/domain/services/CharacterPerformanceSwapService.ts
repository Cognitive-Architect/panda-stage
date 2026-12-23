import { multiplyAffineMatrices } from '../../shared/affine-matrix';
import { resolveCharacterPartVisualSource, AdaptivePartsCharacterSchema, type CharacterBone, type AdaptivePartsCharacter, type RiglessCharacterAppearance, type BorrowedRig } from '../models/character';
import { animationTargetIdentity } from '../models/animationCore';
import type { Layer, ParkedRigPerformance } from '../models/layer';
import { ProjectSchema, type Project } from '../models/project';
import type { Shot } from '../models/shot';
import { captureCharacterPartAnimationBasis, resolveCharacterActionForLayer } from '../character-part-animation';
import type { TimelineEvent } from '../models/timeline-event';
import { activeRiglessAppearance, effectiveRigGeometry, resolveEffectiveRig } from '../selectors/layerCharacterAppearance';
import { adaptiveCharacterViewport } from '../selectors/visualParts';
import { validateCharacterEndEffectorLock } from '../character-end-effector-lock';
import { characterBoneProtectedPartIds, characterBoneWorldRestTransforms } from '../character-bone-pose';
import { assertShotEditable } from '../models/shotFinal';
import type { CharacterAppearanceInput, CharacterAppearancePlan } from './CharacterAppearanceService';

type Content = Pick<Shot, 'layers' | 'timelineEvents' | 'durationMs' | 'retainedBeyondDuration'>;
type Summary = NonNullable<CharacterAppearancePlan['performance']>;
type RigEvent = ParkedRigPerformance['events'][number];
const isRigEvent = (event: TimelineEvent): event is RigEvent =>
  event.type === 'character-action' || event.type === 'character-part-attachment';
const equal = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const semantics = (character: AdaptivePartsCharacter) =>
  Object.fromEntries(character.parts.map(part => [part.partId, `${part.source.kind}:${part.source.sourceId}`]));
const boneParents = (character: AdaptivePartsCharacter) =>
  Object.fromEntries((character.bones ?? []).map(bone => [bone.id, bone.parentBoneId]));
function captureRest(character: AdaptivePartsCharacter) {
  const partRest = Object.fromEntries(character.parts.map(part => {
    const visual = resolveCharacterPartVisualSource(part);
    return [part.partId, JSON.stringify([
      character.sourceRootTransform, part.sourceRestTransform ?? part.restTransform, part.restTransform,
      visual.kind, visual.kind === 'image' ? visual.imageMapping.crop : [visual.regionRef, visual.nodePath],
      character.vectorSkins?.find(skin => skin.partId === part.partId) ?? null,
    ])];
  }));
  const boneRest = Object.fromEntries((character.bones ?? []).map(bone =>
    [bone.id, JSON.stringify([bone.restLocal, bone.length, bone.minDeg, bone.maxDeg, bone.inheritRotation])]));
  const boneParts = Object.fromEntries((character.bones ?? []).flatMap(bone => bone.partId ? [[bone.id, bone.partId]] : []));
  return { partRest, boneRest, boneParts };
}

function suspendRig(character: AdaptivePartsCharacter, layer: Layer, events: RigEvent[], summary: Summary): Layer {
  const current = layer.shotMotion;
  const root = current?.tracks.filter(track => track.target.kind === 'layer') ?? [];
  const tracks = current?.tracks.filter(track => track.target.kind !== 'layer') ?? [];
  const motion = current && (tracks.length || current.adaptiveBasis || current.nodeBases) ? { ...current, tracks } : undefined;
  const archived = layer.parkedRigPerformance;
  if (!motion && !events.length && !layer.characterPartOverrides && !layer.characterBoneBasePose && !layer.endEffectorLocks && !layer.characterAppearance?.partImages) return layer;
  summary.pausedTracks += tracks.length;
  summary.pausedActions += events.filter(event => event.type === 'character-action').length;
  summary.pausedAttachments += events.filter(event => event.type === 'character-part-attachment').length;
  const registeredPartImages = Object.fromEntries(character.parts.flatMap(part => {
    const visual = resolveCharacterPartVisualSource(part);
    const frozen = motion?.adaptiveBasis?.parts.find(basis => basis.target.partId === part.partId)?.visualSource;
    return visual.kind === 'image' && frozen?.kind === 'image' && visual.assetId === frozen.assetId
      ? [[part.partId, visual.assetId]] : [];
  }));
  const parkedRigPerformance: ParkedRigPerformance = { events, registeredPartImages, partSemantics: semantics(character), boneParents: boneParents(character), ...captureRest(character),
    ...(motion ? { motion } : {}),
    ...(layer.characterPartOverrides ? { overrides: layer.characterPartOverrides } : {}),
    ...(layer.characterAppearance?.partImages ? { appearancePartImages: layer.characterAppearance.partImages } : {}),
    ...(layer.characterBoneBasePose ? { bonePose: layer.characterBoneBasePose } : {}),
    ...(layer.endEffectorLocks ? { locks: layer.endEffectorLocks } : {}),
  };
  const next = { ...layer, parkedRigPerformance };
  const older = [archived, ...(layer.parkedRigBacklog ?? [])].filter((record): record is ParkedRigPerformance =>
    !!record && !equal(record, parkedRigPerformance));
  if (older.length) next.parkedRigBacklog = older;
  else delete next.parkedRigBacklog;
  if (next.characterAppearance?.partImages) {
    const { partImages, ...rest } = next.characterAppearance;
    void partImages;
    if (Object.keys(rest).length) next.characterAppearance = rest;
    else delete next.characterAppearance;
  }
  delete next.characterPartOverrides;
  delete next.characterBoneBasePose;
  delete next.endEffectorLocks;
  if (root.length) next.shotMotion = { tracks: root };
  else delete next.shotMotion;
  return next;
}

function recoverRig(project: Project, character: AdaptivePartsCharacter, layer: Layer, content: Content, timelineEvents: TimelineEvent[],
  summary: Summary, explicit: CharacterAppearanceInput['recoveryMapping'], resolvedParts: Map<string, string>, withdrawSupplement = false): Layer {
  const parked = layer.parkedRigPerformance;
  if (!parked) return layer;
  const parts = semantics(character), parents = boneParents(character), rest = captureRest(character);
  const partMap = new Map<string, string>(), usedParts = new Set<string>();
  for (const [oldId, semantic] of Object.entries(parked.partSemantics)) {
    const geometricallyCompatible = (id: string) => !!parts[id] && rest.partRest[id] === parked.partRest[oldId] && !usedParts.has(id);
    const chosen = explicit?.parts?.[oldId];
    const matches = parts[oldId] === semantic && geometricallyCompatible(oldId) ? [oldId] : Object.keys(parts).filter(id =>
      parts[id] === semantic && geometricallyCompatible(id));
    const next = chosen && geometricallyCompatible(chosen) ? chosen : chosen ? undefined : matches.length === 1 ? matches[0] : undefined;
    if (next) { partMap.set(oldId, next); resolvedParts.set(oldId, next); usedParts.add(next); }
  }
  const boneMap = new Map<string, string>(), usedBones = new Set<string>();
  const pending = new Map(Object.entries(parked.boneParents));
  for (let progress = true; progress && pending.size;) {
    progress = false;
    for (const [oldId, parent] of pending) {
      if (parent !== null && !boneMap.has(parent)) continue;
      const owner = parked.boneParts[oldId];
      const matchesGeometry = (id: string) => Object.hasOwn(parents, id) && rest.boneRest[id] === parked.boneRest[oldId] &&
        !usedBones.has(id) && parents[id] === (parent === null ? null : boneMap.get(parent)) &&
        (owner ? partMap.get(owner) !== undefined && rest.boneParts[id] === partMap.get(owner) : rest.boneParts[id] === undefined);
      const chosen = explicit?.bones?.[oldId];
      const matches = matchesGeometry(oldId) ? [oldId] : owner ? Object.keys(parents).filter(matchesGeometry) : [];
      const next = chosen && matchesGeometry(chosen) ? chosen : chosen ? undefined : matches.length === 1 ? matches[0] : undefined;
      if (!next) continue;
      boneMap.set(oldId, next); usedBones.add(next); pending.delete(oldId); progress = true;
    }
  }
  const motion = parked.motion;
  const mappedPartTargets = new Set(partMap.values());
  const currentActions = new Map((character.actions ?? []).map(action => [action.id, action]));
  const mapEvent = (event: RigEvent): RigEvent | undefined => {
    if (event.type === 'character-part-attachment') {
      const id = partMap.get(event.partId);
      return id ? { ...event, partId: id } : undefined;
    }
    const action = resolveCharacterActionForLayer(character, event.actionId, layer.id);
    if (!action || !currentActions.has(action.id)) return;
    if ('kind' in action && (action.tracks.some(track => !mappedPartTargets.has(track.partId)) ||
      action.boneTracks?.some(track => boneMap.get(track.boneId) !== track.boneId) ||
      withdrawSupplement && (action.id !== event.actionId || action.instanceScope && action.instanceScope.layerId !== layer.id))) return;
    return { ...event, actionId: action.id };
  };
  const encounters = (event: RigEvent) => timelineEvents.some(active => active.id === event.id ||
    (active.layerId === layer.id && (event.type === 'character-action' && active.type === 'character-action' &&
      active.startMs < event.endMs && event.startMs < active.endMs ||
      event.type === 'character-part-attachment' && active.type === 'character-part-attachment' &&
      active.partId === event.partId && active.startMs === event.startMs)));
  const blockedEvents: RigEvent[] = [];
  const restored: RigEvent[] = [];
  for (const original of parked.events) {
    const event = mapEvent(original);
    if (!event || event.endMs > content.durationMs ||
        (event.type === 'character-part-attachment' && event.startMs >= content.durationMs) || encounters(event)) {
      blockedEvents.push(original);
    } else { restored.push(event); timelineEvents.push(event); }
  }
  summary.restoredActions += restored.filter(event => event.type === 'character-action').length;
  summary.retainedAttachments += blockedEvents.filter(event => event.type === 'character-part-attachment').length;
  const next = { ...layer };
  const remaining = { ...parked, events: blockedEvents };
  if (motion?.adaptiveBasis) {
    const oldBasis = motion.adaptiveBasis;
    const originals = new Map(oldBasis.parts.flatMap(part => {
      const id = partMap.get(part.target.partId);
      const definition = character.parts.find(item => item.partId === id);
      const previous = part.visualSource;
      const updated = definition && previous.kind === 'image' &&
        parked.registeredPartImages?.[part.target.partId] === previous.assetId &&
        character.borrowedRig
        ? resolveCharacterPartVisualSource(definition) : previous;
      return id ? [[id, { ...part, visualSource: updated, target: { ...part.target, partId: id } }] as const] : [];
    }));
    const liveBasis = layer.shotMotion?.adaptiveBasis;
    // Restore known Parts into the old pivot frame. New/unmatched Parts use
    // their own current registered geometry, never a guessed old transform.
    let basis = liveBasis;
    if (!basis && !layer.shotMotion?.nodeBases && originals.size) {
      if (originals.size === character.parts.length) {
        basis = { ...oldBasis, parts: [...originals.values()] };
      } else {
        try {
          const live = captureCharacterPartAnimationBasis(project, character, layer.id).adaptiveBasis;
          basis = { ...oldBasis, parts: live.parts.map(part => originals.get(part.target.partId) ?? part) };
        } catch {
          // A missing source for an unmatched Part cannot invalidate an
          // otherwise legal restoration of the occurrence and other channels.
          basis = undefined;
        }
      }
    }
    const stable = basis && equal(basis.fixedCharacterCenter, oldBasis.fixedCharacterCenter);
    const activeBasis = new Map(basis?.parts.map(part => [part.target.partId, part]));
    const acceptablePart = (newId: string) => stable && originals.has(newId) &&
      equal(activeBasis.get(newId), originals.get(newId));
    const activeTracks = layer.shotMotion?.tracks ?? [];
    const queuedTracks: typeof motion.tracks = [];
    const retainedTracks: typeof motion.tracks = [];
    const mappedBoneTargets = new Set<string>();
    for (const track of motion.tracks) {
      const target = track.target;
      const partId = target.kind === 'character-part' ? partMap.get(target.partId) : undefined;
      const boneId = target.kind === 'character-bone' ? boneMap.get(target.boneId) : undefined;
      const partOwner = target.kind === 'character-bone' ? parked.boneParts[target.boneId] : undefined;
      const mappedOwner = partOwner ? partMap.get(partOwner) : undefined;
      const compatible = stable && (
        partId && acceptablePart(partId) ||
        boneId && (mappedOwner ? acceptablePart(mappedOwner) : !partOwner && !liveBasis)
      );
      const nextTarget = target.kind === 'character-part' && partId ? { ...target, partId }
        : target.kind === 'character-bone' && boneId ? { ...target, boneId } : undefined;
      if (!compatible || !nextTarget || track.keys.some(key => key.timeMs > content.durationMs) ||
          activeTracks.some(active => animationTargetIdentity(active.target) === animationTargetIdentity(nextTarget) &&
            active.property === track.property)) {
        retainedTracks.push(track);
        continue;
      }
      if (target.kind === 'character-bone' && boneId && target.boneId !== boneId) mappedBoneTargets.add(target.boneId);
      queuedTracks.push({ ...track, target: nextTarget });
    }
    if (basis && (queuedTracks.length || !motion.tracks.length && originals.size === oldBasis.parts.length)) {
      next.shotMotion = { ...layer.shotMotion, adaptiveBasis: basis, tracks: [...activeTracks, ...queuedTracks] };
      summary.restoredTracks += queuedTracks.length;
      summary.mappedParts += oldBasis.parts.filter(part => {
        const id = partMap.get(part.target.partId);
        return id && id !== part.target.partId && acceptablePart(id);
      }).length;
      summary.mappedBones += mappedBoneTargets.size;
      if (retainedTracks.length) remaining.motion = { ...motion, tracks: retainedTracks };
      else delete remaining.motion;
    }
  }
  for (const [oldId, override] of Object.entries(parked.overrides ?? {})) {
    const id = partMap.get(oldId);
    if (!id || next.characterPartOverrides?.[id]) continue;
    next.characterPartOverrides = { ...next.characterPartOverrides, [id]: override };
    const { [oldId]: applied, ...rest } = remaining.overrides!;
    void applied; remaining.overrides = rest;
  }
  if (remaining.overrides && !Object.keys(remaining.overrides).length) delete remaining.overrides;
  for (const [oldId, visual] of Object.entries(parked.appearancePartImages ?? {})) {
    const id = partMap.get(oldId);
    if (!id || next.characterAppearance?.partImages?.[id]) continue;
    next.characterAppearance = { ...next.characterAppearance,
      partImages: { ...next.characterAppearance?.partImages, [id]: visual } };
    const { [oldId]: applied, ...rest } = remaining.appearancePartImages!;
    void applied; remaining.appearancePartImages = rest;
  }
  if (remaining.appearancePartImages && !Object.keys(remaining.appearancePartImages).length) delete remaining.appearancePartImages;
  for (const [oldId, pose] of Object.entries(parked.bonePose ?? {})) {
    const id = boneMap.get(oldId);
    if (!id || next.characterBoneBasePose?.[id]) continue;
    next.characterBoneBasePose = { ...next.characterBoneBasePose, [id]: pose };
    const { [oldId]: applied, ...rest } = remaining.bonePose!;
    void applied; remaining.bonePose = rest;
  }
  if (remaining.bonePose && !Object.keys(remaining.bonePose).length) delete remaining.bonePose;
  if (parked.locks && withdrawSupplement) {
    const retained = [...(next.endEffectorLocks ?? [])];
    const compatibleChain = (boneId: string): boolean => {
      let id: string | null = boneId;
      while (id !== null) {
        if (boneMap.get(id) !== id || !Object.hasOwn(parked.boneParents, id)) return false;
        id = parked.boneParents[id]!;
      }
      return true;
    };
    const unresolved = parked.locks.filter(lock => {
      if (!compatibleChain(lock.boneId) || retained.length >= 16 || retained.some(row => row.id === lock.id) ||
          validateCharacterEndEffectorLock({ character, lock, durationMs: content.durationMs, existingLocks: retained })) return true;
      retained.push(lock);
      return false;
    });
    if (retained.length) next.endEffectorLocks = retained;
    if (unresolved.length) remaining.locks = unresolved;
    else delete remaining.locks;
  } else if (parked.locks && !layer.endEffectorLocks && Object.keys(parked.boneParents).every(id => boneMap.get(id) === id)) {
    next.endEffectorLocks = parked.locks;
    delete remaining.locks;
  }
  if (remaining.events.length || remaining.motion || remaining.overrides || remaining.appearancePartImages || remaining.bonePose || remaining.locks) {
    next.parkedRigPerformance = remaining;
    summary.conflicts.push(`${layer.name}：部分旧表演与现有设置、目标或时长冲突，仍保留待恢复。`);
  } else delete next.parkedRigPerformance;
  return next;
}

/** Adopt actual donor geometry while retaining established logical target IDs
 * where the source identity is unique. Rest compatibility is decided only
 * when the existing authored performance is reapplied. */
function borrowRig(project: Project, owner: AdaptivePartsCharacter, donorId: string, staged?: BorrowedRig, selected?: ReadonlySet<string>): BorrowedRig {
  const donor = project.characters.find(entry => entry.id === donorId);
  if (!staged && (donor?.mode !== 'adaptive-parts' || donor.id === owner.id)) throw new Error('请选择另一个骨骼分件角色。');
  const source = staged ? { ...owner, ...staged, vectorSkins: undefined } : resolveEffectiveRig(donor as AdaptivePartsCharacter, {});
  if (source.vectorSkins?.some(skin => !selected || selected.has(skin.partId)) ||
    selected && source.bitmapSkins?.some(skin => selected.has(skin.partId)) || source.parts.some(part => {
    if (selected && !selected.has(part.partId)) return false;
    const visual = resolveCharacterPartVisualSource(part);
    return visual.kind !== 'image' || !project.assets.some(asset => asset.id === visual.assetId && asset.kind === 'image' && asset.sha256);
  })) throw new Error('此骨骼来源含未核验图片、Graphic 或向量蒙皮，请在专业装配中处理。');
  const oldParts = semantics(owner), newParts = semantics(source);
  const partIds = new Map<string, string>();
  const assigned = new Set<string>();
  for (const part of source.parts) {
    const semantic = newParts[part.partId];
    const matches = Object.keys(oldParts).filter(id => oldParts[id] === semantic);
    const unique = matches.length === 1 && Object.values(newParts).filter(value => value === semantic).length === 1;
    const id = unique ? matches[0]! : part.partId;
    if (assigned.has(id) || !unique && Object.hasOwn(oldParts, id)) throw new Error('来源部件的身份冲突，不能自动对应。');
    partIds.set(part.partId, id); assigned.add(id);
  }
  const boneIds = new Map<string, string>(), usedBones = new Set<string>();
  const pending = [...(source.bones ?? [])];
  while (pending.length) {
    const index = pending.findIndex(bone => bone.parentBoneId === null || boneIds.has(bone.parentBoneId));
    if (index < 0) throw new Error('来源骨骼的层级不合法。');
    const bone = pending.splice(index, 1)[0]!;
    const parent = bone.parentBoneId === null ? null : boneIds.get(bone.parentBoneId);
    const partId = bone.partId ? partIds.get(bone.partId) : undefined;
    const matches = (owner.bones ?? []).filter(old => old.parentBoneId === parent && old.partId === partId &&
      (partId !== undefined || equal(old.restLocal, bone.restLocal)) && !usedBones.has(old.id));
    const id = matches.length === 1 ? matches[0]!.id : bone.id;
    if (usedBones.has(id) || matches.length !== 1 && owner.bones?.some(old => old.id === id)) {
      throw new Error('来源骨骼的身份冲突，不能自动对应。');
    }
    boneIds.set(bone.id, id); usedBones.add(id);
  }
  return { sourceRootTransform: source.sourceRootTransform,
    parts: source.parts.map(part => ({ ...part, partId: partIds.get(part.partId)! })),
    ...(source.bones ? { bones: source.bones.map(bone => ({ ...bone, id: boneIds.get(bone.id)!,
      parentBoneId: bone.parentBoneId ? boneIds.get(bone.parentBoneId)! : null,
      ...(bone.partId ? { partId: partIds.get(bone.partId)! } : {}),
    })) } : {}) };
}

/** Add only explicitly selected missing parts of a compatible local donor. Its
 * unselected artwork and unmatched bone branches are not imported. */
function borrowSupplementRig(project: Project, owner: AdaptivePartsCharacter, input: CharacterAppearanceInput): BorrowedRig {
  const scope = input.scope;
  if (scope?.kind !== 'instance' || !input.rigDonorId || !input.rigSupplement || input.rigAppearance)
    throw new Error('补试装只适用于当前单个骨骼出场。');
  assertShotEditable(project, scope.shotId);
  const shot = project.shots.find(row => row.id === scope.shotId);
  const layer = shot?.layers.find(row => row.id === scope.layerId);
  if (!layer || layer.locked || layer.source.kind !== 'character' || layer.source.characterId !== owner.id ||
    shot?.sharedSceneLink || effectiveRigGeometry(owner, layer) || activeRiglessAppearance(owner, layer))
    throw new Error('请选择未锁定的原骨骼出场，先恢复已有试装后再补件。');
  const rawDonor = project.characters.find(row => row.id === input.rigDonorId);
  if (rawDonor?.mode !== 'adaptive-parts') throw new Error('请选择当前工程中已核验的分件来源。');
  const donor = resolveEffectiveRig(rawDonor, {});
  if (!equal(owner.sourceRootTransform, donor.sourceRootTransform))
    throw new Error('补件来源与原角色注册空间不同，请先校准来源。');
  if (input.rigSupplement.jointIds) {
    // A pure joint supplement is intentionally narrower than a donor swap:
    // exact original artwork, exact retained bone identities/rest world frames,
    // and only the selected missing unbound joints inserted in their chains.
    const selected = new Set(input.rigSupplement.jointIds);
    const originals = new Map((owner.bones ?? []).map(bone => [bone.id, bone]));
    const incoming = new Map((donor.bones ?? []).map(bone => [bone.id, bone]));
    const added = [...incoming.values()].filter(bone => selected.has(bone.id) && !originals.has(bone.id));
    if (!selected.size || selected.size !== input.rigSupplement.jointIds.length ||
      input.rigSupplement.partIds.length || input.rigSupplement.hidePartIds?.length ||
      !equal(owner.parts, donor.parts) || owner.vectorSkins?.length || owner.bitmapSkins?.length ||
      owner.armChain || owner.armChains?.length || owner.headMotionBinding || owner.faceBinding ||
      added.length !== selected.size || added.some(bone => !selected.has(bone.id) || bone.partId || !bone.parentBoneId)) {
      throw Error('仅支持在原画和骨骼身份完全匹配时，补入所选缺失的空关节；其他装配请先校准。');
    }
    if (!characterBoneWorldRestTransforms(donor)) throw Error('来源骨架无效。');
    // Only insertion paths selected by the user are copied. A missing bone
    // elsewhere on the donor is not a prerequisite and must remain absent.
    const used = new Set<string>();
    const retainedBones = [...originals.values()].map(old => {
      const next = incoming.get(old.id);
      if (!next) return old;
      let parent = next.parentBoneId;
      const path: string[] = [];
      while (parent && !originals.has(parent)) {
        const ancestor = incoming.get(parent);
        if (!ancestor) throw Error('来源骨架无效。');
        path.push(parent); parent = ancestor.parentBoneId;
      }
      if (!path.some(id => selected.has(id))) return old;
      if (path.some(id => !selected.has(id)) || parent !== old.parentBoneId ||
        !equal({ ...old, parentBoneId: next.parentBoneId, restLocal: next.restLocal }, next))
        throw Error('所选关节必须补齐同一条原骨链上的依赖，且不能改变其他骨骼。');
      path.forEach(id => used.add(id));
      return next;
    });
    if (used.size !== selected.size) throw Error('所选关节没有连接原骨架或缺少链上的必要关节。');
    const bones = [...retainedBones, ...added];
    const oldRest = characterBoneWorldRestTransforms(owner), newRest = characterBoneWorldRestTransforms({ ...owner, bones });
    if (!oldRest || !newRest) throw Error('补件骨架无效。');
    for (const [id, a] of oldRest) {
      const b = newRest.get(id);
      if (!b || Object.keys(a).some(key => Math.abs(a[key as keyof typeof a] - b[key as keyof typeof b]) > 1e-6))
        throw Error('补关节会改变原骨骼或原画静止位置，请先校准来源。');
    }
    const retained = shot?.retainedBeyondDuration;
    if (retained?.motionKeys.some(key => key.layerId === layer.id && key.target.kind !== 'layer') ||
      retained?.timelineEvents.some(event => event.layerId === layer.id && isRigEvent(event)))
      throw Error('请先恢复镜头原时长，再补入含有保留尾部表演的关节。');
    // Reuse native suspension/recovery for changed hierarchy, not the
    // additive-part shortcut (which assumes every original bone is unchanged).
    const rig: BorrowedRig = { sourceRootTransform: owner.sourceRootTransform, parts: owner.parts, bones, supplementVisibility: {} };
    AdaptivePartsCharacterSchema.parse({ ...owner, parts: rig.parts, bones: rig.bones });
    return rig;
  }
  const requested = new Set(input.rigSupplement.partIds);
  const hidden = new Set(input.rigSupplement.hidePartIds ?? []);
  const prior = new Set(owner.parts.map(part => part.partId));
  if (layer.shotMotion?.adaptiveBasis && (layer.shotMotion.adaptiveBasis.parts.length !== prior.size ||
      layer.shotMotion.adaptiveBasis.parts.some(part => !prior.has(part.target.partId))))
    throw new Error('当前冻结造型与原部件身份不同，请先恢复可核对的装配。');
  if (!requested.size || requested.size !== input.rigSupplement.partIds.length ||
    [...hidden].some(id => !prior.has(id) || characterBoneProtectedPartIds(owner).has(id) ||
      layer.characterPartOverrides?.[id]?.visible === true ||
      layer.shotMotion?.tracks.some(track => track.target.kind === 'character-part' && track.target.partId === id && track.property === 'appearance.visible') ||
      shot?.timelineEvents.some(event => {
        if (event.type !== 'character-action' || event.layerId !== layer.id) return false;
        const action = resolveCharacterActionForLayer(owner, event.actionId, layer.id);
        return action && 'kind' in action && action.tracks.some(track => track.partId === id && track.property === 'appearance.visible');
      })))
    throw new Error('请选择待补部件，原画仅能隐藏非表情、未明确显示的部件。');

  const mapped = borrowRig(project, owner, donor.id, undefined, requested);
  const additions = mapped.parts.filter((_, index) => requested.has(donor.parts[index]!.partId));
  if (additions.length !== requested.size || additions.some(part => prior.has(part.partId)))
    throw new Error('仅补充原角色缺少的部件；已有部件请使用换件。');
  const addedIds = new Set(additions.map(part => part.partId));
  const originalBones = new Map((owner.bones ?? []).map(bone => [bone.id, bone]));
  const donorBones = new Map((mapped.bones ?? []).map(bone => [bone.id, bone]));
  const addedBones = new Map<string, CharacterBone>();
  const collect = (id: string) => {
    const bone = donorBones.get(id);
    if (!bone) throw new Error('补件骨骼父级缺失。');
    const original = originalBones.get(id);
    if (original) {
      if (!equal(original.restLocal, bone.restLocal) || original.parentBoneId !== bone.parentBoneId ||
          (original.inheritRotation ?? true) !== (bone.inheritRotation ?? true))
        throw new Error('补件连接点与原角色不兼容，请先校准。');
      if (bone.parentBoneId) collect(bone.parentBoneId);
      return;
    }
    if (bone.parentBoneId === null) {
      // A native Part-only actor may gain its first root if the donor's
      // registration of that same original body Part is exact.
      const originalPart = owner.parts.find(part => part.partId === bone.partId);
      const donorPart = mapped.parts.find(part => part.partId === bone.partId);
      if (!originalBones.size && originalPart && donorPart &&
          equal(originalPart.restTransform, donorPart.restTransform)) {
        addedBones.set(id, bone);
        return;
      }
      throw new Error('补件无法连接原骨架，请先补齐根关节。');
    }
    if (bone.partId && !addedIds.has(bone.partId))
      throw new Error('补件依赖未选关节或无法连接原骨架，请补齐映射。');
    collect(bone.parentBoneId);
    addedBones.set(id, bone);
  };
  for (const part of additions) {
    const bound = [...donorBones.values()].find(bone => bone.partId === part.partId);
    if (!bound) throw new Error('补入部件没有正式骨骼绑定，请在来源先装配。');
    collect(bound.id);
  }

  const supplementVisibility = Object.fromEntries([...hidden].map(id => [id,
    layer.shotMotion?.adaptiveBasis?.parts.find(part => part.target.partId === id)?.visible ??
      owner.parts.find(part => part.partId === id)!.visible]));
  const rig: BorrowedRig = { sourceRootTransform: owner.sourceRootTransform, supplementVisibility,
    parts: [...owner.parts.map(part => hidden.has(part.partId) ? { ...part, visible: false } : part),
      ...additions.map((part, index) => ({ ...part, drawOrder: owner.parts.length + index }))],
    bones: [...(owner.bones ?? []), ...addedBones.values()] };
  // Prove the complete native rig before planning an edit.
  AdaptivePartsCharacterSchema.parse({ ...owner, parts: rig.parts, bones: rig.bones });
  return rig;
}

export function planRigAppearance(project: Project, input: CharacterAppearanceInput, now: () => Date, donorGeometry?: BorrowedRig): CharacterAppearancePlan {
  const character = project.characters.find(entry => entry.id === input.characterId);
  if (character?.mode !== 'adaptive-parts') throw new Error('仅骨骼分件角色支持此结构切换。');
  const scope = input.scope ?? { kind: 'project' as const };
  const toWhole = input.rigAppearance === 'whole';
  const toDonor = !!input.rigDonorId;
  if (toDonor && input.rigAppearance) throw new Error('请在借用骨骼、换成整图和恢复之间选择一项。');
  if (input.rigSupplement && donorGeometry) throw new Error('请先把获准补件装配到当前工程，再单独试装。');
  const donorRig = input.rigSupplement ? borrowSupplementRig(project, character, input)
    : input.rigDonorId ? borrowRig(project, character, input.rigDonorId, donorGeometry) : undefined;
  if (input.promote && scope.kind !== 'project') throw new Error('角色转正仅适用于整个工程。');
  if (Object.keys(input.legacyFaceChoices ?? {}).length) throw new Error('整图降级请使用新整图，旧脸部素材随原角色保留。');
  const summary: Summary = { pausedTracks: 0, pausedActions: 0, restoredTracks: 0, restoredActions: 0,
    pausedAttachments: 0, retainedAttachments: 0, mappedParts: 0, mappedBones: 0, conflicts: [] };
  let art: RiglessCharacterAppearance | undefined;
  if (toWhole) {
    const choice = input.choices[0];
    const asset = project.assets.find(entry => entry.id === choice?.assetId);
    if (input.choices.length !== 1 || choice?.slot.kind !== 'whole' || asset?.kind !== 'image' || !asset.sha256) {
      throw new Error('请选择一张已核验的完整图片。');
    }
    const viewport = adaptiveCharacterViewport(project, character);
    const old = character.riglessAppearance?.framing;
    art = { assetId: asset.id, framing: { width: old?.width ?? (viewport.width || asset.width),
      height: old?.height ?? (viewport.height || asset.height), scale: old?.scale ?? 1,
      offsetX: old?.offsetX ?? 0, offsetY: old?.offsetY ?? 0,
      ...(old?.fit ? { fit: old.fit } : {}), ...input.wholeAdjustment } };
  } else if (input.choices.length) throw new Error('恢复骨骼无需重新选择整图。');
  let shared = character;
  if (scope.kind === 'project' && !equal(character.riglessAppearance, art)) {
    shared = { ...character };
    if (art) shared.riglessAppearance = art;
    else delete shared.riglessAppearance;
  }
  if (scope.kind === 'project' && !toWhole && !equal(character.borrowedRig, donorRig)) {
    shared = { ...shared };
    if (donorRig) shared.borrowedRig = donorRig;
    else delete shared.borrowedRig;
  }
  if (scope.kind === 'project' && input.promote && shared.appearanceStatus === 'placeholder') {
    shared = { ...shared }; delete shared.appearanceStatus;
  }
  const shotIds: string[] = [], layerIds: string[] = [];
  let matched = false, templateCount = 0, overriddenLayers = 0;
  const update = <T extends Content>(content: T, shotId?: string): T => {
    if (scope.kind !== 'project' && scope.shotId !== shotId) return content;
    let events = [...content.timelineEvents];
    const swapped = new Set<string>(), becomingRig = new Set<string>();
    const pausedActionIds = new Set<string>();
    const recoveredParts = new Map<string, Map<string, string>>();
    const originalRigs = new Map<string, AdaptivePartsCharacter>();
    const nextRigs = new Map<string, AdaptivePartsCharacter>();
    let changed = false;
    let layers = content.layers.map(layer => {
      if (layer.source.kind !== 'character' || layer.source.characterId !== character.id ||
          scope.kind === 'instance' && layer.id !== scope.layerId) return layer;
      matched = true;
      const originalArt = activeRiglessAppearance(character, layer);
      const originalGeometry = effectiveRigGeometry(character, layer);
      const originalRig = resolveEffectiveRig(character, layer);
      originalRigs.set(layer.id, originalRig);
      const privateGeometry = layer.characterAppearance?.rigless !== undefined || layer.characterAppearance?.rig !== undefined;
      if (layer.locked || scope.kind === 'project' && privateGeometry) {
        if (shotId) overriddenLayers++;
        if (scope.kind === 'project') {
          // Each axis inherits independently. Pin only what the new shared
          // definition would otherwise change on this protected occurrence.
          const pinArt = !equal(originalArt, activeRiglessAppearance(shared, layer));
          const pinRig = !equal(originalGeometry, effectiveRigGeometry(shared, layer));
          if (pinArt || pinRig) {
            changed = true;
            return { ...layer, characterAppearance: { ...layer.characterAppearance,
              ...(pinArt ? { rigless: originalArt ?? false } : {}),
              ...(pinRig ? { rig: originalGeometry ?? false } : {}),
            } };
          }
        }
        return layer;
      }
      const nextArt = art && { ...art, framing: { ...art.framing,
        ...(originalArt?.framing || {}), ...input.wholeAdjustment } };
      const nextGeometry = toWhole ? originalGeometry : donorRig;
      const geometryChanges = !equal(originalGeometry, nextGeometry);
      if (toWhole && originalArt && equal(originalArt, nextArt) ||
          !toWhole && !originalArt && !layer.parkedRigPerformance && !geometryChanges) return layer;
      let next: Layer = { ...layer };
      if (nextGeometry?.supplementVisibility && input.rigSupplement && !input.rigSupplement.jointIds) {
        const before = layer.shotMotion?.adaptiveBasis ?? captureCharacterPartAnimationBasis(project, originalRig, layer.id).adaptiveBasis;
        const targetRig = resolveEffectiveRig(character, { characterAppearance: { rig: nextGeometry } });
        const live = captureCharacterPartAnimationBasis(project, targetRig, layer.id).adaptiveBasis;
        const originals = new Map(before.parts.map(part => [part.target.partId, part]));
        next = { ...next, characterAppearance: { ...next.characterAppearance, rig: nextGeometry },
          shotMotion: { ...layer.shotMotion, tracks: layer.shotMotion?.tracks ?? [],
            adaptiveBasis: { ...before, parts: live.parts.map(part => {
              const id = part.target.partId;
              const previous = originals.get(id);
              return previous ? { ...previous, ...(Object.hasOwn(nextGeometry.supplementVisibility!, id) ? { visible: false } : {}) } : part;
            }) } } };
        changed = true;
        if (shotId) layerIds.push(layer.id);
        return next;
      }
      if ((toWhole || geometryChanges) && !originalArt) {
          if (originalGeometry?.supplementVisibility && !nextGeometry) {
            // Withdraw order keys belonging only to the temporary additions.
            // Order edits of original Parts remain active.
            const originalPartIds = new Set(character.parts.map(part => part.partId));
            const originalBoneIds = new Set(character.bones?.map(bone => bone.id) ?? []);
            const retained = content.retainedBeyondDuration;
            const canonicalBones = new Map((character.bones ?? []).map(bone => [bone.id, bone]));
            const reparentedJoint = originalRig.bones?.some(bone => canonicalBones.has(bone.id) && !equal(canonicalBones.get(bone.id), bone));
            if (reparentedJoint && (retained?.motionKeys.some(key => key.layerId === layer.id && key.target.kind !== 'layer') ||
              retained?.timelineEvents.some(event => event.layerId === layer.id && isRigEvent(event))))
              throw Error('请先恢复镜头原时长，再撤回含有保留尾部表演的补件。');
            // Parked timeline rows must not become dangling references on
            // re-extension. Ask the creator to restore the longer timeline
            // before withdrawing a supplement with authored tail content.
            if (retained?.timelineEvents.some(event => event.layerId === layer.id &&
              (event.type === 'character-part-order' || event.type === 'character-part-attachment') && !originalPartIds.has(event.partId)) ||
              retained?.motionKeys.some(entry => entry.layerId === layer.id &&
                (entry.target.kind === 'character-part' && !originalPartIds.has(entry.target.partId) ||
                 entry.target.kind === 'character-bone' && !originalBoneIds.has(entry.target.boneId))) ||
              retained?.parentKeys?.some(({ key }) => key.parentLayerId === layer.id &&
                key.parentAttachment?.target.kind === 'character-part' && !originalPartIds.has(key.parentAttachment.target.partId))) {
              throw Error('请先恢复镜头原时长，再撤回含有保留尾部表演的补件。');
            }
            events = events.filter(event => event.type !== 'character-part-order' || event.layerId !== layer.id ||
              originalPartIds.has(event.partId));
            if (next.shotMotion?.adaptiveBasis) {
              const prior = originalGeometry.supplementVisibility;
              next.shotMotion = { ...next.shotMotion, adaptiveBasis: { ...next.shotMotion.adaptiveBasis,
                parts: next.shotMotion.adaptiveBasis.parts.map(part => Object.hasOwn(prior, part.target.partId)
                  ? { ...part, visible: prior[part.target.partId]! } : part) } };
            }
          }
          const relevant = events.filter((event): event is RigEvent => event.layerId === layer.id && isRigEvent(event));
          const paused = new Set(relevant.map(({ id }) => id));
          const suspended = suspendRig(originalRig, next, relevant, summary);
          events = events.filter(event => !paused.has(event.id));
          relevant.forEach(event => { if (event.type === 'character-action') pausedActionIds.add(event.id); });
          swapped.add(layer.id);
          next = suspended;
      }
      if (!toWhole) {
        const targetRig = resolveEffectiveRig(character, { characterAppearance: { rig: nextGeometry ?? false } });
        nextRigs.set(layer.id, targetRig);
        const parts = new Map<string, string>();
        const unresolved: ParkedRigPerformance[] = [];
        for (const record of [next.parkedRigPerformance, ...(next.parkedRigBacklog ?? [])]) {
          if (!record) continue;
          const resolved = new Map<string, string>();
          next = recoverRig(project, targetRig, { ...next, parkedRigPerformance: record }, content, events, summary, input.recoveryMapping, resolved, Boolean(input.rigSupplement?.jointIds || originalGeometry?.supplementVisibility && !nextGeometry));
          for (const [oldId, newId] of resolved) if (!parts.has(oldId)) parts.set(oldId, newId);
          if (next.parkedRigPerformance) unresolved.push(next.parkedRigPerformance);
        }
        delete next.parkedRigPerformance;
        delete next.parkedRigBacklog;
        if (unresolved[0]) next.parkedRigPerformance = unresolved[0];
        if (unresolved.length > 1) next.parkedRigBacklog = unresolved.slice(1);
        if (input.rigSupplement?.jointIds && !next.shotMotion?.adaptiveBasis) {
          // Activate the native Part/Bone evaluation on this occurrence even
          // if its former incomplete rig had never entered bone authoring.
          next.shotMotion = { ...next.shotMotion, tracks: next.shotMotion?.tracks ?? [],
            adaptiveBasis: captureCharacterPartAnimationBasis(project, targetRig, layer.id).adaptiveBasis };
        }
        recoveredParts.set(layer.id, parts);
        becomingRig.add(layer.id);
      }
      if (scope.kind !== 'project') {
        const appearance = { ...next.characterAppearance };
        if (!toWhole) {
          if (nextGeometry) appearance.rig = nextGeometry;
          else if (shared.borrowedRig) appearance.rig = false;
          else delete appearance.rig;
        }
        if (nextArt) appearance.rigless = nextArt;
        else if (shared.riglessAppearance) appearance.rigless = false;
        else delete appearance.rigless;
        if (Object.keys(appearance).length) next.characterAppearance = appearance;
        else delete next.characterAppearance;
      }
      if (equal(next, layer) && equal(originalArt, nextArt) && !geometryChanges) return layer;
      changed = true;
      if (shotId) layerIds.push(layer.id);
      return next;
    });
    const activeEvents = new Set(events.map(event => event.id));

    if (swapped.size || becomingRig.size) layers = layers.map(layer => {
      const parked = [...(layer.parkedRigParents ?? [])];
      const kept: typeof parked = [];
      const next = { ...layer };
      let edited = false;
      const protect = (binding: Pick<Layer, 'parentLayerId' | 'parentAttachment' | 'parentSpaceOffset'>, timeMs?: number) => {
        if (!binding.parentLayerId || !swapped.has(binding.parentLayerId) ||
            binding.parentAttachment?.target.kind !== 'character-part') return binding;
        const attachment = binding.parentAttachment;
        const oldRig = originalRigs.get(binding.parentLayerId) ?? character;
        const originalSemantics = semantics(oldRig), originalRest = captureRest(oldRig).partRest;
        const fallbackOffset = binding.parentSpaceOffset
          ? multiplyAffineMatrices(attachment.ownerLocalFallback, binding.parentSpaceOffset) : attachment.ownerLocalFallback;
        if (!parked.some(entry => entry.parentId === binding.parentLayerId && entry.timeMs === timeMs &&
          equal(entry.attachment, attachment) && equal(entry.originalOffset, binding.parentSpaceOffset))) {
          parked.unshift({ parentId: binding.parentLayerId, attachment, fallbackOffset,
            targetSemantic: originalSemantics[binding.parentAttachment.target.partId],
            targetRest: originalRest[binding.parentAttachment.target.partId],
            ...(timeMs !== undefined ? { timeMs } : {}),
            ...(binding.parentSpaceOffset ? { originalOffset: binding.parentSpaceOffset } : {}) });
        }
        edited = true; summary.pausedAttachments++;
        return { ...binding, parentAttachment: undefined, parentSpaceOffset: fallbackOffset };
      };
      const base = protect(layer);
      next.parentAttachment = base.parentAttachment;
      next.parentSpaceOffset = base.parentSpaceOffset;
      next.parentKeys = layer.parentKeys?.map(key => key.parentLayerId ? {
        ...key, ...protect({ ...key, parentLayerId: key.parentLayerId }, key.timeMs),
      } : key);
      for (const entry of parked) {
        if (!becomingRig.has(entry.parentId)) { kept.push(entry); continue; }
        const where = entry.timeMs === undefined ? next : next.parentKeys?.find(key => key.timeMs === entry.timeMs);
        const originalTarget = entry.attachment.target;
        const owner = content.layers.find(layer => layer.id === entry.parentId);
        const oldRecord = [owner?.parkedRigPerformance, ...(owner?.parkedRigBacklog ?? [])]
          .find(record => originalTarget.kind === 'character-part' && record?.partRest[originalTarget.partId]);
        const oldId = originalTarget.kind === 'character-part' ? originalTarget.partId : undefined;
        const expectedSemantic = entry.targetSemantic ?? (oldId ? oldRecord?.partSemantics[oldId] : undefined);
        const expectedRest = entry.targetRest ?? (oldId ? oldRecord?.partRest[oldId] : undefined);
        const newRig = nextRigs.get(entry.parentId) ?? character;
        const originalSemantics = semantics(newRig), originalRest = captureRest(newRig).partRest;
        const explicit = oldId ? input.recoveryMapping?.parts?.[oldId] : undefined;
        const compatible = Object.keys(originalSemantics).filter(id => expectedRest !== undefined &&
          originalRest[id] === expectedRest && (explicit ? id === explicit : originalSemantics[id] === expectedSemantic));
        const mapped = oldId ? recoveredParts.get(entry.parentId)?.get(oldId) : undefined;
        const partId = mapped && compatible.includes(mapped) ? mapped :
          oldId && compatible.includes(oldId) ? oldId : compatible.length === 1 ? compatible[0] : undefined;
        const target = partId ? { kind: 'character-part' as const, partId } : undefined;
        if (!where || where.parentLayerId !== entry.parentId || where.parentAttachment ||
            !equal(where.parentSpaceOffset, entry.fallbackOffset) || !target) {
          kept.push(entry); summary.retainedAttachments++;
          summary.conflicts.push(`${layer.name}：旧部件挂接的参照已改变，仍保留待恢复。`);
          continue;
        }
        if (entry.timeMs === undefined) {
          next.parentAttachment = { ...entry.attachment, target }; next.parentSpaceOffset = entry.originalOffset;
        } else next.parentKeys = next.parentKeys?.map(key => key.timeMs === entry.timeMs ? {
          ...key, parentAttachment: { ...entry.attachment, target }, parentSpaceOffset: entry.originalOffset,
        } : key);
        edited = true;
      }
      if (kept.length) next.parkedRigParents = kept;
      else delete next.parkedRigParents;
      if (next.animationTimeLink && pausedActionIds.has(next.animationTimeLink.eventId)) {
        next.parkedRigActionLink = next.animationTimeLink;
        delete next.animationTimeLink;
        edited = true; summary.pausedAttachments++;
      } else if (!next.animationTimeLink && next.parkedRigActionLink &&
          becomingRig.has(next.parkedRigActionLink.sourceLayerId) && activeEvents.has(next.parkedRigActionLink.eventId)) {
        next.animationTimeLink = next.parkedRigActionLink;
        delete next.parkedRigActionLink;
        edited = true;
      }
      if (edited && shotId && !layerIds.includes(layer.id)) layerIds.push(layer.id);
      return edited ? next : layer;
    });
    return changed ? { ...content, layers, timelineEvents: events } : content;
  };
  const shots = project.shots.map(shot => {
    const count = layerIds.length;
    const next = update(shot, shot.id);
    if (layerIds.length !== count) shotIds.push(shot.id);
    return next;
  });
  const shotTemplates = project.shotTemplates?.map(template => {
    const snapshot = update(template.snapshot);
    if (snapshot === template.snapshot) return template;
    templateCount++;
    return { ...template, snapshot };
  });
  if (scope.kind !== 'project' && !matched) throw new Error('找不到所选镜头中的角色出场。');
  const next = shared !== character || shots.some((shot, index) => shot !== project.shots[index]) || templateCount ? ProjectSchema.parse({
    ...project, characters: project.characters.map(entry => entry === character ? shared : entry),
    shots, ...(shotTemplates ? { shotTemplates } : {}), updatedAt: now().toISOString(),
  }) : project;
  return { project: next, shotIds, layerIds, affectedLayers: layerIds.length,
    templateCount, overriddenLayers, retainedFrozenLayers: 0, legacyFaces: [], performance: summary };
}
