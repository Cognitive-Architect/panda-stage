import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import { planEnsembleReference } from './ensemble-reference';
import type { EnsembleReferenceInput } from '../models/ensembleReference';
import { evaluatedLayerWorldMatrix } from '../layer-parent-space';
import { saveActionRecipe } from './action-recipe';
import { z } from 'zod';
import { currentComicGazeOwnership, ownedComicCuePair } from '../services/ComicPerfCueService';
import { ComicExtractionSchema, comicOccurrenceTime, EnsembleRecipeSchema, type EnsembleRecipeStep } from '../models/actionRecipe';
import { effectDriverTime, type EffectDriver } from '../models/effectCue';
import type { Layer } from '../models/layer';
import type { Project } from '../models/project';
import { resolveExpressionVisualSource } from '../models/character';
import { collectProjectResourceClosure, type ProjectResourceImportSelection } from '../services/ProjectResourceImportPlanner';
import { captureCharacterBodyPoseSnapshot } from '../services/CharacterBodyPoseService';
import { isValidFrameTime, snapToFrame } from '../timeline/frame-grid';
import { evaluateShotAtTime, type EvaluatedLayer } from '../evaluate-shot-at-time';

function applyPointForRole(rows: readonly EvaluatedLayer[], layer: Layer) {
  const sample = rows.find(row => row.id === layer.id);
  if (!sample) return { x: layer.x, y: layer.y };
  const world = evaluatedLayerWorldMatrix(sample);
  return { x: world.tx, y: world.ty };
}

export const ENSEMBLE_EXTRACTION_STEP_LIMIT = 48;
const OMISSIONS_PAGE_LIMIT = 48;
export const EnsembleExtractionKinds = ['action', 'expression', 'preset', 'mouth', 'dialogue', 'sound', 'effect', 'prop', 'pose', 'pause', 'camera'] as const;
type ExtractionKind = typeof EnsembleExtractionKinds[number];
type Origin = { kind: string; objectId: string; fromMs: number; toMs: number; layerId?: string };
type Omission = Origin & { reason: 'missing-source' | 'unportable-key' | 'unportable-event' | 'slot-limit' | 'cue-limit' | 'needs-target-source' | 'muted-source' | 'unportable-dialogue-audio' | 'outside-selection' };
export interface ExtractEnsembleInput {
  comic?: z.infer<typeof ComicExtractionSchema>;
  shotId: string;
  name: string;
  layerIds: readonly string[];
  startMs: number;
  endMs: number;
  audioClipIds?: readonly string[];
  reference?: EnsembleReferenceInput;
  kinds?: readonly ExtractionKind[];
  continuation?: { offset: number; sourceHash: string };
  omissionContinuation?: { offset: number; sourceHash: string };
  expectedSourceHash?: string;
}

export function canExtractEnsembleSelection(shot: Project['shots'][number], layerIds: readonly string[],
    kinds?: readonly ExtractionKind[], hasReference = false, comic = false): boolean {
  const actors = shot.layers.filter(layer => layer.source.kind === 'character');
  const count = actors.filter(layer => layerIds.includes(layer.id)).length;
  if (comic && !hasReference && count >= 1 && count <= 8 && !!kinds?.length) return true;
  if (count >= 2 && count <= 8) return true;
  if (hasReference || !kinds?.length || count > 1 || !actors.length && kinds.includes('camera')) return false;
  return kinds.every(kind => kind === 'camera' || kind === 'sound' ||
    count === 1 && (kind === 'pose' || kind === 'pause' || kind === 'action' || kind === 'expression'));
}

export function planEnsembleExtraction(project: Project, input: ExtractEnsembleInput, createId = () => crypto.randomUUID()) {
  const shot = project.shots.find(row => row.id === input.shotId);
  if (!shot || !Number.isSafeInteger(input.startMs) || !Number.isSafeInteger(input.endMs) ||
      input.startMs < 0 || input.endMs <= input.startMs || input.endMs > shot.durationMs) throw new Error('请选择镜头内的有效表演区间。');
  const comic = input.comic && ComicExtractionSchema.parse(input.comic);
  const selected = new Set(input.layerIds);
  if (comic && (input.reference || !input.kinds?.length || comic.roles.length !== selected.size ||
      new Set(comic.roles.map(role => role.layerId)).size !== selected.size ||
      comic.roles.some(role => !selected.has(role.layerId)) ||
      comic.roles.some(role => !shot.layers.some(layer => layer.id === role.layerId))))
    throw new Error('包袱模板需明确选中角色、道具和轨道，并填写语义角色。');
  const triggerTime = comic && comicOccurrenceTime(shot, comic.occurrence);
  if (comic && (triggerTime === undefined || triggerTime < input.startMs || triggerTime >= input.endMs))
    throw new Error('请选择区间内实际发生的对白、动作或联动触发。');
  if (comic && comic.occurrence.kind === 'dialogue' && !comic.dialogueIds.includes(comic.occurrence.id))
    throw new Error('触发对白必须属于明确选中步骤。');
  const comicCues = comic && shot.effectCues?.filter(cue => comic.cueIds.includes(cue.id));
  if (comic && (comic.cueIds.some(id => !comicCues?.some(cue => cue.id === id)) ||
      (comic.gazeIds ?? []).some(id => !shot.layers.some(layer => selected.has(layer.id) && layer.comicGazeOwnership?.id === id)) ||
      (comic.proceduralIds ?? []).some(id => !shot.layers.some(layer => selected.has(layer.id) && layer.proceduralMotion?.some(row => row.id === id))) ||
      comic.eventIds.some(id => !shot.timelineEvents.some(event => event.id === id && selected.has(event.layerId))) ||
      comic.dialogueIds.some(id => !shot.dialogues.some(line => line.id === id && !!line.speakerLayerId && selected.has(line.speakerLayerId)))))
    throw new Error('包袱来源的选中对象已失效。');
  if (!canExtractEnsembleSelection(shot, input.layerIds, input.kinds, !!input.reference, !!comic))
    throw new Error('多人表演请选择两到八个演员图层；独立机位或声音可不选演员，独立动作、表情、姿势或停顿请选择一个演员。');
  const selectedActors = shot.layers.filter(layer => layer.source.kind === 'character' && selected.has(layer.id));
  const independentMedia = !comic && selectedActors.length < 2 && input.kinds?.every(kind => kind === 'camera' || kind === 'sound');
  const actors = independentMedia ? [] : selectedActors;
  const within = (time: number) => time >= input.startMs && time < input.endMs;
  const overlaps = (start: number, end: number) => start === end ? within(start) : end > input.startMs && start < input.endMs;
  const omissions: Omission[] = [];
  const piece = (kind: string, objectId: string, fromMs: number, toMs = fromMs, layerId?: string): Origin =>
    ({ kind, objectId, fromMs, toMs, ...(layerId ? { layerId } : {}) });
  const eventPiece = (event: typeof shot.timelineEvents[number]) =>
    piece(event.type, event.id, event.startMs, event.endMs, event.layerId);
  const wants = (kind: ExtractionKind) => input.kinds?.includes(kind) ??
    (kind !== 'camera' && kind !== 'pose' && kind !== 'pause');
  const startPose = evaluateShotAtTime(shot, input.startMs, project);
  const origin = actors[0] ? applyPointForRole(startPose.layers, actors[0]) : { x: 0, y: 0 };
  const actorSlot = new Map(actors.map((row, i) => [row.id, `actor-${i + 1}`]));
  const warnings: string[] = [];
  const propCandidates = shot.layers.filter(layer => layer.source.kind !== 'character' && layer.source.kind !== 'control' &&
    layer.id !== shot.backgroundLayerId && (selected.has(layer.id) ||
      !comic && !input.reference && layer.parentKeys?.some(key => key.parentLayerId && actorSlot.has(key.parentLayerId) && within(key.timeMs))));
  const props = comic || !input.kinds || input.reference || wants('prop') || wants('effect') ? propCandidates.slice(0, 8 - actors.length) : [];
  if ((!input.kinds || input.reference || wants('prop') || wants('effect')) && props.length < propCandidates.length) {
    warnings.push('道具超出八槽上限，只提取能装入的选区道具。');
    omissions.push(...propCandidates.slice(props.length).map(prop =>
      ({ ...piece('prop', prop.id, input.startMs, input.endMs, prop.id), reason: 'slot-limit' as const })));
  }
  if (comic && wants('camera')) warnings.push('包袱模板不自动迁移原机位，请另用独立机位配方。');
  if (comic && wants('pause')) warnings.push('包袱保留选中事件之间的实际间隔；不把人工停顿自动转换成移动目标现有轨道的操作。');
  for (const layerId of selected) if (!shot.layers.some(layer => layer.id === layerId))
    omissions.push({ ...piece('layer', layerId, input.startMs, input.endMs, layerId), reason: 'missing-source' });
  for (const clipId of input.audioClipIds ?? []) if (!shot.audioClips.some(clip => clip.id === clipId))
    omissions.push({ ...piece('sound', clipId, input.startMs, input.endMs), reason: 'missing-source' });
  if (wants('camera') && !shot.camera?.keys.some(key => within(key.timeMs)))
    omissions.push({ ...piece('camera-key', shot.id, input.startMs, input.endMs), reason: 'missing-source' });
  for (const key of shot.camera?.keys ?? []) if (within(key.timeMs) && (!wants('camera') || shot.camera?.mode !== 'manual'))
    omissions.push({ ...piece('camera-key', shot.id, key.timeMs), reason: 'unportable-key' });
  if (shot.camera?.keys.some(key => within(key.timeMs)) && (!wants('camera') || shot.camera.mode !== 'manual'))
    warnings.push('整镜原生机位键未转换为配方预设；可按回执定位原镜头的时刻。');
  const propSlot = new Map(props.map((row, i) => [row.id, `prop-${i + 1}`]));
  const offset = (layer: Layer) => {
    const p = applyPointForRole(startPose.layers, layer) ?? origin;
    return { x: Math.max(-8192, Math.min(8192, p.x - origin.x)), y: Math.max(-8192, Math.min(8192, p.y - origin.y)) };
  };
  const semantic = (id: string) => comic?.roles.find(role => role.layerId === id);
  const roles = [...actors.map(row => ({ id: actorSlot.get(row.id)!, label: semantic(row.id)?.label ?? row.name, kind: 'actor' as const, offset: offset(row), ...(semantic(row.id)?.knowledge && { knowledge: semantic(row.id)!.knowledge }) })),
    ...props.map(row => ({ id: propSlot.get(row.id)!, label: semantic(row.id)?.label ?? row.name, kind: 'prop' as const }))];
  const reference = input.reference && planEnsembleReference(project, input.reference, new Map([...actorSlot, ...propSlot]),
    new Set(actorSlot.keys()));
  const capturedActors = reference?.primarySlot ? actors.filter(actor => actorSlot.get(actor.id) === reference.primarySlot) : actors;
  if (reference) warnings.push('参考片记录保留原始取时和手标；动作仍来自选定镜头的可编辑表演，不把缺测当作动作。');
  const overlappingCues = (shot.effectCues ?? []).flatMap(cue => {
    if (comic && !comic.cueIds.includes(cue.id)) return [];
    if (input.kinds && !input.kinds.some(kind => kind !== 'pause' && kind !== 'pose' && kind !== 'camera')) return [];
    const clock = effectDriverTime(shot, cue.driver);
    if (clock === undefined || !within(clock)) return [];
    const related = capturedActors.some(layer => cue.sourceLayerId === layer.id || cue.anchorLayerId === layer.id || cue.eventIds.some(id =>
      shot.timelineEvents.some(event => event.id === id && event.layerId === layer.id))) ||
      (cue.dialogueIds ?? []).some(id => shot.dialogues.some(line => line.id === id && !!line.speakerLayerId && actorSlot.has(line.speakerLayerId))) ||
      cue.audioClipIds.some(id => input.audioClipIds?.includes(id)) ||
      (cue.parentKeys ?? []).some(ref => propSlot.has(ref.layerId)) || !!cue.sourceLayerId && propSlot.has(cue.sourceLayerId);
    return related ? [{ cue, clock }] : [];
  });
  const cues = overlappingCues.slice(0, 24);
  if (comic) for (const selectedCue of comicCues ?? []) if (!cues.some(row => row.cue.id === selectedCue.id)) {
    const clock = effectDriverTime(shot, selectedCue.driver) ?? selectedCue.lastDriverMs;
    omissions.push({ ...piece('effect-cue', selectedCue.id, clock), reason: 'outside-selection' });
  }
  omissions.push(...overlappingCues.slice(24).map(({ cue, clock }) =>
    ({ ...piece('effect-cue', cue.id, clock), reason: 'cue-limit' as const })));
  const handoffs = new Map(reference?.handoffFrames.flatMap((frame, index) => {
    const offsetMs = Math.round(reference.frameTimesMs[frame - reference.source.firstFrame]! - reference.frameTimesMs[0]!);
    if (offsetMs >= input.endMs - input.startMs) {
      warnings.push(`交接原帧 ${frame + 1} 超出选中镜头区间，已保留参考但未插入同步点。`);
      return [];
    }
    return [[frame, { id: `handoff-${index + 1}`, label: `交接 · 原帧 ${frame + 1}`, offsetMs }] as const];
  }));
  const markersByDriver = new Map<string, { id: string; label: string; offsetMs: number; comicSourceCue?: { id: string; driver: EffectDriver } }>();
  const groupFor = (cue: typeof cues[number]) => {
    const key = comic ? cue.cue.id : JSON.stringify(cue.cue.driver);
    let group = markersByDriver.get(key);
    if (!group) {
      group = { id: `beat-${markersByDriver.size + 1}`, label: cue.cue.name, offsetMs: cue.clock - input.startMs, ...(comic && { comicSourceCue: { id: cue.cue.id, driver: cue.cue.driver } }) };
      markersByDriver.set(key, group);
    }
    return group;
  };
  const origins = new Map<string, Origin>();
  const nativeStep = new Map<string, string>();
  const nativeDefinitions = new Map<string, { definition: unknown; dependency?: ProjectResourceImportSelection }>();
  function bindNative(stepId: string, actorId: string, kind: 'action' | 'expression', definition: { id: string },
    dependency?: ProjectResourceImportSelection) {
    const key = JSON.stringify([actorId, kind, definition.id]);
    nativeStep.set(stepId, key);
    if (!nativeDefinitions.has(key)) nativeDefinitions.set(key, { definition, dependency });
  }
  const timeArgs = (slot: string, time: number, source: Origin, cue?: typeof cues[number]) => {
    const marker = !comic && actors.length < 2 || source.kind === 'camera-key' || source.kind === 'pose' || source.kind === 'pause' ? undefined : [...handoffs.values()].find(row => row.offsetMs === time - input.startMs) ?? (cue && groupFor(cue));
    const id = createId();
    origins.set(id, source);
    return { id, slot, offsetMs: time - input.startMs - (marker?.offsetMs ?? 0), ...(marker ? { syncId: marker.id } : {}) };
  };
  const captured: EnsembleRecipeStep[] = [];
  const comicVisuals = comic ? shot.timelineEvents.flatMap(event =>
    (event.type === 'expression' || event.type === 'visibility') && event.comicCue && comic.eventIds.includes(event.id) ? [event] : []) : [];
  const comicPairIds = new Set(comicVisuals.flatMap(event => [event.id, event.comicCue!.restoreEventId]));
  const dialogueSteps = new Map<string, string>();
  if (!comic && wants('camera') && shot.camera?.mode === 'manual') {
    for (const key of shot.camera.keys) {
      if (!within(key.timeMs)) continue;
      const { timeMs, dialogueAnchorId, ...editable } = key;
      void dialogueAnchorId;
      captured.push({ ...timeArgs(actors[0] ? actorSlot.get(actors[0].id)! : 'camera', timeMs, piece('camera-key', shot.id, timeMs)),
        kind: 'camera-key', key: editable, sourceWidth: project.width, sourceHeight: project.height });
    }
  }
  const duration = (a: number, b: number) => Math.max(1, Math.min(b, input.endMs) - Math.max(a, input.startMs));
  const generatedLayers = new Set(cues.flatMap(row => row.cue.layerIds));
  for (const actor of capturedActors) {
    if (actor.source.kind !== 'character') continue;
    const actorId = actor.source.characterId;
    const character = project.characters.find(row => row.id === actorId);
    const slot = actorSlot.get(actor.id)!;
    if (wants('pause') && !comic) {
      const source = piece('pause', actor.id, input.startMs, input.endMs, actor.id);
      if (!isValidFrameTime(input.startMs) || !isValidFrameTime(input.endMs))
        omissions.push({ ...source, reason: 'unportable-event' });
      else captured.push({ ...timeArgs(slot, input.startMs, source),
        kind: 'pause', durationMs: input.endMs - input.startMs });
    }
    if (wants('pose')) {
      const source = piece('pose', actor.id, input.startMs, input.startMs, actor.id);
      const at = snapToFrame(input.startMs, project.fps);
      try {
        if (at !== input.startMs || !character) throw new Error('姿势取样需要有效帧和角色。');
        // Use a stable source identity inside the detached data for repeatable continuation hashes.
        const pose = captureCharacterBodyPoseSnapshot(project, { shotId: shot.id, layerId: actor.id, timeMs: at }, actor.id);
        captured.push({ ...timeArgs(slot, at, source), kind: 'pose', pose });
      } catch (error) {
        omissions.push({ ...source, reason: character ? 'unportable-event' : 'missing-source' });
        warnings.push(`${actor.name}：${error instanceof Error ? error.message : '无法提取姿势。'}`);
      }
    }
    // Store formation independently of any source character or layer IDs.
    if (!comic) captured.push({ ...timeArgs(slot, input.startMs, piece('formation', actor.id, input.startMs, input.startMs, actor.id)), kind: 'preset', presetId: 'move-to', durationMs: 42, relativeTarget: { x: 0, y: 0 } });
    for (const event of shot.timelineEvents) {
      if (comic && (!comic.eventIds.includes(event.id) || comicPairIds.has(event.id))) continue;
      if (event.layerId !== actor.id || !overlaps(event.startMs, event.endMs)) continue;
      const eventKind = event.type === 'character-action' ? 'action' : event.type === 'expression' ? 'expression'
        : event.type === 'mouth-cue' ? 'mouth' : 'preset';
      if (!wants(eventKind)) continue;
      const matched = cues.find(row => row.cue.eventIds.includes(event.id) || row.cue.driver.kind === 'event' && row.cue.driver.id === event.id);
      const start = Math.max(input.startMs, event.startMs);
      const eventOrigin = eventPiece(event);
      const base = timeArgs(slot, start, eventOrigin, matched);
      const durationMs = duration(event.startMs, event.endMs);
      if (event.type === 'character-action') {
        const action = character?.actions?.find(row => row.id === event.actionId);
        if (!action) { warnings.push(`${actor.name}：一个动作源已找不到。`); omissions.push({ ...eventOrigin, reason: 'missing-source' }); continue; }
        if ((event.startMs < input.startMs || actors.length === 1 && event.endMs > input.endMs) &&
            (event.reverse || event.loop || !('kind' in action))) {
          warnings.push(`${actor.name} · ${action.name}：截断的倒放、循环或整图动作需在目标演员上重新选源区间。`);
          omissions.push({ ...eventOrigin, reason: 'needs-target-source' });
          if (actors.length === 1) continue;
        }
        bindNative(base.id, actorId, 'action', action, 'kind' in action ? undefined : { kind: 'animation', id: action.animationId });
        const sourceStart = ('kind' in action && !event.reverse && !event.loop)
          ? (event.sourceStartMs ?? 0) + Math.max(0, input.startMs - event.startMs) * (event.playbackRate ?? 1)
          : event.sourceStartMs;
        captured.push({ ...base, kind: 'action', durationMs, preferredName: action.name,
          sourceStartMs: sourceStart === undefined ? undefined : Math.round(sourceStart), sourceEndMs: event.sourceEndMs,
          sourceRate: event.playbackRate, reverse: event.reverse, loop: event.loop });
      } else if (event.type === 'expression') {
        const expression = character?.expressions?.find(row => row.id === event.expressionId);
        if (expression) {
          const source = resolveExpressionVisualSource(expression);
          bindNative(base.id, actorId, 'expression', expression, source.kind === 'image'
            ? { kind: 'image', id: source.assetId } : { kind: 'animation', id: source.animationId });
          captured.push({ ...base, kind: 'expression', durationMs, preferredName: expression.name });
        } else { warnings.push(`${actor.name}：一个表情源已找不到。`); omissions.push({ ...eventOrigin, reason: 'missing-source' }); }
      } else if (event.type === 'mouth-cue' && within(event.startMs)) captured.push({ ...base, kind: 'mouth', state: event.state });
      else if (event.type === 'move') {
        const position = offset(actor);
        captured.push({ ...base, kind: 'preset', durationMs, presetId: 'move-to',
          relativeTarget: { x: Math.max(-8192, Math.min(8192, event.to.x - origin.x - position.x)),
            y: Math.max(-8192, Math.min(8192, event.to.y - origin.y - position.y)) } });
      } else if (event.type === 'shake') captured.push({ ...base, kind: 'preset', durationMs, presetId: 'shake',
        parameters: { amplitudeX: event.amplitudeX, amplitudeY: event.amplitudeY, frequencyHz: event.frequencyHz } });
      else if (event.type === 'opacity') captured.push({ ...base, kind: 'preset', durationMs, presetId: event.from <= event.to ? 'fade-in' : 'fade-out' });
      else if (event.type === 'scale' && event.to.x / event.from.x === event.to.y / event.from.y)
        captured.push({ ...base, kind: 'preset', durationMs, presetId: 'scale-emphasis', parameters: { scaleFactor: event.to.x / event.from.x } });
      else if (event.type !== 'mouth-cue') {
        omissions.push({ ...eventOrigin, reason: 'unportable-event' });
        if (event.type !== 'visibility') warnings.push(`${actor.name}：未自动提取 ${event.type} 事件。`);
      }
    }
    for (const line of shot.dialogues) {
      if (!wants('dialogue') || comic && !comic.dialogueIds.includes(line.id)) continue;
      if (line.speakerLayerId !== actor.id || !overlaps(line.startMs, line.endMs)) continue;
      const matching = cues.find(row => row.cue.dialogueIds?.includes(line.id) || row.cue.driver.kind === 'dialogue' && row.cue.driver.id === line.id);
      const startMs = Math.max(input.startMs, line.startMs);
      const endMs = Math.min(input.endMs, line.endMs);
      const linked = shot.audioClips.find(row => row.id === line.audioClipId);
      const selectedAudio = !input.kinds || (wants('sound') && !!line.audioClipId && input.audioClipIds?.includes(line.audioClipId));
      let clip: typeof linked;
      let sourceOffsetMs: number | undefined;
      if (comic && wants('sound') && !line.audioClipId) warnings.push(`${actor.name} · ${line.text}：原句没有可绑定的录音，只提取文字。`);
      if (comic && line.audioClipId && !selectedAudio) omissions.push({ ...piece('sound', line.audioClipId, line.startMs, line.endMs, actor.id), reason: 'needs-target-source' });
      if (line.audioClipId && selectedAudio) {
        const audioOrigin = piece('sound', line.audioClipId, linked?.startMs ?? line.startMs, linked?.endMs ?? line.endMs, actor.id);
        const asset = linked && project.assets.find(row => row.id === linked.assetId && row.kind === 'audio');
        const offset = (linked?.offsetMs ?? 0) + Math.max(0, (input.kinds ? startMs : input.startMs) - (linked?.startMs ?? startMs));
        if (!linked || !asset) omissions.push({ ...audioOrigin, reason: 'missing-source' });
        else if (linked.muted || linked.volume === 0) omissions.push({ ...audioOrigin, reason: 'muted-source' });
        else if (input.kinds && (!wants('dialogue') || linked.role !== 'dialogue' || linked.volume !== 1 ||
            Math.max(input.startMs, linked.startMs) !== startMs || Math.min(input.endMs, linked.endMs) !== endMs ||
            snapToFrame(startMs, project.fps) !== startMs || snapToFrame(endMs, project.fps) !== endMs ||
            asset.kind !== 'audio' || asset.durationMs === undefined || offset + (endMs - startMs) > asset.durationMs)) {
          // The native dialogue recipe binds at default gain across this exact
          // line window. Do not make quiet material audible or fill empty time.
          omissions.push({ ...audioOrigin, reason: 'unportable-dialogue-audio' });
        } else {
          clip = linked;
          sourceOffsetMs = offset;
        }
      }
      const dialogueBase = timeArgs(slot, startMs, piece('dialogue', line.id, line.startMs, line.endMs, actor.id), matching);
      dialogueSteps.set(line.id, dialogueBase.id);
      captured.push({ ...dialogueBase, kind: 'dialogue', text: line.text,
        ...(comic && { subtitleHidden: line.subtitleHidden, autoSpeechDisabled: line.autoSpeechDisabled }),
        durationMs: duration(line.startMs, line.endMs), audioAssetId: clip?.assetId, sourceOffsetMs });
    }
  }
  if (comic) for (const layer of shot.layers.filter(row => selected.has(row.id))) {
    const slot = actorSlot.get(layer.id) ?? propSlot.get(layer.id);
    for (const source of layer.proceduralMotion ?? []) {
      if (!comic.proceduralIds?.includes(source.id)) continue;
      const origin = piece('procedural-motion', source.id, source.startMs, source.endMs, layer.id);
      if (!slot || source.kind !== 'spring' || source.startMs < input.startMs || source.endMs > input.endMs ||
          source.bakedRanges?.some(range => range.startMs < source.startMs || range.endMs > source.endMs)) {
        omissions.push({ ...origin, reason: 'unportable-event' }); continue;
      }
      captured.push({ ...timeArgs(slot, source.startMs, origin), kind: 'comic-controller', durationMs: source.endMs - source.startMs, source });
    }
    if (comic.gazeIds?.includes(layer.comicGazeOwnership?.id ?? '')) {
      const owned = currentComicGazeOwnership(project, shot, layer.id);
      const origin = piece('gaze', layer.comicGazeOwnership!.id, input.startMs, input.endMs, layer.id);
      const lineStep = owned?.input.dialogueId && dialogueSteps.get(owned.input.dialogueId);
      const targetSlot = owned && (actorSlot.get(owned.input.targetLayerId) ?? propSlot.get(owned.input.targetLayerId));
      const characterId = layer.source.kind === 'character' ? layer.source.characterId : undefined;
      const character = project.characters.find(row => row.id === characterId);
      const head = character?.mode === 'adaptive-parts' && character.parts.find(row => row.partId === owned?.input.originPartId);
      const eye = character?.mode === 'adaptive-parts' && character.parts.find(row => row.partId === owned?.input.eyePartId);
      const line = owned && shot.dialogues.find(row => row.id === owned.input.dialogueId);
      if (!owned || !slot || !lineStep || !targetSlot || !head || owned.input.eyePartId && !eye || !line ||
          line.startMs < input.startMs || line.endMs > input.endMs || semantic(layer.id)?.knowledge !== owned.input.knowledge) {
        omissions.push({ ...origin, reason: 'unportable-event' });
      } else {
        const { dialogueId, eventTrigger, listenerLayerId, targetLayerId, originPartId, eyePartId, ...calibration } = owned.input;
        void [dialogueId, eventTrigger, listenerLayerId, targetLayerId, originPartId, eyePartId];
        captured.push({ ...timeArgs(slot, line.startMs, origin), kind: 'comic-gaze', dialogueStepId: lineStep, requires: [lineStep],
          targetSlot, calibration, preferredOriginPart: head.displayName ?? '头部', ...(eye && { preferredEyePart: eye.displayName ?? '独立眼睛' }) });
      }
    }
    if (layer.shotMotion?.tracks.some(track => track.keys.some(key => within(key.timeMs))))
      warnings.push(`${layer.name}：区间另含局部关键帧（如眼神）；未选为可重绑动作，不推断目标部件。`);
  }
  for (const event of comicVisuals) {
    const ownership = event.comicCue!;
    const slot = actorSlot.get(event.layerId) ?? propSlot.get(event.layerId);
    const lineStep = dialogueSteps.get(ownership.cue.dialogueId);
    const sourceLine = shot.dialogues.find(row => row.id === ownership.cue.dialogueId);
    const restore = shot.timelineEvents.find(row => row.id === ownership.restoreEventId);
    const origin = eventPiece(event);
    const layer = shot.layers.find(row => row.id === event.layerId);
    const characterId = layer?.source.kind === 'character' ? layer.source.characterId : undefined;
    const character = project.characters.find(row => row.id === characterId);
    const expressionId = ownership.target.kind === 'expression' ? ownership.target.expressionId : undefined;
    const expression = character?.expressions?.find(row => row.id === expressionId);
    if (!slot || !lineStep || !sourceLine || sourceLine.startMs < input.startMs || sourceLine.endMs > input.endMs || !restore || !within(event.startMs) || restore.startMs > input.endMs ||
      ownership.shotId !== shot.id || ownership.target.layerId !== event.layerId ||
      ownership.target.kind === 'expression' && (!wants('expression') || !expression || ownership.target.mouth === 'freeze-rest') ||
      ownership.target.kind === 'visibility' && !wants('effect')) {
      omissions.push({ ...origin, reason: 'unportable-event' }); continue;
    }
    try { ownedComicCuePair(project, shot, { cue: ownership.cue, target: ownership.target, reeditCueId: event.id }); }
    catch { omissions.push({ ...origin, reason: 'unportable-event' }); continue; }
    const { dialogueId, ...timing } = ownership.cue; void dialogueId;
    const base = timeArgs(slot, event.startMs, origin);
    if (expression && characterId) {
      const source = resolveExpressionVisualSource(expression);
      bindNative(base.id, characterId, 'expression', expression, source.kind === 'image' ? { kind: 'image', id: source.assetId }
        : { kind: 'animation', id: source.animationId });
    }
    captured.push({ ...base, kind: 'comic-visual', dialogueStepId: lineStep,
      requires: [lineStep], timing, target: ownership.target.kind === 'expression' && expression
        ? { kind: 'expression', preferredName: expression.name }
        : ownership.target.kind === 'visibility' ? { kind: 'visibility', visible: ownership.target.visible, scope: ownership.target.scope } : (() => { throw new Error('缺表情'); })() });
  }
  for (const prop of props) {
    if (!wants('prop')) continue;
    const initial = [...(prop.parentKeys ?? [])].reverse().find(row => row.timeMs <= input.startMs);
    const initialParent = initial ? initial.parentLayerId : prop.parentLayerId;
    if (!comic && initialParent && capturedActors.some(actor => actor.id === initialParent)) captured.push({ ...timeArgs(actorSlot.get(initialParent)!, input.startMs, piece('prop-start', prop.id, input.startMs, input.startMs, prop.id)), kind: 'prop', propSlot: propSlot.get(prop.id)! });
    for (const key of prop.parentKeys ?? []) {
      const target = key.parentLayerId ? actorSlot.get(key.parentLayerId) : undefined;
      if (comic && !cues.some(row => row.cue.parentKeys?.some(ref => ref.layerId === prop.id && ref.timeMs === key.timeMs))) continue;
      if (!target || !capturedActors.some(actor => actor.id === key.parentLayerId) || key.timeMs <= input.startMs || !within(key.timeMs)) continue;
      const cue = cues.find(row => row.cue.parentKeys?.some(ref => ref.layerId === prop.id && ref.timeMs === key.timeMs));
      captured.push({ ...timeArgs(target, key.timeMs, piece('prop-parent', prop.id, key.timeMs, key.timeMs, prop.id), cue), kind: 'prop', propSlot: propSlot.get(prop.id)! });
    }
  }
  for (const clip of shot.audioClips) {
    if (!wants('sound')) continue;
    if (!overlaps(clip.startMs, clip.endMs)) {
      if (input.audioClipIds?.includes(clip.id))
        omissions.push({ ...piece('sound', clip.id, clip.startMs, clip.endMs), reason: 'outside-selection' });
      continue;
    }
    if (comic && clip.role === 'bgm' && input.audioClipIds?.includes(clip.id)) {
      omissions.push({ ...piece('sound', clip.id, clip.startMs, clip.endMs), reason: 'unportable-event' }); continue;
    }
    if (clip.role === 'dialogue') {
      if (input.kinds && !wants('dialogue') && input.audioClipIds?.includes(clip.id))
        omissions.push({ ...piece('sound', clip.id, clip.startMs, clip.endMs), reason: 'unportable-dialogue-audio' });
      continue;
    }
    const cue = cues.find(row => row.cue.audioClipIds.includes(clip.id));
    if ((input.kinds || !cue) && !input.audioClipIds?.includes(clip.id)) continue;
    if (clip.muted || clip.volume === 0) {
      omissions.push({ ...piece('sound', clip.id, clip.startMs, clip.endMs), reason: 'muted-source' });
      continue;
    }
    if (!project.assets.some(asset => asset.id === clip.assetId && asset.kind === 'audio')) {
      omissions.push({ ...piece('sound', clip.id, clip.startMs, clip.endMs), reason: 'missing-source' });
      continue;
    }
    const cueActor = capturedActors.find(actor => actor.id === cue?.cue.sourceLayerId);
    const slot = actors.length < 2 ? 'sound' : actorSlot.get((cueActor ?? capturedActors[0]!).id)!;
    captured.push({ ...timeArgs(slot, Math.max(input.startMs, clip.startMs), piece('sound', clip.id, clip.startMs, clip.endMs), cue), kind: 'sound', assetId: clip.assetId,
      ...(actors.length < 2 && clip.role === 'bgm' ? { role: 'bgm' as const } : {}), durationMs: duration(clip.startMs, clip.endMs), sourceOffsetMs: (clip.offsetMs ?? 0) + Math.max(0, input.startMs - clip.startMs), volume: clip.volume });
  }
  for (const cue of cues) {
    if (!wants('effect')) continue;
    if (!cue.cue.layerIds.length) continue;
    if (comic) { omissions.push({ ...piece('effect', cue.cue.id, cue.clock), reason: 'unportable-event' }); continue; }
    const effect = shot.layers.find(row => generatedLayers.has(row.id) && cue.cue.layerIds.includes(row.id) && row.source.kind === 'asset');
    const assetId = effect?.source.kind === 'asset' ? effect.source.assetId : undefined;
    if (!assetId) { warnings.push(`${cue.cue.name}：特效不是可携带的位图模板，未自动提取。`); omissions.push({ ...piece('effect', cue.cue.id, cue.clock), reason: 'unportable-event' }); continue; }
    const templateSlot = cue.cue.sourceLayerId ? propSlot.get(cue.cue.sourceLayerId) : undefined;
    const anchor = cue.cue.anchorLayerId ?? cue.cue.sourceLayerId;
    const actor = (anchor && capturedActors.some(actor => actor.id === anchor) && actorSlot.get(anchor)) || (!anchor && capturedActors.length === 1 ? actorSlot.get(capturedActors[0]!.id) : undefined);
    if (!actor) { warnings.push(`${cue.cue.name}：无法确认原落点演员，未替换为其他演员。`); omissions.push({ ...piece('effect', cue.cue.id, cue.clock), reason: 'missing-source' }); continue; }
    const style = cue.cue.name.includes('闪') ? 'flash' : cue.cue.name.includes('速度线') ? 'speed-lines' : 'burst';
    const moves = shot.timelineEvents.filter(row => cue.cue.eventIds.includes(row.id) && row.type === 'move');
    const radius = moves.reduce((max, row) => row.type === 'move' ? Math.max(max, Math.hypot(row.to.x - row.from.x, row.to.y - row.from.y)) : max, 1);
    const effectEvents = shot.timelineEvents.filter(row => cue.cue.eventIds.includes(row.id));
    const onsets = effectEvents.filter(row => row.type === 'visibility' && row.visible).map(row => row.startMs);
    const onset = Math.min(...(onsets.length ? onsets : effectEvents.map(row => row.startMs)));
    if (!Number.isFinite(onset) || !within(onset) || onset >= input.endMs) {
      warnings.push(`${cue.cue.name}：特效起点不在提取区间内，未静默移到标记帧。`);
      omissions.push({ ...piece('effect', cue.cue.id, cue.clock), reason: 'unportable-event' }); continue;
    }
    const dur = effectEvents.reduce((max, row) => Math.max(max, row.endMs - onset), 42);
    captured.push({ ...timeArgs(actor, onset, piece('effect', cue.cue.id, onset, onset + dur), cue), kind: 'effect', style, radius: Math.min(radius, 2048),
      count: Math.max(1, Math.min(32, cue.cue.layerIds.length)), durationMs: Math.min(dur, input.endMs - onset), templateSlot, templateAssetId: assetId });
    if (cue.cue.cameraKeyTimes?.length && !wants('camera')) warnings.push(`${cue.cue.name}：独立运镜键留在来源工程，可在目标配方增加运镜步骤。`);
  }
  if (comic) for (const event of shot.timelineEvents) {
    if (comic.eventIds.includes(event.id) && ![...origins.values()].some(origin => origin.objectId === event.id) &&
        !comicPairIds.has(event.id) && !omissions.some(row => row.objectId === event.id))
      omissions.push({ ...eventPiece(event), reason: 'unportable-event' });
  }
  const markers = [...handoffs.values(), ...markersByDriver.values()];
  const markerById = new Map(markers.map(marker => [marker.id, marker]));
  const at = (step: EnsembleRecipeStep) => step.offsetMs + (step.syncId ? markerById.get(step.syncId)!.offsetMs : 0);
  const sorted = captured.filter(step => step.kind === 'comic-visual' || step.kind === 'comic-controller' || step.kind === 'comic-gaze' ? true : step.kind === 'camera-key' ? wants('camera') : step.kind !== 'camera' && wants(step.kind))
    .sort((a, b) => at(a) - at(b));
  if (selectedActors.length < 2 && input.kinds) {
    for (const kind of input.kinds) {
      const portable = kind === 'camera' ? 'camera-key' : kind;
      const relevant = kind === 'action' ? 'character-action' : portable;
      if (!sorted.some(step => step.kind === portable) && !omissions.some(row => row.kind === relevant))
        omissions.push({ ...piece(relevant, selectedActors[0]?.id ?? shot.id, input.startMs, input.endMs), reason: 'missing-source' });
    }
  }
  const assetsFor = (steps: readonly EnsembleRecipeStep[]) => [...new Set(steps.flatMap(step =>
    step.kind === 'sound' ? [step.assetId] : step.kind === 'dialogue' && step.audioAssetId ? [step.audioAssetId] :
      step.kind === 'effect' && step.templateAssetId ? [step.templateAssetId] : []))];
  if (!sorted.length) throw new Error('选区没有可提取并保存的步骤；未创建空配方。' +
    omissions.slice(0, OMISSIONS_PAGE_LIMIT).map(row => ` ${row.kind} · ${row.objectId} · ${row.fromMs}–${row.toMs} ms · ${row.reason}`).join('；'));
  // A portable preferredName is not the source identity. Bind the exact
  // selected native definitions and their referenced images/animations, once
  // per definition; recipe publication still does not include those sources.
  const sourceKeys = [...new Set(sorted.flatMap(step => {
    const key = nativeStep.get(step.id);
    return key ? [key] : [];
  }))];
  const selectedDefinitions = sourceKeys.map(key => [key, nativeDefinitions.get(key)!] as const);
  const nativeDependencies = selectedDefinitions.flatMap(([, source]) => source.dependency ? [source.dependency] : []);
  const closure = nativeDependencies.length ? collectProjectResourceClosure(project, nativeDependencies) : undefined;
  const sourceHash = bytesToHex(sha256(JSON.stringify([project.id, project.fps, shot, input.startMs, input.endMs, roles, markers,
    reference, comic, [...(input.kinds ?? [])].sort(), sorted.map(({ id, ...step }) => [origins.get(id), nativeStep.get(id), (step.kind === 'comic-visual' || step.kind === 'comic-gaze')
      ? { ...step, requires: step.requires?.map(key => origins.get(key)), dialogueStepId: origins.get(step.dialogueStepId) }
      : step]),
    selectedDefinitions, closure && [closure.animations, closure.assets, closure.issues],
    assetsFor(sorted).map(id => project.assets.find(row => row.id === id)), omissions])));
  if ((input.continuation && input.continuation.sourceHash !== sourceHash) ||
      (input.omissionContinuation && input.omissionContinuation.sourceHash !== sourceHash) ||
      (input.expectedSourceHash && input.expectedSourceHash !== sourceHash))
    throw new Error('来源或提取条件已变化，请重新预览，不能续取旧步骤。');
  const start = input.continuation?.offset ?? 0;
  if (!Number.isSafeInteger(start) || start < 0 || start >= sorted.length) throw new Error('没有可续取的步骤。');
  // Never split by time alone: several distinct native events may share one
  // clock. Keep exact sequence order and rebase only the portable recipe page.
  const anchorFor = (index: number) => index > 0 || at(sorted[index]!) > 60_000 ? at(sorted[index]!) : 0;
  function endFor(index: number, anchor: number) {
    let end = index;
    while (end < sorted.length && end - index < ENSEMBLE_EXTRACTION_STEP_LIMIT && at(sorted[end]!) - anchor <= 60_000) end++;
    return end;
  }
  let boundary = 0;
  while (boundary < start) boundary = endFor(boundary, anchorFor(boundary));
  if (boundary !== start) throw new Error('续取位置不是该来源的精确分批边界。');
  const anchor = anchorFor(start);
  const next = endFor(start, anchor);
  const page = sorted.slice(start, next);
  const referenceMotion = !input.kinds || page.some(step => step.kind === 'action' || step.kind === 'preset');
  const keepMarker = (marker: typeof markers[number]) => marker.offsetMs >= anchor &&
    ((!input.kinds || reference && referenceMotion) && start === 0 && next === sorted.length || page.some(step => step.syncId === marker.id));
  const usableMarkers = markers.filter(keepMarker);
  const usedMarkers = usableMarkers.slice(0, 24);
  if (usedMarkers.length < usableMarkers.length) warnings.push('同步点超出上限，后续步骤保留各自时刻。');
  if (next < sorted.length) warnings.push(`只保存此批 ${page.length} 步，尚余 ${sorted.length - next} 步，可从精确续取位置继续。`);
  if (comic && (start > 0 || next < sorted.length)) throw new Error('包袱相关步骤必须同批保存；请缩小到一个完整包袱。');
  const steps = page.map(step => {
    const keep = Math.abs(step.offsetMs) <= 60_000 && step.syncId && usedMarkers.some(marker => marker.id === step.syncId);
    return keep ? step : { ...step, syncId: undefined, offsetMs: at(step) - anchor };
  });
  const triggerEvent = comic?.occurrence.kind === 'event' ? shot.timelineEvents.find(row => row.id === comic.occurrence.id) : undefined;
  const triggerCue = comic?.occurrence.kind === 'cue' ? comicCues?.find(row => row.id === comic.occurrence.id) : undefined;
  const triggerRoleSlot = triggerEvent && (actorSlot.get(triggerEvent.layerId) ?? propSlot.get(triggerEvent.layerId));
  const ensemble = EnsembleRecipeSchema.parse({ roles, ...(comic && { comic: { sourceShotId: shot.id, trigger: comic.trigger, purpose: comic.purpose, occurrence: comic.occurrence,
      triggerOffsetMs: Number(triggerTime) - input.startMs, ...(comic.occurrence.kind === 'dialogue' && { triggerDialogueStepId: dialogueSteps.get(comic.occurrence.id) }),
      ...(triggerEvent && { triggerRoleSlot, triggerEventType: triggerEvent.type }),
      ...(triggerCue && { triggerCueDriverKind: triggerCue.driver.kind }) } }),
    markers: usedMarkers.map(marker => ({ ...marker, offsetMs: marker.offsetMs - anchor })), steps, ...(reference ? { reference, ...(input.kinds && { referenceTargets: referenceMotion ? 'motion-only' : 'evidence-only' }) } : {}) });
  const provenance = page.map((step, index) => ({ ordinal: index + start, source: origins.get(step.id)!,
    atMs: input.startMs + at(step), stepKind: step.kind }));
  const omissionOffset = input.omissionContinuation?.offset ?? 0;
  if (input.omissionContinuation && (!Number.isSafeInteger(omissionOffset) ||
      omissionOffset <= 0 || omissionOffset % OMISSIONS_PAGE_LIMIT !== 0 || omissionOffset >= omissions.length))
    throw new Error('缺项续取位置不是该来源的有效分页边界。');
  const nextOmission = omissionOffset + OMISSIONS_PAGE_LIMIT;
  const receipt = { sourceHash, stepLimit: ENSEMBLE_EXTRACTION_STEP_LIMIT, totalSteps: sorted.length,
    sourceRange: { startMs: input.startMs, endMs: input.endMs }, pageStartMs: input.startMs + anchor, pageStartOffset: start,
    provenance, remaining: next < sorted.length ? { steps: sorted.length - next, fromMs: input.startMs + at(sorted[next]!),
      toMs: input.endMs, continuation: { offset: next, sourceHash } } : null,
    omissions: omissions.sort((a, b) => a.fromMs - b.fromMs).slice(omissionOffset, nextOmission), omittedCount: omissions.length,
    omissionsPage: { offset: omissionOffset,
      continuation: nextOmission < omissions.length ? { offset: nextOmission, sourceHash } : null } };
  return { ensemble, warnings, receipt, dependencies: assetsFor(page).map(id => ({
    assetId: id, name: project.assets.find(row => row.id === id)?.name ?? null,
  })) };
}

export function extractEnsembleRecipe(project: Project, input: ExtractEnsembleInput) {
  const { ensemble, warnings, dependencies, receipt } = planEnsembleExtraction(project, input);
  const next = saveActionRecipe(project, { name: input.name, steps: [], ensemble });
  return { project: next, recipeId: next.actionRecipes!.at(-1)!.id, ensemble, warnings, dependencies, receipt };
}
