import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import { characterBoneProtectedPartIds, IDENTITY_CHARACTER_BONE_MATRIX } from '../character-bone-pose';
import { resolveCharacterPartAttachmentAtTime, resolveCharacterPartInstanceBaseSource } from '../character-part-instance';
import { resolveCharacterPartInstanceVisualSelection } from '../character-part-instance-deformation';
import { evaluateLayerPreTrackState, evaluatePreparedShotAtTime } from '../evaluate-shot-at-time';
import { effectDriverTime, type EffectRetimeAudioPolicy } from '../models/effectCue';
import type { Layer } from '../models/layer';
import type { TimelineEvent } from '../models/timeline-event';
import { ProjectSchema, type Project } from '../models/project';
import { EditorialCueRetimeBatchSchema, type EditorialCueRetimeBatch } from '../models/editorialCueRetimeBatch';
import { prepareShot } from '../prepared-shot';
import { resolveActiveSkinIdAtTime, resolveLayerCharacter } from '../selectors/layerCharacterAppearance';
import { assertShotEditable } from '../models/shotFinal';
import { stableReceiptJson } from '../scene/stable-receipt-json';
import { editorialClock, editorialSequence, editorialView, type EditorialSpan } from '../selectors/editorialClock';
import { editorialSourceTime, editorialTimeForSource } from '../selectors/editorialTiming';
import { exportFrameIndexAtOrAfter, exportFrameTimeMs, resolveExportFrameAuthoringTime } from '../timeline/frame-grid';
import { planEffectCueRetime } from './EffectCueRetimeService';
import { saveEditorialSequence } from './EditorialSequenceService';
import { readShotTake, shotTakeOverrides } from './RehearsalChanges';
import { isBatchShiftablePointEvent, type BatchShiftablePointEvent } from './TimelineEventBatchService';

const digest = (value: unknown) => bytesToHex(sha256(stableReceiptJson(value)));
type Input = { sequenceId: string; occurrenceId: string; cueId: string; deltaFrames: number; audioPolicy?: EffectRetimeAudioPolicy };

export function resolveOccurrenceExclusiveBounds(project: Project, sequenceId: string, occurrenceId: string) {
  const sequence = editorialSequence(project, sequenceId);
  const clock = editorialClock(editorialView(project, sequenceId));
  const span = clock.spans.find(row => row.occurrence?.id === occurrenceId);
  const picked = span?.occurrence;
  const original = project.shots.find(row => row.id === picked?.shotId);
  if (!sequence || !span || !picked || !original) throw new Error('未找到指定出镜；不按源镜自动选择。');
  if (picked.exchange?.gap) throw new Error('剪辑交换占位不含可改时的正式出镜；原版保留。');
  assertShotEditable(project, original.id);
  const existing = project.shotTakes?.find(row => row.shotId === original.id);
  if (picked.takeId && !existing?.takes.some(take => take.id === picked.takeId))
    throw new Error('已选演法不可用；不改用源镜。');
  if (sequence.reveals?.some(reveal => [reveal.happens, ...reveal.knowledge.map(row => row.at),
    ...reveal.reactions.map(row => row.at), ...reveal.evidence.map(row => row.at)].some(point =>
      point.kind === 'driver' && point.occurrenceId === picked.id)))
    throw new Error('所选出镜已有观众信息接点，请用原接点编辑入口。');
  if (span.reverse || picked.rehearsalDraft || picked.selectionReason || picked.selectionReasonTakeId || picked.pickupSelection || sequence.cameraCut || span.shot.sharedSceneLink)
    throw new Error('反放、关联演法、机位对照或共享场景需用其原编辑入口。');
  const soleStart = span.startMs + span.transitionMs;
  const soleEnd = Math.min(span.endMs, clock.spans[span.index + 1]?.startMs ?? span.endMs);
  // Any source millisecond also sampled on either overlap's side is not exclusively owned.
  const sourceMin = soleStart === span.startMs ? span.sourceInMs : editorialSourceTime(span, soleStart - 1) + 1;
  const sourceMax = soleEnd === span.endMs ? span.sourceOutMs : editorialSourceTime(span, soleEnd);
  return { sequence, clock, span, picked, original, existing, soleStart, soleEnd, sourceMin, sourceMax };
}

/** Find the first editing frame that samples this source time, including millisecond rounding. */
export function editingFrameForSource(span: EditorialSpan, sourceMs: number, fps: number) {
  const sample = (frame: number) => exportFrameTimeMs(frame, fps);
  const sourceAt = (frame: number) => editorialSourceTime(span, sample(frame));
  let frame = exportFrameIndexAtOrAfter(editorialTimeForSource(span, sourceMs), fps);
  while (frame > 0 && sample(frame - 1) >= span.startMs && sourceAt(frame - 1) >= sourceMs) frame--;
  while (sample(frame) < span.endMs && sourceAt(frame) < sourceMs) frame++;
  return frame;
}

export function planEditorialCueRetime(project: Project, input: Input, createId = () => crypto.randomUUID(), retainSelection = true) {
  const { sequence, clock, span, picked, original, existing, soleStart, soleEnd, sourceMin, sourceMax } =
    resolveOccurrenceExclusiveBounds(project, input.sequenceId, input.occurrenceId);
  if (!Number.isSafeInteger(input.deltaFrames) || Math.abs(input.deltaFrames) > 240 || !input.deltaFrames)
    throw new Error('请输入非零的作品编辑帧偏移（最多 240 帧）。');
  const cue = span.shot.effectCues?.find(row => row.id === input.cueId);
  const fromMs = cue && effectDriverTime(span.shot, cue.driver);
  const inside = (time: number) => time >= span.sourceInMs && time < span.sourceOutMs;
  if (!cue || fromMs === undefined || !inside(fromMs)) throw new Error('接点不在所选出镜的裁切范围内。');
  const sample = (frame: number) => exportFrameTimeMs(frame, project.fps);
  const sourceAt = (frame: number) => editorialSourceTime(span, sample(frame));
  const sole = (frame: number) => frame >= 0 && sample(frame) >= span.startMs && sample(frame) < span.endMs &&
    !clock.spans.some(other => other !== span && sample(frame) >= other.startMs && sample(frame) < other.endMs);
  const fromFrame = editingFrameForSource(span, fromMs, project.fps);
  const toFrame = fromFrame + input.deltaFrames;
  if (!sole(fromFrame) || !sole(toFrame)) throw new Error('成片帧越过切点或落在转场重叠内；原演法保留。');
  const toMs = sourceAt(toFrame);
  if (!inside(toMs) || toMs === fromMs || toFrame > 0 && sample(toFrame - 1) >= span.startMs && sourceAt(toFrame - 1) >= toMs)
    throw new Error('目标成片帧不能单独映射为新的接点；原演法保留。');
  const working = span.shot === original ? project : { ...project,
    shots: project.shots.map(row => row.id === original.id ? span.shot : row) };
  const native = planEffectCueRetime(working, original.id, input.cueId, toMs, input.audioPolicy);
  if (native.receipt.conflicts.length || !native.receipt.changed)
    throw new Error(native.receipt.conflicts[0] ?? '原生接点未改变。');
  const alternate = native.project.shots.find(row => row.id === original.id)!;
  const exclusive = (entry: { startMs: number; endMs: number }) =>
    entry.startMs >= sourceMin && entry.startMs < sourceMax && entry.endMs <= sourceMax;

  const windowsSafe = <T extends { id: string; startMs: number; endMs: number }>(before: readonly T[], after: readonly T[]) => {
    if (before.length !== after.length) return false;
    const byId = new Map(after.map(row => [row.id, row]));
    return before.every(prior => {
      const next = byId.get(prior.id);
      return !!next && (stableReceiptJson(prior) === stableReceiptJson(next) || exclusive(prior) && exclusive(next));
    });
  };
  const hasIncomingOverlap = soleStart > span.startMs;
  const hasOutgoingOverlap = soleEnd < span.endMs;
  const timeInExclusive = (timeMs: number) => timeMs >= sourceMin && timeMs < sourceMax;
  const layersSafe = (before: readonly Layer[], after: readonly Layer[]) => {
    if (before.length !== after.length) return false;
    return before.every((prior, index) => {
      const next = after[index]!;
      if (prior.id !== next.id) return false;
      if (stableReceiptJson(prior) === stableReceiptJson(next)) return true;
      // Keep startTimeMs, static transforms, parent/attachments, and all key values unchanged;
      // only allow pure shotMotion key-time shifts whose adjacent segments stay off transition overlaps.
      if (prior.startTimeMs !== next.startTimeMs) return false;
      const stripTime = (layer: Layer) => ({
        ...layer,
        shotMotion: layer.shotMotion
          ? {
              ...layer.shotMotion,
              tracks: layer.shotMotion.tracks.map(track => ({
                ...track,
                keys: track.keys.map(key => ({ ...key, timeMs: 0 })),
              })),
            }
          : undefined,
      });
      if (stableReceiptJson(stripTime(prior)) !== stableReceiptJson(stripTime(next))) return false;
      const priorTracks = prior.shotMotion?.tracks ?? [];
      const nextTracks = next.shotMotion?.tracks ?? [];
      return priorTracks.every((track, t) => {
        const nextTrack = nextTracks[t]!;
        return track.keys.every((key, k) => {
          const nextKey = nextTrack.keys[k]!;
          if (key.timeMs === nextKey.timeMs) return true;
          if (!timeInExclusive(key.timeMs) || !timeInExclusive(nextKey.timeMs)) return false;
          const prevKey = track.keys[k - 1];
          const followKey = track.keys[k + 1];
          if (hasIncomingOverlap && prevKey && prevKey.timeMs < sourceMin && prevKey.interpolationToNext !== 'step') return false;
          if (hasOutgoingOverlap && followKey && followKey.timeMs >= sourceMax && key.interpolationToNext !== 'step') return false;
          return true;
        });
      });
    });
  };
  // Allow pure motion key-time shifts strictly isolated from transition overlaps;
  // static transforms, attachments, parentKeys and camera changes keep their own scope.
  if (!layersSafe(span.shot.layers, alternate.layers) ||
      stableReceiptJson(alternate.camera) !== stableReceiptJson(span.shot.camera) ||
      !windowsSafe(span.shot.timelineEvents, alternate.timelineEvents) || !windowsSafe(span.shot.audioClips, alternate.audioClips))
    throw new Error('关联内容越过裁切／转场独占范围，或需单独调整图层、挂接或相机；原演法保留。');
  const set = existing ?? { shotId: original.id, activeId: createId(), takes: [] };
  const takes = set.takes.length ? set.takes : [{ id: set.activeId, name: '原版', overrides: [] }];
  const takeId = createId();
  const label = '接点改时 · 第 ' + (span.index + 1) + ' 段';
  let name = label;
  for (let i = 2; takes.some(row => row.name === name); i++) name = label + ' ' + i;
  const withTake = { ...project, shotTakes: [...(project.shotTakes ?? []).filter(row => row.shotId !== original.id),
    { ...set, takes: [...takes, { id: takeId, name, overrides: shotTakeOverrides(original, alternate) }] }] };
  const take = withTake.shotTakes.at(-1)!.takes.find(row => row.id === takeId)!;
  const selection = { sequenceId: sequence.id, occurrenceId: picked.id, takeId, previousTakeId: picked.takeId,
    activeTakeId: set.activeId, takeDigest: digest(take.overrides),
    priorDigest: digest([original, span.shot, project.fps, span.startMs, span.endMs, soleStart, soleEnd, sourceMin, sourceMax, picked.sourceInMs, picked.sourceOutMs, picked.rate, picked.reverse, picked.transitionIn, picked.dialogueOffsetMs]) };
  const result = saveEditorialSequence(withTake, { ...sequence,
    occurrences: sequence.occurrences.map(row => row.id === picked.id ? { ...row, takeId, cueRetimeSelection: retainSelection ? selection : undefined } : row) });
  return { project: result, takeId, receipt: { ...native.receipt, sequenceId: sequence.id, occurrenceId: picked.id, shotId: original.id,
    fromFrame, toFrame, frameClock: 'project-editing' as const, fps: project.fps, rate: span.rate, previousTakeId: picked.takeId ?? null } };
}

type BatchPlanRow = ReturnType<typeof planEditorialCueRetime>['receipt'] & { fixedOmitted: number; followingOmitted: number };
const MAX_BATCH_PREVIEW_FOLLOWERS = 24;
type Sweep = { kind: 'event' | 'audio' | 'marker'; id: string; startFrame: number; endFrame: number };
type BatchConflict = { step: number; occurrenceId: string; cueId: string;
  kind: 'native' | 'protected-frame' | 'shared-change'; message: string;
  sweep?: Sweep; protectedFrame?: NonNullable<EditorialCueRetimeBatch['protectedFrames']>[number] };
const protectionOrder = ['approved-cut', 'original-voice', 'support', 'manual-edit'];

/** Withdraw only the reviewed occurrence pin, retaining both native takes. */
export function withdrawEditorialCueRetime(project: Project, sequenceId: string, occurrenceId: string, expectedTakeId: string) {
  const sequence = editorialSequence(project, sequenceId);
  const row = sequence?.occurrences.find(item => item.id === occurrenceId);
  const selection = row?.cueRetimeSelection;
  const original = project.shots.find(shot => shot.id === row?.shotId);
  const set = project.shotTakes?.find(item => item.shotId === original?.id);
  const take = set?.takes.find(item => item.id === expectedTakeId);
  if (!sequence || !row || !selection || !original || !set || !take ||
      row.takeId !== expectedTakeId || selection.takeId !== expectedTakeId || selection.sequenceId !== sequenceId ||
      selection.occurrenceId !== occurrenceId || row.selectionReason || row.selectionReasonTakeId || row.rehearsalDraft || row.pickupSelection ||
      set.activeId !== selection.activeTakeId || digest(take.overrides) !== selection.takeDigest)
    throw Error('改时记录、已选演法或后续独立编辑已变化；保留当前演法。');
  const { span, soleStart, soleEnd, sourceMin, sourceMax } = resolveOccurrenceExclusiveBounds(project, sequenceId, occurrenceId);
  const prior = selection.previousTakeId && set.takes.find(item => item.id === selection.previousTakeId);
  if (selection.previousTakeId && !prior) throw Error('原演法已不可用；保留当前演法。');
  const effective = prior && prior.id !== set.activeId ? readShotTake(original, prior.overrides) : original;
  if (digest([original, effective, project.fps, span.startMs, span.endMs, soleStart, soleEnd, sourceMin, sourceMax, row.sourceInMs, row.sourceOutMs, row.rate, row.reverse, row.transitionIn, row.dialogueOffsetMs]) !== selection.priorDigest)
    throw Error('源镜、原演法或出镜裁切已改变；保留当前演法，重新比较。');
  return saveEditorialSequence(project, { ...sequence,
    occurrences: sequence.occurrences.map(item => item.id !== occurrenceId ? item :
      { ...item, takeId: selection.previousTakeId, cueRetimeSelection: undefined }) });
}

function partVisualAt(project: Project, layer: Layer, partId: string, events: readonly TimelineEvent[], timeMs: number) {
  const source = layer.source;
  if (source.kind !== 'character') return;
  const raw = project.characters.find(row => row.id === source.characterId);
  const character = resolveLayerCharacter(project, layer, resolveActiveSkinIdAtTime(raw, layer, events, timeMs));
  if (character?.mode !== 'adaptive-parts' || characterBoneProtectedPartIds(character).has(partId)) return;
  const key = resolveCharacterPartAttachmentAtTime(events, layer.id, partId, timeMs);
  const { visual } = resolveCharacterPartInstanceVisualSelection(project, layer, character, partId, key);
  // A reset, an absent key and an explicit replacement can select the same art.
  return stableReceiptJson(visual ?? {
    source: resolveCharacterPartInstanceBaseSource(layer, character, partId), alignment: IDENTITY_CHARACTER_BONE_MATRIX,
  });
}

function retimeSweeps(project: Project, span: EditorialSpan, after: EditorialSpan, protectedFrames: NonNullable<EditorialCueRetimeBatch['protectedFrames']>) {
  const fps = project.fps;
  const time = (localMs: number) => editorialTimeForSource(span, localMs);
  const ceiling = (timeMs: number) => exportFrameIndexAtOrAfter(timeMs, fps);
  const sample = (frame: number) => exportFrameTimeMs(frame, fps);
  const firstFrame = ceiling(span.startMs), afterLastFrame = ceiling(span.endMs);
  // Forward takes have a monotonic source clock. Search actual output samples
  // rather than rounding a source boundary back to an editorial millisecond.
  const firstSampleAtSource = (sourceMs: number, authoringClock = false) => {
    let lo = firstFrame, hi = afterLastFrame;
    while (lo < hi) {
      const frame = lo + Math.floor((hi - lo) / 2);
      const source = editorialSourceTime(span, sample(frame));
      if ((authoringClock ? resolveExportFrameAuthoringTime(source, span.shot.durationMs) : source) < sourceMs) lo = frame + 1;
      else hi = frame;
    }
    return lo;
  };
  const timed = <T extends { id: string }>(kind: Sweep['kind'], before: readonly T[], updated: readonly T[],
    limits: (row: T) => [number, number]) => {
    const next = new Map(updated.map(row => [row.id, row]));
    return before.flatMap(prior => {
      const row = next.get(prior.id);
      if (!row || stableReceiptJson(row) === stableReceiptJson(prior)) return [];
      const [a, b] = limits(prior), [c, d] = limits(row);
      const sourceStart = Math.min(a, c), sourceEnd = Math.max(b, d);
      const startMs = time(sourceStart), firstAtOrAfter = ceiling(startMs);
      // Keep coverage for sounds/markers between samples. For a visual event,
      // also cover every formal sample before the exclusive source end.
      const intervalStart = sample(firstAtOrAfter) > startMs ? firstAtOrAfter - 1 : firstAtOrAfter;
      const startFrame = kind === 'event' ? Math.min(intervalStart, firstSampleAtSource(sourceStart)) : intervalStart;
      const intervalEnd = ceiling(time(sourceEnd));
      const endFrame = kind === 'event' ? Math.max(intervalEnd, firstSampleAtSource(sourceEnd)) : intervalEnd;
      return [{ kind, id: row.id, startFrame, endFrame: Math.max(startFrame + 1, endFrame) }];
    });
  };
  const moved = [
    // A shake is still evaluated at its authored end; convert it to an
    // exclusive upper bound for searching integer source samples.
    ...timed('event', span.shot.timelineEvents, after.shot.timelineEvents,
      row => [row.startMs, row.endMs + (row.type === 'shake' ? 1 : 0)]),
    ...timed('audio', span.shot.audioClips, after.shot.audioClips, row => [row.startMs, row.endMs]),
    ...timed('marker', span.shot.timelineMarkers ?? [], after.shot.timelineMarkers ?? [], row => [row.timeMs, row.timeMs + 1]),
  ];
  const persistentSwitches: Sweep[] = [];
  if (protectedFrames.length) {
    const movedSwitches = new Map<string, BatchShiftablePointEvent>();
    const movedEventIds = new Set(moved.filter(row => row.kind === 'event').map(row => row.id));
    for (const event of span.shot.timelineEvents) {
      if (isBatchShiftablePointEvent(event) && movedEventIds.has(event.id)) {
        const channel = event.layerId + ':' + event.type + (event.type === 'character-part-attachment' ? ':' + event.partId : '');
        if (!movedSwitches.has(channel)) movedSwitches.set(channel, event);
      }
    }
    for (const event of movedSwitches.values()) {
      const { layerId, id, type } = event;
      const layer = span.shot.layers.find(row => row.id === layerId);
      if (!layer) continue;
      const switches = (shot: EditorialSpan['shot']) =>
        shot.timelineEvents.filter(row => row.layerId === layerId && (event.type === 'character-part-attachment'
          ? row.type === 'character-skin' || row.type === 'character-part-attachment' && row.partId === event.partId
          : row.type === type));
      const before = switches(span.shot), updated = switches(after.shot);
      const afterLayer = after.shot.layers.find(row => row.id === layerId) ?? layer;
      const character = type === 'expression' ? resolveLayerCharacter(project, layer) : undefined;
      if (character?.mode === 'adaptive-parts' && character.controllers?.some(row => row.samples.some(value => value.expressionId))) {
        // A controller can take over exactly when an authored expression
        // expires, even when the authored/base expression IDs are equal.
        const prepared = prepareShot(project, span.shot), proposed = prepareShot(project, after.shot);
        for (const range of protectedFrames) {
          for (let frame = Math.max(firstFrame, range.startFrame); frame < Math.min(afterLastFrame, range.endFrame); frame++) {
            const time = editorialSourceTime(span, sample(frame));
            const options = { graphicFrameTimeMs: resolveExportFrameAuthoringTime(time, span.shot.durationMs) };
            const expression = (shot: typeof prepared) => evaluatePreparedShotAtTime(shot, time, options)
              .layers.find(row => row.id === layerId)?.currentExpressionId;
            if (expression(prepared) === expression(proposed)) continue;
            persistentSwitches.push({ kind: 'event', id, startFrame: frame, endFrame: frame + 1 });
            break;
          }
        }
        continue;
      }
      const bakeIds = new Set([...before, ...updated].flatMap(event =>
        event.type === 'expression' && event.localControllerBakeId ? [event.localControllerBakeId] : []));
      const bakeBoundaries = [...(layer.controllerUnboundRanges ?? []), ...(afterLayer.controllerUnboundRanges ?? [])]
        .filter(range => bakeIds.has(range.controllerId)).flatMap(range => [range.startMs, range.endMs + 1]);
      // Layer switches persist after the key's nominal interval. Compare the native
      // channel at both clocks' breakpoints, including the remaining clip tail.
      const boundaries = [...new Set([firstFrame, afterLastFrame, ...[...[...before, ...updated].map(row => row.startMs), ...bakeBoundaries].flatMap(timeMs =>
        [firstSampleAtSource(timeMs), firstSampleAtSource(timeMs, true)])])].sort((a, b) => a - b);
      for (let index = 0; index + 1 < boundaries.length; index++) {
        const startFrame = boundaries[index]!, endFrame = boundaries[index + 1]!;
        const time = editorialSourceTime(span, sample(startFrame));
        const graphicTime = resolveExportFrameAuthoringTime(time, span.shot.durationMs);
        const valueAt = (shot: EditorialSpan['shot'], target: Layer, keys: typeof before) => {
          if (event.type === 'character-part-attachment') return partVisualAt(project, target, event.partId, keys, graphicTime);
          const field = type === 'visibility' ? 'visible' : type === 'flip' ? 'flipX' : 'currentExpressionId';
          return evaluateLayerPreTrackState(shot, target, time, project, keys, graphicTime)[field];
        };
        if (valueAt(span.shot, layer, before) !== valueAt(after.shot, afterLayer, updated)) {
          const previous = persistentSwitches.at(-1);
          if (previous?.id === id && previous.endFrame === startFrame) previous.endFrame = endFrame;
          else persistentSwitches.push({ kind: 'event', id, startFrame, endFrame });
        }
      }
    }
  }
  return { moved, persistentSwitches };
}

/** Rehearse explicit native moves in order, publish exactly one complete candidate, or keep the original. */
export function planEditorialCueRetimeBatch(project: Project, raw: EditorialCueRetimeBatch) {
  const input = EditorialCueRetimeBatchSchema.parse(raw);
  const view = editorialView(project, input.sequenceId);
  const durationMs = editorialClock(view).durationMs;
  const totalFrames = exportFrameIndexAtOrAfter(durationMs, project.fps);
  const protectedFrames = [...input.protectedFrames ?? []].sort((a, b) =>
    protectionOrder.indexOf(a.reason) - protectionOrder.indexOf(b.reason) || a.startFrame - b.startFrame);
  if (protectedFrames.some(range => range.endFrame > totalFrames))
    throw new Error('导演声明的保护区超出作品帧范围，未改动。');
  const touched = new Set<string>();
  const createdTakes = new Set<string>();
  const finalTakes = new Map<string, string>();
  const priorTakes = new Map<string, string | null>();
  const rows: BatchPlanRow[] = [];
  let draft = project;
  for (const [index, step] of input.steps.entries()) {
    const at = { step: index + 1, occurrenceId: step.occurrenceId, cueId: step.cueId };
    const blocked = (conflict: BatchConflict) => ({
      project,
      receipt: { status: 'blocked' as const, sequenceId: input.sequenceId, fps: project.fps,
        declaredProtectedFrames: protectedFrames, checkedSteps: rows.length, conflict },
    });
    try {
      const current = editorialClock(editorialView(draft, input.sequenceId)).spans
        .find(row => row.occurrence?.id === step.occurrenceId);
      const plan = planEditorialCueRetime(draft, { ...step, sequenceId: input.sequenceId }, undefined, false);
      const after = editorialClock(editorialView(plan.project, input.sequenceId)).spans
        .find(row => row.occurrence?.id === step.occurrenceId);
      if (!current || !after) throw new Error('该出镜已不可核对。');
      if (stableReceiptJson(current.shot.dialogues) !== stableReceiptJson(after.shot.dialogues) ||
          stableReceiptJson(current.shot.dialogueAnchors) !== stableReceiptJson(after.shot.dialogueAnchors))
        throw new Error('正式对白或锚点会变化；未移动。');
      const { moved: sweeps, persistentSwitches } = retimeSweeps(draft, current, after, protectedFrames);
      if (!sweeps.length) throw new Error('未核对到正式接点内容的移动。');
      const protectionSweeps = [...sweeps, ...persistentSwitches];
      for (const protectedFrame of protectedFrames) {
        const sweep = protectionSweeps.find(row => row.startFrame < protectedFrame.endFrame && protectedFrame.startFrame < row.endFrame);
        if (sweep) return blocked({ ...at, kind: 'protected-frame', sweep, protectedFrame,
          message: '移动会经过导演声明的保护区，原版和未采纳动作均保留。' });
      }
      for (const sweep of sweeps) {
        const key = step.occurrenceId + ':' + sweep.kind + ':' + sweep.id;
        if (touched.has(key)) return blocked({ ...at, kind: 'shared-change', sweep,
          message: '两个接点会改同一段关联内容；未按顺序叠加。' });
        touched.add(key);
      }
      if (!priorTakes.has(step.occurrenceId)) priorTakes.set(step.occurrenceId, plan.receipt.previousTakeId);
      const { fixed, following, ...receipt } = plan.receipt;
      rows.push({ ...receipt, previousTakeId: priorTakes.get(step.occurrenceId)!,
        fixed: fixed.slice(0, MAX_BATCH_PREVIEW_FOLLOWERS), following: following.slice(0, MAX_BATCH_PREVIEW_FOLLOWERS),
        fixedOmitted: Math.max(0, fixed.length - MAX_BATCH_PREVIEW_FOLLOWERS),
        followingOmitted: Math.max(0, following.length - MAX_BATCH_PREVIEW_FOLLOWERS) });
      draft = plan.project;
      createdTakes.add(plan.takeId);
      finalTakes.set(step.occurrenceId, plan.takeId);
    } catch (error) {
      return blocked({ ...at, kind: 'native', message: (error instanceof Error ? error.message : String(error)).slice(0, 600) });
    }
  }
  // The native single-occurrence planner makes a Take for each step. Keep only
  // the final candidate for each occurrence, plus every pre-existing Take.
  const used = new Set(finalTakes.values());
  const candidate = ProjectSchema.parse({ ...draft, shotTakes: draft.shotTakes?.map(set => ({
    ...set, takes: set.takes.filter(take => !createdTakes.has(take.id) || used.has(take.id)),
  })) });
  return { project: candidate, receipt: { status: 'ready' as const, sequenceId: input.sequenceId, fps: project.fps,
    declaredProtectedFrames: protectedFrames, checkedSteps: rows.length, steps: rows,
    takes: [...finalTakes].map(([occurrenceId, takeId]) => ({ occurrenceId, takeId })) } };
}
