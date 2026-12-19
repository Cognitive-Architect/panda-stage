import { planEnsembleReference } from './ensemble-reference';
import type { EnsembleReferenceInput } from '../models/ensembleReference';
import { evaluatedLayerWorldMatrix } from '../layer-parent-space';
import { saveActionRecipe } from './action-recipe';
import { EnsembleRecipeSchema, type EnsembleRecipeStep } from '../models/actionRecipe';
import { effectDriverTime } from '../models/effectCue';
import type { Layer } from '../models/layer';
import type { Project } from '../models/project';
import { evaluateShotAtTime, type EvaluatedLayer } from '../evaluate-shot-at-time';

function applyPointForRole(rows: readonly EvaluatedLayer[], layer: Layer) {
  const sample = rows.find(row => row.id === layer.id);
  if (!sample) return { x: layer.x, y: layer.y };
  const world = evaluatedLayerWorldMatrix(sample);
  return { x: world.tx, y: world.ty };
}

export interface ExtractEnsembleInput {
  shotId: string;
  name: string;
  layerIds: readonly string[];
  startMs: number;
  endMs: number;
  audioClipIds?: readonly string[];
  reference?: EnsembleReferenceInput;
}

export function planEnsembleExtraction(project: Project, input: ExtractEnsembleInput, createId = () => crypto.randomUUID()) {
  const shot = project.shots.find(row => row.id === input.shotId);
  if (!shot || !Number.isSafeInteger(input.startMs) || !Number.isSafeInteger(input.endMs) ||
      input.startMs < 0 || input.endMs <= input.startMs || input.endMs > shot.durationMs) throw new Error('请选择镜头内的有效表演区间。');
  const selected = new Set(input.layerIds);
  const actors = shot.layers.filter(layer => layer.source.kind === 'character' && selected.has(layer.id));
  if (actors.length < 2 || actors.length > 8) throw new Error('请选择两到八个演员图层。');
  const within = (time: number) => time >= input.startMs && time < input.endMs;
  const overlaps = (start: number, end: number) => end >= input.startMs && start < input.endMs;
  const startPose = evaluateShotAtTime(shot, input.startMs, project);
  const origin = applyPointForRole(startPose.layers, actors[0]!) ?? { x: 0, y: 0 };
  const actorSlot = new Map(actors.map((row, i) => [row.id, `actor-${i + 1}`]));
  const warnings: string[] = [];
  const propCandidates = shot.layers.filter(layer => layer.source.kind !== 'character' && layer.source.kind !== 'control' &&
    layer.id !== shot.backgroundLayerId && (selected.has(layer.id) ||
      !input.reference && layer.parentKeys?.some(key => key.parentLayerId && actorSlot.has(key.parentLayerId) && within(key.timeMs))));
  const props = propCandidates.slice(0, 8 - actors.length);
  if (props.length < propCandidates.length) warnings.push('道具超出八槽上限，只提取能装入的选区道具。');
  const propSlot = new Map(props.map((row, i) => [row.id, `prop-${i + 1}`]));
  const offset = (layer: Layer) => {
    const p = applyPointForRole(startPose.layers, layer) ?? origin;
    return { x: Math.max(-8192, Math.min(8192, p.x - origin.x)), y: Math.max(-8192, Math.min(8192, p.y - origin.y)) };
  };
  const roles = [...actors.map(row => ({ id: actorSlot.get(row.id)!, label: row.name, kind: 'actor' as const, offset: offset(row) })),
    ...props.map(row => ({ id: propSlot.get(row.id)!, label: row.name, kind: 'prop' as const }))];
  const reference = input.reference && planEnsembleReference(project, input.reference, new Map([...actorSlot, ...propSlot]),
    new Set(actorSlot.keys()));
  const capturedActors = reference?.primarySlot ? actors.filter(actor => actorSlot.get(actor.id) === reference.primarySlot) : actors;
  if (reference) warnings.push('参考片记录保留原始取时和手标；动作仍来自选定镜头的可编辑表演，不把缺测当作动作。');
  const cues = (shot.effectCues ?? []).flatMap(cue => {
    const clock = effectDriverTime(shot, cue.driver);
    if (clock === undefined || !within(clock)) return [];
    const related = capturedActors.some(layer => cue.sourceLayerId === layer.id || cue.anchorLayerId === layer.id || cue.eventIds.some(id =>
      shot.timelineEvents.some(event => event.id === id && event.layerId === layer.id))) ||
      (cue.dialogueIds ?? []).some(id => shot.dialogues.some(line => line.id === id && !!line.speakerLayerId && actorSlot.has(line.speakerLayerId))) ||
      cue.audioClipIds.some(id => input.audioClipIds?.includes(id)) ||
      (cue.parentKeys ?? []).some(ref => propSlot.has(ref.layerId)) || !!cue.sourceLayerId && propSlot.has(cue.sourceLayerId);
    return related ? [{ cue, clock }] : [];
  }).slice(0, 24);
  const handoffs = new Map(reference?.handoffFrames.flatMap((frame, index) => {
    const offsetMs = Math.round(reference.frameTimesMs[frame - reference.source.firstFrame]! - reference.frameTimesMs[0]!);
    if (offsetMs >= input.endMs - input.startMs) {
      warnings.push(`交接原帧 ${frame + 1} 超出选中镜头区间，已保留参考但未插入同步点。`);
      return [];
    }
    return [[frame, { id: `handoff-${index + 1}`, label: `交接 · 原帧 ${frame + 1}`, offsetMs }] as const];
  }));
  const markersByDriver = new Map<string, { id: string; label: string; offsetMs: number }>();
  const groupFor = (cue: typeof cues[number]) => {
    const key = JSON.stringify(cue.cue.driver);
    let group = markersByDriver.get(key);
    if (!group) {
      group = { id: `beat-${markersByDriver.size + 1}`, label: cue.cue.name, offsetMs: cue.clock - input.startMs };
      markersByDriver.set(key, group);
    }
    return group;
  };
  const timeArgs = (slot: string, time: number, cue?: typeof cues[number]) => {
    const marker = [...handoffs.values()].find(row => row.offsetMs === time - input.startMs) ?? (cue && groupFor(cue));
    return { id: createId(), slot, offsetMs: time - input.startMs - (marker?.offsetMs ?? 0), ...(marker ? { syncId: marker.id } : {}) };
  };
  const captured: EnsembleRecipeStep[] = [];
  const duration = (a: number, b: number) => Math.max(1, Math.min(b, input.endMs) - Math.max(a, input.startMs));
  const generatedLayers = new Set(cues.flatMap(row => row.cue.layerIds));
  const templateAssets = new Set<string>();
  for (const actor of capturedActors) {
    if (actor.source.kind !== 'character') continue;
    const actorId = actor.source.characterId;
    const character = project.characters.find(row => row.id === actorId);
    const slot = actorSlot.get(actor.id)!;
    // Store formation independently of any source character or layer IDs.
    captured.push({ ...timeArgs(slot, input.startMs), kind: 'preset', presetId: 'move-to', durationMs: 42, relativeTarget: { x: 0, y: 0 } });
    for (const event of shot.timelineEvents) {
      if (event.layerId !== actor.id || !overlaps(event.startMs, event.endMs)) continue;
      const matched = cues.find(row => row.cue.eventIds.includes(event.id) || row.cue.driver.kind === 'event' && row.cue.driver.id === event.id);
      const start = Math.max(input.startMs, event.startMs);
      const base = timeArgs(slot, start, matched);
      const durationMs = duration(event.startMs, event.endMs);
      if (event.type === 'character-action') {
        const action = character?.actions?.find(row => row.id === event.actionId);
        if (!action) { warnings.push(`${actor.name}：一个动作源已找不到。`); continue; }
        if (event.startMs < input.startMs && (event.reverse || event.loop || !('kind' in action))) {
          warnings.push(`${actor.name} · ${action.name}：截断的倒放、循环或整图动作需在目标演员上重新选源区间。`);
        }
        const sourceStart = ('kind' in action && !event.reverse && !event.loop)
          ? (event.sourceStartMs ?? 0) + Math.max(0, input.startMs - event.startMs) * (event.playbackRate ?? 1)
          : event.sourceStartMs;
        captured.push({ ...base, kind: 'action', durationMs, preferredName: action.name,
          sourceStartMs: sourceStart === undefined ? undefined : Math.round(sourceStart), sourceEndMs: event.sourceEndMs,
          sourceRate: event.playbackRate, reverse: event.reverse, loop: event.loop });
      } else if (event.type === 'expression') {
        const expression = character?.expressions?.find(row => row.id === event.expressionId);
        if (expression) captured.push({ ...base, kind: 'expression', durationMs, preferredName: expression.name });
        else warnings.push(`${actor.name}：一个表情源已找不到。`);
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
      else if (event.type !== 'visibility') warnings.push(`${actor.name}：未自动提取 ${event.type} 事件。`);
    }
    for (const line of shot.dialogues) {
      if (line.speakerLayerId !== actor.id || !overlaps(line.startMs, line.endMs)) continue;
      const matching = cues.find(row => row.cue.dialogueIds?.includes(line.id) || row.cue.driver.kind === 'dialogue' && row.cue.driver.id === line.id);
      const clip = shot.audioClips.find(row => row.id === line.audioClipId);
      if (clip) templateAssets.add(clip.assetId);
      captured.push({ ...timeArgs(slot, Math.max(input.startMs, line.startMs), matching), kind: 'dialogue', text: line.text,
        durationMs: duration(line.startMs, line.endMs), audioAssetId: clip?.assetId,
        sourceOffsetMs: clip ? (clip.offsetMs ?? 0) + Math.max(0, input.startMs - clip.startMs) : undefined });
    }
  }
  for (const prop of props) {
    const initial = [...(prop.parentKeys ?? [])].reverse().find(row => row.timeMs <= input.startMs);
    const initialParent = initial ? initial.parentLayerId : prop.parentLayerId;
    if (initialParent && capturedActors.some(actor => actor.id === initialParent)) captured.push({ ...timeArgs(actorSlot.get(initialParent)!, input.startMs), kind: 'prop', propSlot: propSlot.get(prop.id)! });
    for (const key of prop.parentKeys ?? []) {
      const target = key.parentLayerId ? actorSlot.get(key.parentLayerId) : undefined;
      if (!target || !capturedActors.some(actor => actor.id === key.parentLayerId) || key.timeMs <= input.startMs || !within(key.timeMs)) continue;
      const cue = cues.find(row => row.cue.parentKeys?.some(ref => ref.layerId === prop.id && ref.timeMs === key.timeMs));
      captured.push({ ...timeArgs(target, key.timeMs, cue), kind: 'prop', propSlot: propSlot.get(prop.id)! });
    }
  }
  for (const clip of shot.audioClips) {
    if (clip.role === 'dialogue' || !overlaps(clip.startMs, clip.endMs)) continue;
    const cue = cues.find(row => row.cue.audioClipIds.includes(clip.id));
    if (!cue && !input.audioClipIds?.includes(clip.id)) continue;
    templateAssets.add(clip.assetId);
    const cueActor = capturedActors.find(actor => actor.id === cue?.cue.sourceLayerId);
    const slot = actorSlot.get((cueActor ?? capturedActors[0]!).id)!;
    captured.push({ ...timeArgs(slot, Math.max(input.startMs, clip.startMs), cue), kind: 'sound', assetId: clip.assetId,
      durationMs: duration(clip.startMs, clip.endMs), sourceOffsetMs: (clip.offsetMs ?? 0) + Math.max(0, input.startMs - clip.startMs), volume: clip.volume });
  }
  for (const cue of cues) {
    if (!cue.cue.layerIds.length) continue;
    const effect = shot.layers.find(row => generatedLayers.has(row.id) && cue.cue.layerIds.includes(row.id) && row.source.kind === 'asset');
    const assetId = effect?.source.kind === 'asset' ? effect.source.assetId : undefined;
    if (!assetId) { warnings.push(`${cue.cue.name}：特效不是可携带的位图模板，未自动提取。`); continue; }
    const templateSlot = cue.cue.sourceLayerId ? propSlot.get(cue.cue.sourceLayerId) : undefined;
    const anchor = cue.cue.anchorLayerId ?? cue.cue.sourceLayerId;
    const actor = (anchor && capturedActors.some(actor => actor.id === anchor) && actorSlot.get(anchor)) || (!anchor && capturedActors.length === 1 ? actorSlot.get(capturedActors[0]!.id) : undefined);
    if (!actor) { warnings.push(`${cue.cue.name}：无法确认原落点演员，未替换为其他演员。`); continue; }
    const style = cue.cue.name.includes('闪') ? 'flash' : cue.cue.name.includes('速度线') ? 'speed-lines' : 'burst';
    const moves = shot.timelineEvents.filter(row => cue.cue.eventIds.includes(row.id) && row.type === 'move');
    const radius = moves.reduce((max, row) => row.type === 'move' ? Math.max(max, Math.hypot(row.to.x - row.from.x, row.to.y - row.from.y)) : max, 1);
    const effectEvents = shot.timelineEvents.filter(row => cue.cue.eventIds.includes(row.id));
    const onsets = effectEvents.filter(row => row.type === 'visibility' && row.visible).map(row => row.startMs);
    const onset = Math.min(...(onsets.length ? onsets : effectEvents.map(row => row.startMs)));
    if (!Number.isFinite(onset) || !within(onset) || onset >= input.endMs) {
      warnings.push(`${cue.cue.name}：特效起点不在提取区间内，未静默移到标记帧。`); continue;
    }
    const dur = effectEvents.reduce((max, row) => Math.max(max, row.endMs - onset), 42);
    templateAssets.add(assetId);
    captured.push({ ...timeArgs(actor, onset, cue), kind: 'effect', style, radius: Math.min(radius, 2048),
      count: Math.max(1, Math.min(32, cue.cue.layerIds.length)), durationMs: Math.min(dur, input.endMs - onset), templateSlot, templateAssetId: assetId });
    if (cue.cue.cameraKeyTimes?.length) warnings.push(`${cue.cue.name}：独立运镜键留在来源工程，可在目标配方增加运镜步骤。`);
  }
  if (captured.length > 48) warnings.push('选段超出配方步骤上限，只保留最早的 48 步；可分段另提取。');
  const markers = [...handoffs.values(), ...markersByDriver.values()];
  const usedMarkers = markers.slice(0, 24);
  if (usedMarkers.length < markers.length) warnings.push('同步点超出上限，后续步骤保留各自时刻。');
  const steps = captured.sort((a, b) => a.offsetMs + (markers.find(row => row.id === a.syncId)?.offsetMs ?? 0)
    - b.offsetMs - (markers.find(row => row.id === b.syncId)?.offsetMs ?? 0)).slice(0, 48);
  const ensemble = EnsembleRecipeSchema.parse({ roles, markers: usedMarkers,
    steps: steps.map(step => step.syncId && !usedMarkers.some(marker => marker.id === step.syncId)
      ? { ...step, syncId: undefined, offsetMs: step.offsetMs + markers.find(marker => marker.id === step.syncId)!.offsetMs } : step),
    ...(reference ? { reference } : {}) });
  return { ensemble, warnings, dependencies: [...templateAssets].map(id => ({
    assetId: id, name: project.assets.find(row => row.id === id)?.name ?? null,
  })) };
}

export function extractEnsembleRecipe(project: Project, input: ExtractEnsembleInput) {
  const { ensemble, warnings, dependencies } = planEnsembleExtraction(project, input);
  const next = saveActionRecipe(project, { name: input.name, steps: [], ensemble });
  return { project: next, recipeId: next.actionRecipes!.at(-1)!.id, ensemble, warnings, dependencies };
}
