import type { Project } from '../../domain';
import { characterActionSourceExtentMs, resolveCharacterActionSourceMapping } from '../../domain/character-action-source-time';
import {
  applyCharacterActionEventSourceMapping, duplicateCharacterActionForInstance,
  resetCharacterActionEventSourceMapping, revertCharacterActionForInstance,
} from '../../domain/services/CharacterActionCopyService';
import type { DesktopAutomationRendererRequest } from '../../shared/desktop-automation-api';

type Write = Extract<DesktopAutomationRendererRequest['command'], { name: 'action.source.edit' }>;
type Address = Pick<Write, 'shotId' | 'layerId' | 'eventId'>;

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
    source: layered ? {
      extentMs: characterActionSourceExtentMs(action),
      authored: { sourceStartMs: event.sourceStartMs ?? null, sourceEndMs: event.sourceEndMs ?? null,
        playbackRate: event.playbackRate ?? null, loop: event.loop ?? null },
      effective: resolveCharacterActionSourceMapping(event, action),
    } : null,
  };
}

export function applyDesktopActionSource(project: Project, command: Write) {
  const { shotId, layerId, eventId, expectedActionId, edit } = command;
  const address = { shotId, layerId, eventId };
  if (sourceAt(project, address).action.id !== expectedActionId) throw new Error('The action reference changed. Query action-source again.');
  let updated: Project;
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
  }
  return { project: updated, value: { editKind: edit.kind, ...readDesktopActionSource(updated, address) } };
}
