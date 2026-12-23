import type { ContactPass, LayerParentKey } from '../models/layer';
import { ProjectSchema, type Project } from '../models/project';
import { editorialClock, editorialSequence, editorialView } from '../selectors/editorialClock';
import { artworkReturnShotBlock } from './ShotArtworkReturnService';
import { saveEditorialSequence, sequencesReferencingShot } from './EditorialSequenceService';
import { ShotService } from './ShotService';
import { contactHandBones } from '../character-semantic-slots';
import { resolveEffectiveRig } from '../selectors/layerCharacterAppearance';
import { stableReceiptJson } from '../scene/stable-receipt-json';

/** Explicitly separate a repeated editorial appearance before editing its art.
 * The original source and all other sequence references remain untouched.
 * Full native duplicate remaps instance IDs; refuse metadata it cannot preserve. */
export function separateArtworkOccurrence(project: Project, sequenceId: string, occurrenceId: string): Project {
  const sequence = editorialSequence(project, sequenceId);
  const occurrence = sequence?.occurrences.find(row => row.id === occurrenceId);
  const source = occurrence && project.shots.find(row => row.id === occurrence.shotId);
  if (!sequence || !occurrence || !source) throw Error('找不到指定出场。');
  const take = project.shotTakes?.find(row => row.shotId === source.id);
  const reason = artworkReturnShotBlock(project, source);
  if (reason || take) throw Error(reason ?? '此处有独立演法，请在演法中分别检查。');
  if (sequencesReferencingShot(project, source.id).flatMap(row => row.occurrenceIds).length < 2)
    throw Error('此镜头无重复出场，可以直接选择源镜校准。');
  // Explicit subtitles use the unchanged work clock, not occurrence or shot IDs.
  if (occurrence.exchange?.gap || occurrence.rehearsalDraft || occurrence.selectionReasonTakeId ||
      sequence.reveals?.length || sequence.cameraBorrow || sequence.verticalCut || sequence.cameraCut ||
      sequence.audioMix?.mutedNativeClipIds?.length)
    throw Error('此序列含需重新确认的出场级绑定；未分离原出场。');
  if (source.layers.some(layer => layer.doorGrip))
    throw Error('此源镜含门把手握持回执；无法无损复制，原镜未改。');
  if (source.reviewMarks?.length || source.recurringRules?.length ||
      source.layers.some(layer => layer.creativeActionBindings?.length || layer.contactPasses?.some(pass =>
        pass.handoffLink || pass.handoffSource || pass.positions.some(track => track.keys.some(key =>
          key.before?.dialogueAnchorId || key.after?.dialogueAnchorId)))))
    throw Error('此源镜含独立动作或接触回执；无法无损复制，原镜未改。');
  const duplicated = new ShotService().duplicate(project, source.id);
  const copied = duplicated.shots.find(row => !project.shots.some(before => before.id === row.id))!;
  // Native duplicate may deliberately fall back to a shared action when a
  // private instance action cannot be copied. Do not disguise that as separation.
  const actions = (shot: typeof source) => [...shot.timelineEvents, ...(shot.retainedBeyondDuration?.timelineEvents ?? [])]
    .flatMap(event => event.type === 'character-action' ? [event.actionId] : []);
  if (stableReceiptJson(actions(copied)) !== stableReceiptJson(actions(source)))
    throw Error('此源镜含无法复制的私有动作；未分离原出场。');
  // Ordinary duplicate intentionally drops generated contact provenance.
  // Reattach only self-contained local receipts, using the same remapped
  // layer identities as the copied motion. Cross-shot links were refused.
  const layerIds = new Map(source.layers.map((layer, index) => [layer.id, copied.layers[index]!.id]));
  const id = (value: string) => {
    const mapped = layerIds.get(value);
    if (!mapped) throw Error('接触回执指向非本镜图层；未分离原出场。');
    return mapped;
  };
  const parent = (key: LayerParentKey | undefined) => key && ({ ...key,
    parentLayerId: key.parentLayerId === null ? null : id(key.parentLayerId) });
  const remapCatch = (pass: ContactPass) => {
    const timing = pass.catchTiming;
    if (!timing) throw Error('接住回执缺少生成依据；未分离原出场。');
    const oldProp = source.layers.find(layer => layer.id === pass.layerId);
    const newProp = copied.layers.find(layer => layer.id === id(pass.layerId));
    const oldMark = oldProp?.contactMarks?.find(mark => mark.id === timing.markId && mark.kind === 'grip');
    const newMark = newProp?.contactMarks?.find(mark => mark.id === timing.markId && mark.kind === 'grip');
    const oldReceiver = source.layers.find(layer => layer.id === timing.receiverId);
    const newReceiver = copied.layers.find(layer => layer.id === id(timing.receiverId));
    const oldCharacter = oldReceiver?.source.kind === 'character' ? oldReceiver.source.characterId : undefined;
    const character = project.characters.find(row => row.id === oldCharacter);
    if (oldProp?.source.kind !== 'asset' || newProp?.source.kind !== 'asset' ||
        oldProp.source.assetId !== timing.propAssetId || newProp.source.assetId !== timing.propAssetId ||
        !oldMark || !newMark || stableReceiptJson(oldMark) !== stableReceiptJson(newMark) ||
        oldMark.start.x !== timing.gripPoint.x || oldMark.start.y !== timing.gripPoint.y ||
        !oldReceiver || newReceiver?.source.kind !== 'character' || newReceiver.source.characterId !== oldCharacter ||
        character?.mode !== 'adaptive-parts')
      throw Error('接住回执的道具、握点或接手角色身份已改变；未分离原出场。');
    const oldHand = contactHandBones(resolveEffectiveRig(character, oldReceiver)).find(bone => bone.id === timing.handId);
    const newHand = contactHandBones(resolveEffectiveRig(character, newReceiver)).find(bone => bone.id === timing.handId);
    if (!oldHand || !newHand || stableReceiptJson(oldHand) !== stableReceiptJson(newHand))
      throw Error('接住回执的手部结构无法在独立出场中核实；未分离原出场。');
    const giverId = timing.flight.releaseFromActorId;
    const copiedGiverId = giverId && id(giverId);
    if (giverId) {
      const oldGiver = source.layers.find(layer => layer.id === giverId);
      const newGiver = copied.layers.find(layer => layer.id === copiedGiverId);
      if (oldGiver?.source.kind !== 'character' || newGiver?.source.kind !== 'character' ||
          oldGiver.source.characterId !== newGiver.source.characterId)
        throw Error('脱手角色身份无法在独立出场中核实；未分离原出场。');
    }
    return { ...timing, receiverId: newReceiver.id, flight: { ...timing.flight, releaseFromActorId: copiedGiverId } };
  };
  const remapPass = (pass: ContactPass): ContactPass => {
    if (pass.shotId !== source.id) throw Error('接触回执归属不一致；未分离原出场。');
    return { ...pass, shotId: copied.id, layerId: id(pass.layerId),
      parents: pass.parents.map(key => ({ ...key, before: parent(key.before), after: parent(key.after) })),
      locks: pass.locks.map(lock => ({ ...lock, layerId: id(lock.layerId) })),
      ...(pass.kind === 'catch' && { catchTiming: remapCatch(pass) }),
      ...(pass.seatTiming && { seatTiming: { ...pass.seatTiming, seatLayerId: id(pass.seatTiming.seatLayerId),
        limbs: pass.seatTiming.limbs?.map(limb => ({ ...limb, layerId: id(limb.layerId) })) } }),
      ...(pass.handoffTiming && { handoffTiming: { ...pass.handoffTiming,
        first: { ...pass.handoffTiming.first, actorId: id(pass.handoffTiming.first.actorId) },
        second: { ...pass.handoffTiming.second, actorId: id(pass.handoffTiming.second.actorId) },
      } }),
    };
  };
  const preserved = ProjectSchema.parse({ ...duplicated, shots: duplicated.shots.map(row => row.id !== copied.id ? row : {
    ...row, layers: row.layers.map((layer, index) => {
      const passes = source.layers[index]!.contactPasses;
      return passes?.length ? { ...layer, contactPasses: passes.map(remapPass) } : layer;
    }),
  }) });
  // This is not a recut: every timing field, including pre-existing
  // millisecond markers (which are not necessarily source-frame aligned),
  // remains byte-equivalent. Only the selected occurrence's shot ID changes.
  const result = saveEditorialSequence(preserved, { ...sequence,
    occurrences: sequence.occurrences.map(item => item.id !== occurrenceId ? item : { ...item, shotId: copied.id }),
  });
  const timing = (model: Project) => {
    const { spans, durationMs } = editorialClock(editorialView(model, sequenceId));
    return { durationMs, spans: spans.map(({ shot, occurrence, ...span }) => {
      void shot;
      return { ...span, occurrenceId: occurrence?.id };
    }) };
  };
  if (stableReceiptJson(timing(result)) !== stableReceiptJson(timing(project)))
    throw Error('分离出场会改变作品时钟；原镜未改。');
  return result;
}
