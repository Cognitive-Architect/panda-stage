import { multiplyAffineMatrices } from '../../shared/affine-matrix';
import { resolveCharacterPartVisualSource, type AdaptivePartsCharacter, type RiglessCharacterAppearance } from '../models/character';
import { animationTargetIdentity } from '../models/animationCore';
import type { Layer, ParkedRigPerformance } from '../models/layer';
import { ProjectSchema, type Project } from '../models/project';
import type { Shot } from '../models/shot';
import { captureCharacterPartAnimationBasis, resolveCharacterActionForLayer } from '../character-part-animation';
import type { TimelineEvent } from '../models/timeline-event';
import { activeRiglessAppearance } from '../selectors/layerCharacterAppearance';
import { adaptiveCharacterViewport } from '../selectors/visualParts';
import type { CharacterAppearanceInput, CharacterAppearancePlan } from './CharacterAppearanceService';

type Content = Pick<Shot, 'layers' | 'timelineEvents' | 'durationMs'>;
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
  if (!motion && !events.length && !layer.characterPartOverrides && !layer.characterBoneBasePose && !layer.endEffectorLocks) return layer;
  // An active rig edited while some older records are still parked is not
  // silently merged into those records on a second downgrade.
  if (archived) return layer;
  summary.pausedTracks += tracks.length;
  summary.pausedActions += events.filter(event => event.type === 'character-action').length;
  summary.pausedAttachments += events.filter(event => event.type === 'character-part-attachment').length;
  const parkedRigPerformance: ParkedRigPerformance = { events, partSemantics: semantics(character), boneParents: boneParents(character), ...captureRest(character),
    ...(motion ? { motion } : {}),
    ...(layer.characterPartOverrides ? { overrides: layer.characterPartOverrides } : {}),
    ...(layer.characterBoneBasePose ? { bonePose: layer.characterBoneBasePose } : {}),
    ...(layer.endEffectorLocks ? { locks: layer.endEffectorLocks } : {}),
  };
  const next = { ...layer, parkedRigPerformance };
  delete next.characterPartOverrides;
  delete next.characterBoneBasePose;
  delete next.endEffectorLocks;
  if (root.length) next.shotMotion = { tracks: root };
  else delete next.shotMotion;
  return next;
}

function recoverRig(project: Project, character: AdaptivePartsCharacter, layer: Layer, content: Content, timelineEvents: TimelineEvent[],
  summary: Summary, explicit: CharacterAppearanceInput['recoveryMapping'], resolvedParts: Map<string, string>): Layer {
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
    if ('kind' in action && action.tracks.some(track => !mappedPartTargets.has(track.partId))) return;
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
      return id ? [[id, { ...part, target: { ...part.target, partId: id } }] as const] : [];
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
  for (const [oldId, pose] of Object.entries(parked.bonePose ?? {})) {
    const id = boneMap.get(oldId);
    if (!id || next.characterBoneBasePose?.[id]) continue;
    next.characterBoneBasePose = { ...next.characterBoneBasePose, [id]: pose };
    const { [oldId]: applied, ...rest } = remaining.bonePose!;
    void applied; remaining.bonePose = rest;
  }
  if (remaining.bonePose && !Object.keys(remaining.bonePose).length) delete remaining.bonePose;
  if (parked.locks && !layer.endEffectorLocks && Object.keys(parked.boneParents).every(id => boneMap.get(id) === id)) {
    next.endEffectorLocks = parked.locks;
    delete remaining.locks;
  }
  if (remaining.events.length || remaining.motion || remaining.overrides || remaining.bonePose || remaining.locks) {
    next.parkedRigPerformance = remaining;
    summary.conflicts.push(`${layer.name}：部分旧表演与现有设置、目标或时长冲突，仍保留待恢复。`);
  } else delete next.parkedRigPerformance;
  return next;
}

export function planRigAppearance(project: Project, input: CharacterAppearanceInput, now: () => Date): CharacterAppearancePlan {
  const character = project.characters.find(entry => entry.id === input.characterId);
  if (character?.mode !== 'adaptive-parts') throw new Error('仅骨骼分件角色支持此结构切换。');
  const scope = input.scope ?? { kind: 'project' as const };
  const toWhole = input.rigAppearance === 'whole';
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
    let changed = false;
    let layers = content.layers.map(layer => {
      if (layer.source.kind !== 'character' || layer.source.characterId !== character.id ||
          scope.kind === 'instance' && layer.id !== scope.layerId) return layer;
      matched = true;
      const originalArt = activeRiglessAppearance(character, layer);
      if (layer.locked || scope.kind === 'project' && layer.characterAppearance?.rigless !== undefined) {
        if (shotId) overriddenLayers++;
        if (layer.locked && scope.kind === 'project' && layer.characterAppearance?.rigless === undefined &&
            !equal(originalArt, shared.riglessAppearance)) {
          changed = true;
          return { ...layer, characterAppearance: { ...layer.characterAppearance, rigless: originalArt ?? false } };
        }
        return layer;
      }
      const nextArt = art && { ...art, framing: { ...art.framing,
        ...(originalArt?.framing || {}), ...input.wholeAdjustment } };
      if (toWhole && originalArt && equal(originalArt, nextArt) ||
          !toWhole && !originalArt && !layer.parkedRigPerformance) return layer;
      let next: Layer = { ...layer };
      if (toWhole) {
        if (!originalArt) {
          const relevant = events.filter((event): event is RigEvent => event.layerId === layer.id && isRigEvent(event));
          const paused = new Set(relevant.map(({ id }) => id));
          const suspended = suspendRig(character, layer, relevant, summary);
          if (suspended === layer && layer.parkedRigPerformance &&
              (relevant.length || layer.shotMotion?.adaptiveBasis || layer.characterPartOverrides || layer.characterBoneBasePose)) {
            summary.conflicts.push(`${layer.name}：新旧骨骼表演冲突，保留当前出场。`);
            if (scope.kind === 'project') {
              changed = true;
              return { ...layer, characterAppearance: { ...layer.characterAppearance, rigless: false } };
            }
            return layer;
          }
          events = events.filter(event => !paused.has(event.id));
          relevant.forEach(event => { if (event.type === 'character-action') pausedActionIds.add(event.id); });
          swapped.add(layer.id);
          next = suspended;
        }
      } else {
        const parts = new Map<string, string>();
        next = recoverRig(project, character, next, content, events, summary, input.recoveryMapping, parts);
        recoveredParts.set(layer.id, parts);
        becomingRig.add(layer.id);
      }
      if (scope.kind !== 'project') {
        const appearance = { ...next.characterAppearance };
        if (nextArt) appearance.rigless = nextArt;
        else if (shared.riglessAppearance) appearance.rigless = false;
        else delete appearance.rigless;
        if (Object.keys(appearance).length) next.characterAppearance = appearance;
        else delete next.characterAppearance;
      }
      if (equal(next, layer) && equal(originalArt, nextArt)) return layer;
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
        const fallbackOffset = binding.parentSpaceOffset
          ? multiplyAffineMatrices(attachment.ownerLocalFallback, binding.parentSpaceOffset) : attachment.ownerLocalFallback;
        if (!parked.some(entry => entry.parentId === binding.parentLayerId && entry.timeMs === timeMs)) {
          parked.push({ parentId: binding.parentLayerId, attachment, fallbackOffset,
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
        const target = originalTarget.kind === 'character-part' ? {
          ...originalTarget, partId: recoveredParts.get(entry.parentId)?.get(originalTarget.partId) ?? originalTarget.partId,
        } : originalTarget;
        if (!where || where.parentLayerId !== entry.parentId || where.parentAttachment ||
            !equal(where.parentSpaceOffset, entry.fallbackOffset) || target.kind !== 'character-part' ||
            !character.parts.some(part => part.partId === target.partId)) {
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
    const next = update(shot, shot.id);
    if (next !== shot) shotIds.push(shot.id);
    return next;
  });
  const shotTemplates = project.shotTemplates?.map(template => {
    const snapshot = update(template.snapshot);
    if (snapshot === template.snapshot) return template;
    templateCount++;
    return { ...template, snapshot };
  });
  if (scope.kind !== 'project' && !matched) throw new Error('找不到所选镜头中的角色出场。');
  const next = shared !== character || shotIds.length || templateCount ? ProjectSchema.parse({
    ...project, characters: project.characters.map(entry => entry === character ? shared : entry),
    shots, ...(shotTemplates ? { shotTemplates } : {}), updatedAt: now().toISOString(),
  }) : project;
  return { project: next, shotIds, layerIds, affectedLayers: layerIds.length,
    templateCount, overriddenLayers, retainedFrozenLayers: 0, legacyFaces: [], performance: summary };
}
