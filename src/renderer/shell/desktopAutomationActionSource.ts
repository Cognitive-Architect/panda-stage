import { retimeCharacterActionShotGroup } from '../../domain/services/CharacterActionShotGroupService';
import type { Project } from '../../domain';
import { characterMotionValues } from '../../domain/services/CharacterMotionService';
import { deleteCharacterActionEvent, saveLayeredCharacterAction, upsertCharacterActionEvent } from '../../domain/services/CharacterActionEventService';
import { characterActionSourceExtentMs, characterActionSourceKeyFrameTimes, resolveCharacterActionSourceMapping, resolveShotTimeForCharacterActionSource } from '../../domain/character-action-source-time';
import {
  applyCharacterActionEventSourceMapping, duplicateCharacterActionForInstance,
  resetCharacterActionEventSourceMapping, revertCharacterActionForInstance,
  characterActionInstanceTargetKeyValues, resolveCharacterActionInstanceEditForInput, writeCharacterActionInstanceValues,
  deleteCharacterActionInstanceKeyAtSourceFrame, setCharacterActionInstanceKeyEasingAtSourceFrame,
  retimeCharacterActionInstanceSourceKeys, retimeCharacterActionInstanceSourceGroup, pasteCharacterActionInstancePose, refineCharacterActionInstanceSourceAmplitude, planCharacterActionRootBorrow,
} from '../../domain/services/CharacterActionCopyService';
import type { DesktopAutomationRendererRequest } from '../../shared/desktop-automation-api';

type Write = Extract<DesktopAutomationRendererRequest['command'], { name: 'action.source.edit' }>;
type Address = Pick<Write, 'shotId' | 'layerId' | 'eventId'>;

export function applyDesktopAction(project: Project, command: Extract<DesktopAutomationRendererRequest['command'], { name: 'action.edit' }>) {
  const { shotId, layerId, edit } = command;
  const layer = project.shots.find(item => item.id === shotId)?.layers.find(item => item.id === layerId);
  if (layer?.source.kind !== 'character') throw new Error('Select a character layer.');
  const { characterId } = layer.source;
  if (edit.kind === 'capture') {
    const next = saveLayeredCharacterAction(project, shotId, layerId, edit);
    const action = next.characters.find(item => item.id === characterId)?.actions?.at(-1);
    if (!action || !('kind' in action) || edit.partIds.some(id => !action.tracks.some(track => track.partId === id))) {
      throw new Error('Choose only eligible parts with authored tracks.');
    }
    return { project: next, value: { characterId, actionId: action.id } };
  }
  if (edit.kind === 'remove') return { project: deleteCharacterActionEvent(project, shotId, layerId, edit.eventId),
    value: { characterId, eventId: edit.eventId } };
  const next = upsertCharacterActionEvent(project, shotId, layerId, edit);
  const eventId = edit.eventId ?? next.shots.find(item => item.id === shotId)?.timelineEvents.at(-1)?.id;
  if (edit.playbackRate === undefined) return { project: next, value: { characterId, actionId: edit.actionId, eventId } };
  if (!eventId) throw new Error('The placed Character action is missing its event ID.');
  const address = { shotId, layerId, eventId };
  const withRate = applyCharacterActionEventSourceMapping(next, { ...address, expectedActionId: edit.actionId }, {
    playbackRate: edit.playbackRate,
  });
  const source = readDesktopActionSource(withRate, address).source?.effective;
  if (!source?.supported) throw new Error('The selected Character action has no supported source timing for this rate.');
  return { project: withRate, value: { characterId, actionId: edit.actionId, eventId, source } };
}

function sourceAt(project: Project, address: Address) {
  const shot = project.shots.find(shot => shot.id === address.shotId);
  const layer = shot?.layers.find(layer => layer.id === address.layerId);
  const event = shot?.timelineEvents.find(event => event.id === address.eventId && event.layerId === address.layerId);
  if (!event || event.type !== 'character-action' || layer?.source.kind !== 'character') {
    throw new Error('Choose the exact Character action event on this Shot and layer.');
  }
  const characterId = layer.source.characterId;
  const character = project.characters.find(value => value.id === characterId);
  if (character?.mode !== 'adaptive-parts') throw new Error('This source clock is available for adaptive-parts Characters only.');
  const action = character.actions?.find(value => value.id === event.actionId);
  if (!action) throw new Error('The referenced action is missing from this Character.');
  return { event, action, layer, characterId };
}

export function readDesktopActionSource(project: Project, address: Address) {
  const { event, action, layer, characterId } = sourceAt(project, address);
  const layered = 'kind' in action;
  return {
    ...address, characterId, action: { id: action.id, name: action.name, kind: layered ? action.kind : 'baked',
      ...(layered ? { instanceScope: action.instanceScope ?? null, originActionId: action.originActionId ?? null } : {}),
    },
    shotRange: { startMs: event.startMs, endMs: event.endMs },
    editable: !layer.locked && layered && (!action.instanceScope || action.instanceScope.layerId === layer.id),
    blend: layered ? { weight: event.weight ?? 1, priority: event.priority ?? 0, blendMode: event.blendMode ?? 'override',
      mask: event.mask ?? null, referenceTimeMs: event.referenceTimeMs ?? null,
      fadeInMs: event.fadeInMs ?? 0, fadeOutMs: event.fadeOutMs ?? 0,
      fadeInCurve: event.fadeInCurve ?? null, fadeOutCurve: event.fadeOutCurve ?? null } : null,
    source: layered ? {
      tracks: action.tracks,
      boneTracks: action.boneTracks ?? [],
      extentMs: characterActionSourceExtentMs(action),
      authored: { sourceStartMs: event.sourceStartMs ?? null, sourceEndMs: event.sourceEndMs ?? null,
        playbackRate: event.playbackRate ?? null, loop: event.loop ?? null, reverse: event.reverse ?? false,
        loopCount: event.loopCount ?? null, sourceEndBehavior: event.sourceEndBehavior ?? 'hold' },
      effective: resolveCharacterActionSourceMapping(event, action),
    } : null,
  };
}

export function applyDesktopActionSource(project: Project, command: Write) {
  const { shotId, layerId, eventId, expectedActionId, edit } = command;
  const address = { shotId, layerId, eventId };
  if (sourceAt(project, address).action.id !== expectedActionId) throw new Error('The action reference changed. Query action-source again.');
  let updated: Project;
  let rootBorrow: ReturnType<typeof planCharacterActionRootBorrow>['receipt'] | undefined;
  switch (edit.kind) {
    case 'mapping.set':
      updated = applyCharacterActionEventSourceMapping(project, { ...address, expectedActionId }, edit);
      break;
    case 'mapping.reset':
      updated = resetCharacterActionEventSourceMapping(project, { ...address, expectedActionId });
      break;
    case 'instance.copy':
      updated = duplicateCharacterActionForInstance(project, address).project;
      break;
    case 'instance.restore':
      updated = revertCharacterActionForInstance(project, address);
      break;
    case 'keys.borrow-root-translation': {
      const { event } = sourceAt(project, address);
      const context = resolveCharacterActionInstanceEditForInput(project, { shotId, layerId, timeMs: event.startMs,
        actionEdit: { actionId: expectedActionId, eventId, sourceTimeMs: 0, localTimeMs: 0 } });
      if (!context) throw Error('请选择独立动作副本。');
      const plan = planCharacterActionRootBorrow(project, context, edit);
      updated = plan.project; rootBorrow = plan.receipt;
      break;
    }
    case 'keys.refine-amplitude': {
      const { event } = sourceAt(project, address);
      const sourceTimeMs = edit.entries[0]!.expectedKeys[0]!.timeMs;
      const context = resolveCharacterActionInstanceEditForInput(project, {
        shotId, layerId, timeMs: event.startMs,
        actionEdit: { actionId: expectedActionId, eventId, sourceTimeMs, localTimeMs: sourceTimeMs },
      });
      if (!context) throw Error('请选择独立动作副本。');
      updated = refineCharacterActionInstanceSourceAmplitude(project, context, edit.entries);
      break;
    }
    case 'keys.group-move-shot':
    case 'keys.group-move': {
      const { event, layer } = sourceAt(project, address);
      const sourceTimeMs = edit.targets[0]!.sourceTimesMs[0]!;
      const context = resolveCharacterActionInstanceEditForInput(project, {
        shotId, layerId, timeMs: event.startMs,
        actionEdit: { actionId: expectedActionId, eventId, sourceTimeMs, localTimeMs: sourceTimeMs },
      });
      if (!context || layer.locked) throw new Error('Choose an unlocked instance copy for grouped source key edits.');
      const targets = edit.targets.map(row => ({
        target: row.boneId ? { boneId: row.boneId } : row.partId!, sourceTimesMs: row.sourceTimesMs, property: row.property,
      }));
      updated = edit.kind === 'keys.group-move-shot'
        ? retimeCharacterActionShotGroup(project, shotId, context, targets, edit.nodes, edit.deltaFrames, edit.occurrence)
        : retimeCharacterActionInstanceSourceGroup(project, context, targets, edit.deltaFrames);
      break;
    }
    case 'key.upsert':
    case 'key.copy':
    case 'key.delete':
    case 'key.easing':
    case 'keys.move': {
      const { event, layer, action } = sourceAt(project, address);
      const sourceTimeMs = edit.kind === 'keys.move' ? edit.sourceTimesMs[0]! : edit.sourceTimeMs;
      if (Boolean(edit.partId) === Boolean(edit.boneId)) throw new Error('Choose exactly one Part or Bone.');
      const target = edit.boneId ? { boneId: edit.boneId } : edit.partId!;
      const sourceMapping = 'kind' in action ? resolveCharacterActionSourceMapping(event, action) : undefined;
      const projected = edit.loopIndex !== undefined && sourceMapping?.supported
        ? resolveShotTimeForCharacterActionSource(event, sourceMapping.mapping, sourceTimeMs, edit.loopIndex) : undefined;
      if (edit.loopIndex !== undefined && (!projected || (edit.kind === 'keys.move' && sourceMapping?.supported &&
          edit.sourceTimesMs.some(time => !resolveShotTimeForCharacterActionSource(event, sourceMapping.mapping, time, edit.loopIndex)))))
        throw new Error('A selected source frame is outside the specified loop.');
      const context = resolveCharacterActionInstanceEditForInput(project, {
        shotId, layerId, timeMs: projected ? Math.min(projected.shotTimeMs, event.endMs - 1) : event.startMs,
        actionEdit: { actionId: expectedActionId, eventId, sourceTimeMs, localTimeMs: sourceTimeMs, loopIndex: edit.loopIndex },
      });
      if (!context || layer.locked) throw new Error('Choose an unlocked instance copy for source key edits.');
      if (edit.kind === 'key.copy') {
        if (!context.mapping) throw new Error('Check source mapping before copying a key.');
        const times = characterActionSourceKeyFrameTimes(context.action, target, context.mapping);
        if (!times.includes(edit.fromSourceTimeMs)) throw new Error('Select an authored source key.');
        if (context.sourceFrameTimeMs !== sourceTimeMs) throw new Error('Choose a source frame on the frame grid.');
        if (edit.conflictPolicy !== 'replace' && times.includes(sourceTimeMs)) {
          throw new Error('Destination already has a source key.');
        }
        if (typeof target !== 'string') {
          updated = writeCharacterActionInstanceValues(project, context, target,
            characterActionInstanceTargetKeyValues(context, target, edit.fromSourceTimeMs));
          break;
        }
        const pose = characterMotionValues(project, { shotId, layerId, partId: target, timeMs: event.startMs,
          autoKey: true, actionEdit: { actionId: expectedActionId, eventId,
            sourceTimeMs: edit.fromSourceTimeMs, localTimeMs: edit.fromSourceTimeMs } });
        updated = pasteCharacterActionInstancePose(project, context, target, pose);
      } else if (edit.kind === 'keys.move') updated = retimeCharacterActionInstanceSourceKeys(
        project, context, target, edit.sourceTimesMs, edit.deltaFrames);
      else if (edit.kind === 'key.delete') updated = deleteCharacterActionInstanceKeyAtSourceFrame(project, context, target, sourceTimeMs);
      else if (edit.kind === 'key.easing') updated = setCharacterActionInstanceKeyEasingAtSourceFrame(
        project, context, target, sourceTimeMs, edit.easing);
      else updated = writeCharacterActionInstanceValues(project, context, target, edit.values);
      break;
    }
  }
  return { project: 'preview' in edit && edit.preview ? project : updated, value: { editKind: edit.kind, ...readDesktopActionSource(updated, address),
    ...((edit.kind === 'keys.refine-amplitude' || edit.kind === 'keys.group-move-shot' || edit.kind === 'keys.group-move') && { preview: !!edit.preview }),
    ...(edit.kind === 'keys.borrow-root-translation' && { preview: !!edit.preview, rootBorrow }),
    ...(edit.kind === 'keys.group-move-shot' && { clock: 'shot-local', ...(edit.occurrence && { occurrence: edit.occurrence }) }) } };
}
