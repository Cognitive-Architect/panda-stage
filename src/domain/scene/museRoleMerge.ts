import type { GenesisScriptSource } from '../models/genesisScriptSource';
import { MuseCausalBindingReceiptSchema, type MuseCausalShorten, type MuseRoleChoice, type MuseRoleReceipt } from '../models/museAdaptation';
import { ProjectSchema, type Project } from '../models/project';
import type { Shot } from '../models/shot';
import { resolveLayerParentBindingAtTime } from '../layer-parent-space';
import { editorialClock, editorialSequence, editorialView } from '../selectors/editorialClock';
import { replaceCharacterDefinitionInPlace } from '../services/CharacterSkinAndMigrationService';
import { DialogueService } from '../services/DialogueService';
import { saveEditorialSequence } from '../services/EditorialSequenceService';
import { readShotTake, shotTakeOverrides } from '../services/RehearsalChanges';
import { previewMuseCausalReview } from './museAdaptation';
import { stableReceiptJson } from './stable-receipt-json';

type Receipt = NonNullable<GenesisScriptSource['causalCuts']>[number];
type Assignment = MuseRoleChoice['scenes'][number];

export function museRoleDuties(shot: Shot, layerId: string, sourceInMs = 0, sourceOutMs = shot.durationMs) {
  return {
    dialogueIds: shot.dialogues.filter(line => line.speakerLayerId === layerId).map(line => line.id),
    heldLayerIds: shot.layers.filter(layer =>
      resolveLayerParentBindingAtTime(layer, sourceInMs).parentLayerId === layerId ||
      layer.parentKeys?.some(key => key.timeMs > sourceInMs && key.timeMs < sourceOutMs && key.parentLayerId === layerId)
    ).map(layer => layer.id),
  };
}

const same = (a: unknown, b: unknown) => stableReceiptJson(a) === stableReceiptJson(b);
const sameIds = (a: string[], b: string[]) => same([...a].sort(), [...b].sort());

function perform(project: Project, shot: Shot, targetId: string, scene: Assignment, sourceInMs: number, sourceOutMs: number): Shot {
  const actor = shot.layers.find(row => row.id === scene.layerId);
  if (!actor || actor.source.kind !== 'character' || actor.source.characterId !== scene.actorId || actor.locked ||
      !actor.visible || actor.source.characterId === targetId) throw Error('原演员已换、隐藏或锁定。');
  const duties = museRoleDuties(shot, actor.id, sourceInMs, sourceOutMs);
  if (!sameIds(duties.heldLayerIds, scene.heldLayerIds)) throw Error('请核实当前实际持有的物件。');
  if (scene.dialogueIds.some(id => !duties.dialogueIds.includes(id))) throw Error('台词不再属于选中的演员。');
  const target = shot.layers.filter(layer => layer.source.kind === 'character' && layer.source.characterId === targetId);
  let next = ProjectSchema.parse({ ...project, shots: project.shots.map(row => row.id === shot.id ? shot : row) });
  if (scene.speakerLayerId) {
    // The second actor is already on stage. Transfer only the selected lines;
    // handoffs and the first actor's performance remain where they were.
    const speaker = target.find(layer => layer.id === scene.speakerLayerId);
    if (!speaker || speaker.locked || !speaker.visible || !scene.dialogueIds.length)
      throw Error('请选择场内可接话的人物和实际台词。');
    const dialogue = new DialogueService();
    for (const dialogueId of scene.dialogueIds) next = dialogue.update(next, { shotId: shot.id, dialogueId,
      characterId: targetId, speakerLayerId: speaker.id });
  } else {
    if (target.length) throw Error('两人同场，请选场内演员接话，或保留两人。');
    if (!sameIds(duties.dialogueIds, scene.dialogueIds) ||
        shot.dialogues.some(line => line.characterId === scene.actorId && !line.speakerLayerId))
      throw Error('换演前请逐句确定说话人。');
    const staged = replaceCharacterDefinitionInPlace(next, { shotId: shot.id, layerId: actor.id, targetCharacterId: targetId, migrateDialogues: true });
    if (staged.parkedTrackCount || !same(staged.project.characters, next.characters))
      throw Error('新体型需单独适配原动作，请先保留两人的演法。');
    next = staged.project;
  }
  const result = next.shots.find(item => item.id === shot.id)!;
  for (const id of scene.dialogueIds) {
    const before = shot.dialogues.find(item => item.id === id)!;
    const after = result.dialogues.find(item => item.id === id);
    if (!after || after.characterId !== targetId || after.speakerLayerId !== (scene.speakerLayerId ?? scene.layerId) ||
        after.audioClipId !== before.audioClipId || !same(before.voiceSplice, after.voiceSplice) ||
        before.startMs !== after.startMs || before.endMs !== after.endMs)
      throw Error('台词的配音或节奏发生冲突。');
  }
  if (!sameIds(scene.heldLayerIds, museRoleDuties(result, actor.id, sourceInMs, sourceOutMs).heldLayerIds))
    throw Error('换演会丢失持物关系，请先校准挂点。');
  return result;
}

export function editMuseRoles(project: Project, request: MuseCausalShorten) {
  const choice = request.merge, review = request.review;
  const source = project.genesisScriptSources?.find(row => row.id === request.sourceId);
  const sequence = editorialSequence(project, review.sequenceId);
  if (!choice || !source?.adaptation || !sequence || review.operation !== 'merge-role' ||
      !sameIds(choice.scenes.map(row => row.occurrenceId), review.affectedOccurrenceIds) ||
      !project.characters.some(row => row.id === choice.characterId) ||
      source.causalCuts?.some(row => row.request.operationId === request.operationId))
    throw Error('请逐场确认合并身份和出镜范围。');
  const evidence = previewMuseCausalReview(project, source, review);
  const spans = editorialClock(editorialView(project, sequence.id)).spans;
  const failures: string[] = [];
  const takes = [...(project.shotTakes ?? [])];
  const selected = sequence.occurrences.filter(row => review.affectedOccurrenceIds.includes(row.id));
  const merge: MuseRoleReceipt = { priorOccurrences: selected, createdSets: [], firstDifferenceMs: Infinity,
    priorBindings: source.causalBindings?.filter(row => row.request.sequenceId === sequence.id &&
      selected.some(entry => entry.shotId === row.request.binding.shotId)) ?? [] };
  for (const scene of choice.scenes) {
    const span = spans.find(row => row.occurrence?.id === scene.occurrenceId)!;
    const occurrence = span.occurrence!;
    try {
      const shot = project.shots.find(row => row.id === span.shot.id)!;
      const protection = evidence.protectedOccurrences.find(row => row.occurrenceId === occurrence.id);
      if (!protection || protection.finalized || protection.otherSourceBinding || protection.baselineState !== 'unchanged' ||
          protection.actions.some(row => row.protectedOutcome) || occurrence.rehearsalDraft || occurrence.pickupSelection ||
          occurrence.cueRetimeSelection || occurrence.selectionReasonTakeId || occurrence.exchange?.gap ||
          occurrence.intentionalAirborne?.length || occurrence.intentionalDeformations?.length || occurrence.intentionalMisses?.length ||
          shot.sharedSceneLink || !protection.actions.length ||
          evidence.rows.some(row => row.occurrenceId === occurrence.id && (!row.confirmationId || row.status !== 'located')))
        throw Error('请先核实手修、定稿、明确绑定与已有演法。');
      for (const item of scene.knowledge) {
        if (item.atMs < span.startMs || item.atMs >= span.endMs ||
            !protection.actions.some(action => action.clueKeys.includes(item.clueKey)) ||
            !evidence.rows.some(row => row.occurrenceId === occurrence.id && row.clueKey === item.clueKey &&
              (!item.confirmationId || row.confirmationId === item.confirmationId) &&
              row.status === 'located' && row.atMs <= item.atMs))
          throw Error('秘密或误解缺少此前接触该线索的依据。');
      }
      const alternate = perform(project, span.shot, choice.characterId, scene, span.sourceInMs, span.sourceOutMs);
      const overrides = shotTakeOverrides(shot, alternate);
      if (!overrides.length || !same(readShotTake(shot, overrides), alternate)) throw Error('无法保存完整的新演法。');
      let set = takes.find(item => item.shotId === shot.id);
      if (!set) {
        set = { shotId: shot.id, activeId: scene.originalTakeId, takes: [{ id: scene.originalTakeId, name: '原版', overrides: [] }] };
        takes.push(set);
        merge.createdSets.push(shot.id);
      }
      if (set.activeId !== scene.originalTakeId || set.takes.some(row => row.id === scene.takeId))
        throw Error('原演法已变化，请重新比较。');
      const name = '并角 · ' + choice.explanation.slice(0, 90);
      let label = name;
      for (let i = 2; set.takes.some(row => row.name === label); i++) label = name + ' ' + i;
      takes[takes.indexOf(set)] = { ...set, takes: [...set.takes, { id: scene.takeId, name: label, overrides }] };
      merge.firstDifferenceMs = Math.min(merge.firstDifferenceMs, span.startMs);
    } catch (error) { failures.push(span.shot.name + ' · ' + (error instanceof Error ? error.message : '保留原版')); }
  }
  if (failures.length) throw Error(failures.join(' / '));
  const edited = saveEditorialSequence({ ...project, shotTakes: takes }, { ...sequence,
    occurrences: sequence.occurrences.map(occurrence => {
      const scene = choice.scenes.find(row => row.occurrenceId === occurrence.id);
      return scene ? { ...occurrence, takeId: scene.takeId } : occurrence;
    }) });
  const bindings = merge.priorBindings.map(item => {
    const previous = item.request.binding;
    const assignment = choice.scenes.find(row => row.occurrenceId === previous.occurrenceId);
    return { ...previous, takeId: assignment?.takeId ?? previous.takeId ?? takes.find(row => row.shotId === previous.shotId)!.activeId };
  });
  const post = previewMuseCausalReview(edited, { ...source, causalBindings: [] }, { ...review, bindings });
  const updated = merge.priorBindings.map((item, i) => {
    const row = post.rows[i];
    if (!row || row.status !== 'located' || row.atMs !== item.atMs) throw Error('并角后的线索时点或台词无法复核。');
    return MuseCausalBindingReceiptSchema.parse({ ...item, request: { ...item.request, binding: bindings[i] }, proof: row.proof });
  });
  const next = ProjectSchema.parse({ ...edited, genesisScriptSources: edited.genesisScriptSources!.map(item => item.id !== source.id ? item :
    { ...item, causalBindings: item.causalBindings?.map(binding => updated.find(row =>
      row.request.operationId === binding.request.operationId) ?? binding) }) });
  return { next, merge };
}

export function restoreMuseRoles(project: Project, source: GenesisScriptSource, receipt: Receipt) {
  const merge = receipt.merge!, choice = receipt.request.merge!;
  const sequence = editorialSequence(project, receipt.request.review.sequenceId)!;
  const takes = project.shotTakes?.filter(set => !merge.createdSets.includes(set.shotId)).map(set => ({
    ...set, takes: set.takes.filter(row => !choice.scenes.some(scene => scene.takeId === row.id &&
      merge.priorOccurrences.some(old => old.id === scene.occurrenceId && old.shotId === set.shotId))) }));
  const restored = saveEditorialSequence({ ...project, shotTakes: takes?.length ? takes : undefined }, { ...sequence,
    occurrences: sequence.occurrences.map(row => merge.priorOccurrences.find(item => item.id === row.id) ?? row) });
  return ProjectSchema.parse({ ...restored, genesisScriptSources: restored.genesisScriptSources!.map(item => item.id !== source.id ? item :
    { ...item, causalCuts: item.causalCuts?.filter(cut => cut.request.operationId !== receipt.request.operationId),
      causalBindings: item.causalBindings?.map(binding => merge.priorBindings.find(row =>
        row.request.operationId === binding.request.operationId) ?? binding) }) });
}
