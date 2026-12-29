import type { CrowdGuestEdit } from '../models/crowdReaction';
import { ProjectSchema, type Project } from '../models/project';
import { resolveLayerCharacter } from '../selectors/layerCharacterAppearance';
import { duplicateCharacterActionForInstance } from '../services/CharacterActionCopyService';
import { assertCharacterAppearanceConfirmed, planCharacterAppearance } from '../services/CharacterAppearanceService';
import { DialogueService } from '../services/DialogueService';
import { setManualMouthPose } from '../services/mouthPoses';
import { assertRecolorSource } from '../services/PartSourceEvidenceService';
import { CharacterPartInstanceService } from '../services/CharacterPartInstanceService';
import { multiplyAffineMatrices } from '../../shared/affine-matrix';
import { upsertExpressionEventAtTime } from '../services/ExpressionEventService';

/** Keep the source actor and shared actions. Each optional change belongs to one occurrence. */
export function planCrowdGuest(project: Project, shotId: string, timeMs: number, edit: CrowdGuestEdit) {
  const layerId = edit.layerId;
  const shot = project.shots.find(row => row.id === shotId)!;
  const actor = shot.layers.find(row => row.id === layerId);
  if (!actor || actor.locked || actor.source.kind !== 'character') throw Error('请选未锁定的角色。');
  const characterId = actor.source.characterId;
  let next = project;
  if (edit.parts?.length) {
    if (new Set(edit.parts.map(row => row.partId)).size !== edit.parts.length) throw Error('一个部位请只选一种造型。');
    const service = new CharacterPartInstanceService();
    for (const row of edit.parts) {
      const image = next.assets.find(asset => asset.id === row.assetId);
      if (image?.kind !== 'image') throw Error('请选择已有的部件图。');
      assertRecolorSource(next, image);
      if (row.fit) {
        if (!image.sha256) throw Error('请重新导入有原图指纹的部件。');
        next = service.replace(next, { shotId, layerId, partId: row.partId, originalVisibleBounds: row.fit.before,
          visibleBounds: row.fit.after, sizeMode: 'fit', source: { kind: 'image', assetId: image.id, imageMapping: {
            sourceWidth: image.width, sourceHeight: image.height, exportScale: 1,
            crop: { x: 0, y: 0, width: image.width, height: image.height },
          } } });
      }
    }
    const compatible = edit.parts.filter(row => !row.fit);
    if (compatible.length) {
      const swap = planCharacterAppearance(next, { characterId, scope: { kind: 'instance', layerId, shotId },
        choices: compatible.map(row => ({ slot: { kind: 'part', partId: row.partId }, assetId: row.assetId })) });
      if (swap.skippedLayers?.length) throw Error(swap.skippedLayers[0]!.reason);
      assertCharacterAppearanceConfirmed(swap);
      next = swap.project;
    }
  }
  let dialogueId: string | undefined, audioClipId: string | null | undefined;
  if (edit.line) {
    const result = new DialogueService().createManyTimed(next, { shotId, lines: [
      { ...edit.line, characterId, speakerLayerId: layerId },
    ] });
    next = result.project;
    dialogueId = result.dialogueIds[0];
    audioClipId = result.audioClipIds[0];
  }
  if (edit.mouth) next = setManualMouthPose(next, shotId, layerId, crypto.randomUUID(), { ...edit.mouth, dialogueId });
  if (edit.expressionId) {
    if (shot.timelineEvents.some(row => row.layerId === layerId && row.type === 'expression' && row.startMs === timeMs))
      throw Error('此格已有表情，请先核对原来的表演。');
    next = upsertExpressionEventAtTime(next, shotId, layerId, edit.expressionId, timeMs, undefined, 'frame');
  }
  if (edit.actionEventId) next = duplicateCharacterActionForInstance(next,
    { shotId, layerId, eventId: edit.actionEventId }).project;
  let registeredId: string | undefined;
  if (edit.registerAs) {
    if (next.characters.some(row => row.name === edit.registerAs)) throw Error('已有同名角色，请换一个登记名。');
    const layer = next.shots.find(row => row.id === shotId)!.layers.find(row => row.id === layerId)!;
    const resolved = resolveLayerCharacter(next, layer);
    if (!resolved) throw Error('找不到可登记的造型。');
    registeredId = crypto.randomUUID();
    const voice = next.voiceProfiles.find(row => row.id === resolved.defaultVoiceProfileId);
    if (!voice) throw Error('找不到原角色的语音设置。');
    const profile = { ...voice, id: crypto.randomUUID(), characterId: registeredId, name: edit.registerAs + ' 默认语音' };
    const registered = resolved.mode !== 'adaptive-parts' ? resolved : { ...resolved, parts: resolved.parts.map(part => {
      const visual = layer.characterPartOverrides?.[part.partId]?.visual;
      if (visual?.source.kind !== 'image') return part;
      const restTransform = multiplyAffineMatrices(part.restTransform, visual.alignment);
      return { ...part, assetId: visual.source.assetId, imageMapping: visual.source.imageMapping, visualSource: visual.source,
        restTransform, sourceRestTransform: restTransform, staticAdjustment: undefined };
    }) };
    const saved = { ...registered, id: registeredId, name: edit.registerAs, defaultVoiceProfileId: profile.id,
      actions: resolved.actions?.filter(action => !('instanceScope' in action && action.instanceScope)) };
    next = ProjectSchema.parse({ ...next, characters: [...next.characters, saved], voiceProfiles: [...next.voiceProfiles, profile] });
  }
  return { project: next, receipt: { kind: 'guest' as const, layerId, characterId, timeMs, dialogueId, audioClipId,
    registeredId, partIds: edit.parts?.map(row => row.partId) ?? [], voiced: !!audioClipId } };
}
