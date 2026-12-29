import type { GenesisScriptSource } from '../models/genesisScriptSource';
import { MuseCausalBindingReceiptSchema, type MuseCausalShorten, type MuseMiddleReceipt } from '../models/museAdaptation';
import type { RevealPoint } from '../models/editorialReveal';
import { ProjectSchema, type Project } from '../models/project';
import { editorialClock, editorialSequence, editorialView, type EditorialSpan } from '../selectors/editorialClock';
import { saveEditorialSequence } from '../services/EditorialSequenceService';
import { museSequenceAdaptation, previewMuseCausalReview } from './museAdaptation';
import { stableReceiptJson } from './stable-receipt-json';

type Receipt = NonNullable<GenesisScriptSource['causalCuts']>[number];
type Binding = NonNullable<GenesisScriptSource['causalBindings']>[number];
const same = (a: unknown, b:unknown) => stableReceiptJson(a) === stableReceiptJson(b);

/** Only offer existing, explicitly source-linked shots. Equal labels never
 * establish a prop match. Later options remain drafts until actually staged. */
export function museLandingOptions(project: Project, source: GenesisScriptSource, binding: Binding) {
  const { sequenceId, binding: old } = binding.request;
  const spans = editorialClock(editorialView(project, sequenceId)).spans;
  const origin = spans.find(row => row.occurrence?.id === old.occurrenceId)!;
  return spans.flatMap(span => {
    if (!origin || !span.occurrence || span.occurrence.id === old.occurrenceId || span.occurrence.exchange?.gap) return [];
    const links = source.adaptationBindings?.filter(row => row.shotId === span.shot.id &&
      source.adaptation?.links[row.index]?.clueKeys?.includes(old.clueKey));
    if (!links?.length) return [];
    const items = binding.pictureAsset ? span.shot.layers.filter(layer => layer.source.kind === 'asset' &&
      layer.source.assetId === binding.pictureAsset!.assetId).map(layer => ({ id: layer.id, name: layer.name, localMs: span.sourceInMs })) :
      binding.channel === 'dialogue' || binding.channel === 'narration' ?
        span.shot.dialogues.filter(line => links.some(row => row.dialogueId === line.id)).map(line => ({
          id: line.id, name: line.text, localMs: line.startMs })) : [];
    return items.map(item => ({
      name: span.shot.name + ' · ' + item.name, distance: Math.abs(span.index - origin.index),
      target: { ...old, targetId: item.id, occurrenceId: span.occurrence!.id, shotId: span.shot.id,
        takeId: span.occurrence!.takeId ?? project.shotTakes?.find(row => row.shotId === span.shot.id)?.activeId ?? null },
      originalMs: binding.pictureAsset && span.index < origin.index ? span.endMs - 1 :
        span.startMs + item.localMs - span.sourceInMs, later: span.index > origin.index,
    }));
  }).sort((a,b) => a.distance - b.distance);
}

/** The omitted material belongs to the original Shot, not the saved sequence. */
export function museMiddleOmissions({ shot, sourceOutMs }: EditorialSpan, out: number) {
  const omitted = (item: { startMs: number; endMs: number }) => item.endMs > out && item.startMs < sourceOutMs;
  return {
    lines: shot.dialogues.filter(line => omitted(line) || line.subtitleWindow && omitted(line.subtitleWindow)),
    clips: shot.audioClips.filter(omitted),
    motion: shot.layers.some(layer => layer.shotMotion?.tracks.length) ||
      shot.timelineEvents.some(event => event.startMs >= out || 'endMs' in event && typeof event.endMs === 'number' && event.endMs > out),
    camera: shot.camera?.keys.some(key => key.timeMs >= out) ?? false,
  };
}

export function editMuseMiddle(project: Project, request: MuseCausalShorten) {
  const { middle: choice, review } = request;
  const source = project.genesisScriptSources?.find(item => item.id === request.sourceId);
  const adaptation = source?.adaptation;
  const sequence = editorialSequence(project, review.sequenceId);
  const index = sequence?.occurrences.findIndex(item => item.id === review.affectedOccurrenceIds[0]) ?? -1;
  const occurrence = sequence?.occurrences[index];
  if (!source || !adaptation || !choice || !sequence || !occurrence || review.operation !== 'delete-scene' ||
      review.affectedOccurrenceIds.length !== 1 || index <= 0 || index >= sequence.occurrences.length - 1 ||
      request.migration || source.causalCuts?.some(item => item.request.operationId === request.operationId ||
        item.request.review.sequenceId === sequence.id))
    throw Error('请选一个有前后镜的中场，已剪过的版本先撤回再组合。');
  const clock = editorialClock(editorialView(project, sequence.id));
  const span = clock.spans.find(row => row.occurrence?.id === occurrence.id)!;
  if (!span || sequence.cameraCut || sequence.cameraBorrow || sequence.verticalCut || sequence.exchange || sequence.audioMix ||
      sequence.range || sequence.transitionChoices?.length || sequence.cutContinuityApprovals?.some(row =>
        row.leftOccurrenceId === occurrence.id || row.rightOccurrenceId === occurrence.id) ||
      occurrence.takeId || occurrence.transitionIn || sequence.occurrences[index+1]?.transitionIn || occurrence.exchange ||
      occurrence.pickupSelection || occurrence.cueRetimeSelection || occurrence.intentionalAirborne?.length ||
      occurrence.intentionalDeformations?.length || occurrence.intentionalMisses?.length || occurrence.rehearsalDraft ||
      occurrence.selectionReason || occurrence.selectionReasonTakeId || span.rate !== 1 || span.reverse || occurrence.dialogueOffsetMs ||
      span.shot.sharedSceneLink || project.shotTakes?.some(row => row.shotId === span.shot.id) ||
      project.genesisScriptSources?.some(row => row.id !== source.id && row.causalBindings?.some(b => b.request.sequenceId === sequence.id)))
    throw Error('当前剪点涉及其他剪法、混音、演法或已确认的关联，请保留原版。');

  const report = previewMuseCausalReview(project, source, review);
  const protection = report.protectedOccurrences[0];
  if (!protection || protection.baselineState !== 'unchanged' || protection.finalized || protection.otherSourceBinding ||
      protection.actions.some(row => row.protectedOutcome || row.protection === 'keep-intentional') ||
      report.unresolved.length || report.rows.some(row => !row.confirmationId || row.status !== 'located'))
    throw Error('请先核实正式绑定、手修、定稿及已保留的剧情作用。');

  const out = request.removeOccurrence ? span.sourceInMs : request.sourceOutMs!;
  if (!Number.isSafeInteger(out) || out < span.sourceInMs || !request.removeOccurrence && out === span.sourceInMs || out >= span.sourceOutMs)
    throw Error('请在原出镜内选择缩短位置。');
  const delta = span.sourceOutMs - out, start = span.endMs - delta, end = span.endMs;
  const lost = (time: number) => time >= start && time < end;
  const shift = (time: number) => time >= end ? time - delta : time;
  const shot = span.shot;
  if (shot.layers.some(layer => (layer.locked && (layer.id !== shot.backgroundLayerId || layer.source.kind !== 'asset' ||
      layer.shotMotion?.tracks.length)) || layer.contactPasses?.length || layer.endEffectorLocks || layer.creativeActionBindings?.length) ||
      shot.reviewMarks?.length || shot.timelineMarkers?.some(row => row.timeMs >= out))
    throw Error('剪点涉及锁定内容、接触关系、已绑定动作或审阅标记，请先核实。');
  const { lines, clips, motion, camera } = museMiddleOmissions(span, out);
  if (!choice.trimPerformance && (lines.length || clips.length || motion || camera))
    throw Error('请先确认仅在剪辑中省去这些表演、对白、声音或镜头。');
  if (!request.removeOccurrence) {
    const split = (item: { startMs: number; endMs: number }) => item.startMs < out && out < item.endMs;
    if (lines.some(split)) throw Error('剪点切在对白中间，请移到整句边界。');
    if (lines.some(line => line.subtitleWindow && split(line.subtitleWindow)))
      throw Error('剪点切在字幕中间，请移到整句边界。');
    if (clips.some(split)) throw Error('剪点切在声音中间，请移到音频片段边界。');
  }

  const priorBindings = source.causalBindings?.filter(row => row.request.sequenceId === sequence.id) ?? [];
  const selected = priorBindings.filter(row => row.request.binding.occurrenceId === occurrence.id);
  const decisions = choice.decisions;
  if (decisions.some(item => !selected.some(row => row.request.operationId === item.bindingOperationId)) ||
      selected.some(row => lost(row.atMs) && !decisions.some(item => item.bindingOperationId === row.request.operationId)) ||
      request.removeOccurrence && protection.actions.some(action => !action.clueKeys.length ||
        action.clueKeys.some(key => !selected.some(row => row.request.binding.clueKey === key))))
    throw Error('请逐一说明被剪掉的伏笔去处，未决定的保留原场。');

  const decisionFor = (row: Binding) => decisions.find(item => item.bindingOperationId === row.request.operationId);
  const pinned = (time: number, key?: string) => {
    if (!lost(time)) return shift(time);
    const pins = new Set(selected.flatMap(row => {
      const item = decisionFor(row);
      return item?.kind === 'move' && row.atMs === time && row.request.binding.clueKey === key ? [item.atMs] : [];
    }));
    if (pins.size !== 1) throw Error('被剪掉的知情或揭晓没有唯一落点，请保留原版。');
    return [...pins][0]!;
  };
  const clocks = adaptation.clues.map(clue => {
    const revealMs = pinned(clue.adaptationRevealMs, clue.key);
    const knowledgeMs = clue.knowledge.map(row => pinned(row.atMs, clue.key));
    const cueMs = clue.cues.map((cue, i) => {
      const choices = selected.filter(row => row.request.binding.clueKey === clue.key && row.request.binding.cueIndex === i);
      const times = new Set(choices.map(row => {
        const decision = decisionFor(row);
        if (!decision) return shift(cue.atMs);
        if (decision.kind === 'omit') {
          if (row.request.binding.mustKeep || row.request.binding.role !== 'prop' || cue.atMs === clue.adaptationRevealMs ||
              clue.knowledge.some(item => item.atMs === cue.atMs)) throw Error('必须保留的提示、知情和揭晓不能删除。');
          return null;
        }
        if (decision.atMs >= clock.durationMs - delta || decision.target.occurrenceId === occurrence.id ||
            decision.target.clueKey !== clue.key || decision.target.cueIndex !== i || decision.target.role !== row.request.binding.role ||
            row.request.binding.mustKeep && !decision.target.mustKeep ||
            cue.atMs >= clue.adaptationRevealMs && decision.atMs < revealMs && cue.disposition !== 'intentional-early')
          throw Error('落点会改变线索身份、降低保护或提前泄底。');
        return decision.atMs;
      }));
      if (times.size > 1 || !times.size && lost(cue.atMs)) throw Error('同一提示的落点不唯一。');
      return times.size ? [...times][0]! : shift(cue.atMs);
    });
    // Preserve story order and simultaneous knowledge even when multiple
    // functions from a removed occurrence land in different surviving shots.
    const points = [{ from: clue.adaptationRevealMs, to: revealMs },
      ...clue.knowledge.map((item, i) => ({ from: item.atMs, to: knowledgeMs[i]! })),
      ...clue.cues.flatMap((item, i) => cueMs[i] === null ? [] : [{ from: item.atMs, to: cueMs[i]! }])];
    if (points.some(a => points.some(b => Math.sign(a.from - b.from) !== Math.sign(a.to - b.to))))
      throw Error('迁移改变了见物、知情或揭晓顺序，请调整落点。');
    return { clueKey: clue.key, knowledgeMs, cueMs, revealMs };
  });

  const occurrences = request.removeOccurrence ? sequence.occurrences.filter(item => item.id !== occurrence.id) :
    sequence.occurrences.map(item => item.id === occurrence.id ? { ...item, sourceOutMs: out } : item);
  const view = editorialView({ ...project, editorialSequences: project.editorialSequences!.map(item =>
    item.id === sequence.id ? { ...sequence, occurrences } : item) }, sequence.id);
  const after = editorialClock(view);
  if (after.durationMs !== clock.durationMs - delta) throw Error('相邻镜头存在额外变速或重叠。');
  const point = (old: RevealPoint, key?: string): RevealPoint => {
    if (!('occurrenceId' in old) || old.occurrenceId !== occurrence.id) return old;
    if (old.kind !== 'frame') throw Error('请先核实被剪场次的独立声画标记。');
    if (old.sourceTimeMs < out) return old;
    const time = pinned(span.startMs + old.sourceTimeMs - span.sourceInMs, key);
    const dest = after.spans.find(item => item.startMs <= time && item.endMs > time);
    if (!dest?.occurrence || dest.rate !== 1 || dest.reverse || dest.transitionMs) throw Error('无法核实人物标记的新位置。');
    return { kind: 'frame', occurrenceId: dest.occurrence.id, shotId: dest.shot.id, sourceTimeMs: time - dest.startMs + dest.sourceInMs };
  };
  const reveals = sequence.reveals?.map(row => {
    const key = row.sourceClue?.sourceId === source.id ? row.sourceClue.clueKey : undefined;
    const relocate = <T extends { at: RevealPoint }>(item: T) => ({ ...item, at: point(item.at, key) });
    return { ...row, audienceTargetMs: pinned(row.audienceTargetMs, key), happens: point(row.happens, key),
      knowledge: row.knowledge.map(relocate), reactions: row.reactions.map(relocate), evidence: row.evidence.map(relocate) };
  });
  const markers = sequence.markers?.map(row => {
    if (lost(row.timeMs) || request.removeOccurrence && row.occurrenceId === occurrence.id)
      throw Error('剪点仍有独立记号，请先指定去处。');
    return { ...row, timeMs: shift(row.timeMs) };
  });
  const subtitleCues = sequence.subtitleCues?.map(row => {
    if (row.startMs < end && row.endMs > start) throw Error('剪点仍有字幕，请先处理。');
    return row.startMs >= end ? { ...row, startMs: row.startMs - delta, endMs: row.endMs - delta } : row;
  });
  const edited = saveEditorialSequence(project, { ...sequence, occurrences, reveals, markers, subtitleCues });
  if (!same(editorialSequence(edited, sequence.id)?.occurrences, occurrences)) throw Error('其他出镜会同时变化。');

  const candidates = priorBindings.flatMap(row => {
    const decision = decisionFor(row);
    return decision?.kind === 'omit' ? [] : [{ old: row, binding: decision?.kind === 'move' ? decision.target : row.request.binding }];
  });
  const projected = museSequenceAdaptation(source, sequence.id, clocks)!;
  const reportAfter = previewMuseCausalReview(edited, { ...source, adaptation: projected, causalBindings: [] }, {
    ...review, affectedOccurrenceIds: [occurrences[index]!.id], bindings: candidates.map(item => item.binding) });
  const bindings = candidates.map(({ old, binding }, i) => {
    const located = reportAfter.rows[i];
    if (!located || located.status !== 'located' || !('proof' in located) ||
        old.pictureAsset && (!located.pictureAsset || old.pictureAsset.assetId !== located.pictureAsset.assetId ||
          old.pictureAsset.sha256 !== located.pictureAsset.sha256)) throw Error('无法在落点核实同一素材或声画提示。');
    if (decisionFor(old)) {
      const target = project.shots.find(row => row.id === binding.shotId);
      const baseline = source.shots.find(row => row.shotId === binding.shotId);
      if (!target || binding.takeId || target.sharedSceneLink || target.layers.find(layer => layer.id === binding.targetId)?.locked ||
          project.shotFinals?.some(row => row.shotId === binding.shotId) || baseline?.snapshot !== stableReceiptJson(target))
        throw Error('落点为定稿、手修或另有演法，请另选。');
    }
    return MuseCausalBindingReceiptSchema.parse({ ...old, request: { ...old.request, binding }, atMs: located.atMs,
      proof: located.proof, knowledge: located.knowledge });
  });
  const middle: MuseMiddleReceipt = { index, firstDifferenceMs: Math.min(start, ...decisions.flatMap(item => item.kind === 'move' ? [item.atMs] : [])),
    durationMs: after.durationMs, priorBindings, bindingOrder: source.causalBindings?.map(row => row.request.operationId) ?? [],
    priorMarkers: sequence.markers, priorReveals: sequence.reveals,
    priorSubtitles: sequence.subtitleCues, clocks };
  const next = ProjectSchema.parse({ ...edited, genesisScriptSources: edited.genesisScriptSources!.map(row => row.id !== source.id ? row :
    { ...row, causalBindings: row.causalBindings?.flatMap(item => item.request.sequenceId !== sequence.id ? [item] :
      bindings.filter(candidate => candidate.request.operationId === item.request.operationId)) }) });
  return { next, middle, occurrence };
}

export function restoreMuseMiddle(project: Project, source: GenesisScriptSource, receipt: Receipt) {
  const middle = receipt.middle!;
  const sequence = editorialSequence(project, receipt.request.review.sequenceId)!;
  const occurrences = [...sequence.occurrences];
  if (receipt.removedOccurrence) occurrences.splice(middle.index, 0, receipt.removedOccurrence);
  else occurrences[middle.index] = { ...occurrences[middle.index]!, sourceOutMs: receipt.priorOutMs };
  const restored = saveEditorialSequence(project, { ...sequence, occurrences, markers: middle.priorMarkers,
    reveals: middle.priorReveals, subtitleCues: middle.priorSubtitles });
  const prior = [...(source.causalBindings ?? []).filter(item => item.request.sequenceId !== sequence.id), ...middle.priorBindings];
  return ProjectSchema.parse({ ...restored, genesisScriptSources: restored.genesisScriptSources!.map(row => row.id !== source.id ? row :
    { ...row, causalCuts: row.causalCuts?.filter(item => item.request.operationId !== receipt.request.operationId),
      causalBindings: source.causalBindings && middle.bindingOrder.map(id => prior.find(item => item.request.operationId === id)) }) });
}
