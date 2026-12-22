import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import { SceneCutEditSchema, SceneCutRequestSchema, type SceneAngle, type SceneCutEdit, type SceneCutReceipt, type SceneCutRequest } from '../models/editorialCameraCut';
import type { EditorialOccurrence, EditorialSequence } from '../models/editorialSequence';
import { ProjectSchema, type Project } from '../models/project';
import type { Shot } from '../models/shot';
import type { ShotCameraKey } from '../models/shotCamera';
import { assertShotEditable } from '../models/shotFinal';
import { editorialClock, editorialSequence, editorialView } from '../selectors/editorialClock';
import { cameraCutRelativeToSound, editorialCameraSoundReferences, sceneCutOutputClock } from '../selectors/editorialCameraSoundReferences';
import { editorialTimeForSource } from '../selectors/editorialTiming';
import { mapProjectTime } from '../selectors/projectTime';
import { prepareShotCamera } from '../shot-camera';
import { shotWithRetainedInterpolation } from '../retained-shot-interpolation';
import { frameIndexForTimeMs, frameTimeMs, resolveTimelineFrameTime } from '../timeline/frame-grid';
import { saveEditorialSequence } from './EditorialSequenceService';
import { readShotTake, shotTakeOverrides } from './RehearsalChanges';

export const SCENE_EDIT_LABELS = { comedy: '喜剧', suspense: '悬疑', action: '热血' };
export const SCENE_ANGLE_LABELS = { wide: '全景', reaction: '反应', hand: '手部特写', prop: '道具特写' };
const fingerprint = (value: unknown) => bytesToHex(sha256(new TextEncoder().encode(JSON.stringify(value))));
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
export function sceneCutPlanDigest(revision: number, input: SceneCutRequest, session: { sessionId: string; projectId: string; instanceId: number }) {
  const { sessionId, projectId, instanceId } = session;
  return fingerprint({ contract: 'camera-cut-1', revision, sessionId, projectId, instanceId, input: SceneCutRequestSchema.parse(input) });
}
const withoutCamera = (shot: Shot) => {
  const { camera, ...performance } = shot;
  void camera;
  return performance;
};

function locate(project: Project, sequenceId: string, occurrenceId: string) {
  const sequence = editorialSequence(project, sequenceId);
  if (!sequence) throw new Error('所选作品序列不存在。');
  const clock = editorialClock(editorialView(project, sequenceId));
  const span = clock.spans.find(row => row.occurrence?.id === occurrenceId);
  if (!span?.occurrence || span.reverse || span.occurrence.exchange?.gap) throw new Error('请选择明确的向前实拍引用，不使用倒放或占位。');
  const source = project.shots.find(row => row.id === span.occurrence!.shotId);
  if (!source) throw new Error('引用的镜头已缺失。');
  return { sequence, clock, span, source };
}

function angleSamplers(project: Project, source: Shot, performance: Shot, angles: SceneCutReceipt['angles']) {
  const samplers = new Map<SceneAngle, { read: ReturnType<typeof prepareShotCamera>; camera: Shot['camera']; effectiveKeys: readonly ShotCameraKey[]; moves: boolean }>();
  const lenses: { angle: SceneAngle; camera: Shot['camera'] }[] = [];
  const takeSet = project.shotTakes?.find(row => row.shotId === source.id);
  for (const angle of angles) {
    const take = takeSet?.takes.find(row => row.id === angle.takeId);
    if (angle.takeId && !take) throw new Error('所批机位方案已失效，不换用当前演法。');
    const shot = take && take.id !== takeSet?.activeId ? readShotTake(source, take.overrides) : source;
    if (!same(withoutCamera(performance), withoutCamera(shot))) {
      throw new Error('所选机位包含不同的表演、录音、台词或对象；不能作为同表演切镜。');
    }
    if (angle.angle !== 'wide' && (!shot.camera?.keys.length || (shot.camera.mode !== 'manual' && shot.camera.mode !== 'hybrid'))) {
      throw new Error(SCENE_ANGLE_LABELS[angle.angle] + '没有可用的已存机位，请选择已拍机位或补拍。');
    }
    lenses.push({ angle: angle.angle, camera: shot.camera });
    const effectiveKeys = shotWithRetainedInterpolation(shot).camera?.keys ?? [];
    samplers.set(angle.angle, { camera: shot.camera, effectiveKeys,
      read: prepareShotCamera(project, shot, 'static'),
      moves: shot.camera?.mode === 'hybrid' || shot.camera?.mode === 'speaker-focus' ||
        (shot.camera?.mode === 'manual' && effectiveKeys.length > 1) });
  }
  return { samplers, sourceCameraDigest: fingerprint({ width: project.width, height: project.height, lenses }) };
}

function cameraTrack(project: Project, location: ReturnType<typeof locate>, angles: SceneCutReceipt['angles'],
  recipe: Pick<SceneCutReceipt, 'firstAngle' | 'cuts' | 'soundNotes'>,
  existing?: { receipt: SceneCutReceipt; keys: ShotCameraKey[]; editedTimeMs: number }) {
  const { span, source } = location;
  if (span.shot.camera?.keys.some(row => row.dialogueAnchorId)) throw new Error('原摄影含对白锚定键；请先另选可安全切换的机位段。');
  const { samplers, sourceCameraDigest } = angleSamplers(project, source, span.shot, angles);
  if (existing && existing.receipt.sourceCameraDigest !== sourceCameraDigest) {
    throw new Error('已批准的来源机位已改变；保留现有切点，请重新核对机位或直接编辑原生相机键。');
  }
  const ordered = [...recipe.cuts].sort((a, b) => a.sourceTimeMs - b.sourceTimeMs);
  const unique = new Set(ordered.map(row => row.sourceTimeMs));
  if (unique.size !== ordered.length || ordered.some(row => row.sourceTimeMs <= span.sourceInMs ||
    row.sourceTimeMs >= span.sourceOutMs || resolveTimelineFrameTime(row.sourceTimeMs, source.durationMs, project.fps) !== row.sourceTimeMs)) {
    throw new Error('切点须是本引用内部的不同原始画格，不能跨出选段。');
  }
  if (recipe.soundNotes?.some(row => row.sourceTimeMs < span.sourceInMs || row.sourceTimeMs >= span.sourceOutMs))
    throw new Error('声画错开记录必须属于选择的引用。');
  if (!ordered.length) {
    const lens = samplers.get(recipe.firstAngle);
    if (!lens) throw new Error('请求的机位缺失；请改选现有机位或先补拍。');
    return { track: lens.camera ?? { mode: 'static' as const, keys: [] }, ordered, sourceCameraDigest };
  }
  const picks = [{ angle: recipe.firstAngle, sourceTimeMs: span.sourceInMs }, ...ordered];
  const before = existing && [{ angle: existing.receipt.firstAngle, sourceTimeMs: span.sourceInMs }, ...existing.receipt.cuts];
  const keys: ShotCameraKey[] = picks.flatMap(({ angle, sourceTimeMs }, index): ShotCameraKey[] => {
    const keyTimeMs = index === 0 ? 0 : sourceTimeMs;
    const endMs = picks[index + 1]?.sourceTimeMs ?? span.sourceOutMs;
    const previous = before?.findIndex(row => row.sourceTimeMs === sourceTimeMs && row.angle === angle) ?? -1;
    // Preserve an unchanged neighboring segment; changing its boundary only
    // resamples that segment from the same already-approved source.
    const fixed = existing && before && previous >= 0 && sourceTimeMs !== existing.editedTimeMs &&
      endMs === (before[previous + 1]?.sourceTimeMs ?? span.sourceOutMs)
      ? existing.keys.filter(row => row.timeMs >= keyTimeMs && row.timeMs < endMs) : [];
    if (fixed.length) return fixed;
    const lens = samplers.get(angle);
    if (!lens) throw new Error('请求的机位缺失；请改选现有机位或先补拍。');
    const pose = (time: number) => {
      const sample = lens.read(time);
      return { centerX: sample?.centerX ?? project.width / 2, centerY: sample?.centerY ?? project.height / 2,
        zoom: sample?.zoom ?? 1, rotationDeg: sample?.rotationDeg ?? 0 };
    };
    let last = pose(sourceTimeMs);
    const sampled: ShotCameraKey[] = [{ ...last, timeMs: keyTimeMs, interpolationToNext: 'step' }];
    if (!lens.moves) return sampled;
    if (lens.camera?.mode === 'manual') {
      const authored = lens.effectiveKeys;
      const cutsCurve = (left: ShotCameraKey, right: ShotCameraKey, boundary: number, atEnd: boolean) => {
        if (boundary <= left.timeMs || (atEnd ? boundary > right.timeMs : boundary >= right.timeMs)) return false;
        const changes = left.centerX !== right.centerX || left.centerY !== right.centerY ||
          left.zoom !== right.zoom || left.rotationDeg !== right.rotationDeg;
        return changes && (left.interpolationToNext !== 'step' || !!left.curveToNext?.bezier);
      };
      // A cut inside a nonconstant curve needs the bounded evaluator. A complete
      // curve, held pose, or constant segment can reuse the authored keys exactly.
      if (!authored.some((right, i) => i > 0 && (
        cutsCurve(authored[i - 1]!, right, sourceTimeMs, false) ||
        cutsCurve(authored[i - 1]!, right, endMs, true)
      ))) {
        const nativeStart = authored.find(key => key.timeMs === sourceTimeMs);
        const interior = authored.filter(key => key.timeMs > sourceTimeMs && key.timeMs < endMs);
        const native = [...(nativeStart && keyTimeMs === sourceTimeMs ? [nativeStart] :
          nativeStart ? [sampled[0]!, nativeStart] : [sampled[0]!]), ...interior];
        // The next key belongs to another lens, so the last pose must hold.
        const lastKey = native.at(-1)!;
        native[native.length - 1] = { ...lastKey, interpolationToNext: 'step', curveToNext: undefined };
        return native;
      }
    }
    const first = frameIndexForTimeMs(sourceTimeMs, project.fps);
    const endFrame = frameIndexForTimeMs(endMs, project.fps);
    if (endFrame - first > 720) throw new Error('移动机位段超过本次可保留的 720 帧；请先缩短该段再试。');
    for (let frame = first; frame <= endFrame; ++frame) {
      const timeMs = frameTimeMs(frame, project.fps);
      if (timeMs <= sourceTimeMs || timeMs >= endMs) continue;
      const next = pose(timeMs);
      if (same(last, next)) continue;
      sampled.push({ ...next, timeMs, interpolationToNext: 'step' });
      last = next;
    }
    return sampled;
  });
  return { track: { mode: 'manual' as const, keys }, ordered, sourceCameraDigest };
}

function copySequence(sequence: EditorialSequence, id: string, name: string, selected: EditorialOccurrence,
  receipt: SceneCutReceipt): EditorialSequence {
  return { ...sequence, id, name, cameraCut: receipt, occurrences: sequence.occurrences.map(row => row.id !== selected.id ? row :
    { ...row, takeId: receipt.takeId, selectionReason: undefined, selectionReasonTakeId: undefined, rehearsalDraft: undefined }) };
}

/** Approved lenses for one shared-clock, read-only angle comparison. */
export function sceneCutPreviewAngles(project: Project, sequenceId: string) {
  const receipt = editorialSequence(project, sequenceId)?.cameraCut;
  if (!receipt) return [];
  const { span, source } = locate(project, receipt.sourceSequenceId, receipt.occurrenceId);
  const { samplers, sourceCameraDigest } = angleSamplers(project, source, span.shot, receipt.angles);
  if (sourceCameraDigest !== receipt.sourceCameraDigest) throw new Error('来源机位已变化，不能按旧试剪并看。');
  return [...samplers].map(([angle, lens]) => ({ angle, cameraAt: lens.read }));
}

/** Three authored cut lists, one native source occurrence/audio schedule per version. */
export function planSceneCuts(project: Project, raw: SceneCutRequest, createId = () => crypto.randomUUID()) {
  const input = SceneCutRequestSchema.parse(raw), location = locate(project, input.sourceSequenceId, input.occurrenceId);
  const { sequence, clock, span, source } = location;
  if (!span.occurrence || source.sharedSceneLink) throw new Error('共享场景不能直接派生镜头演法。');
  assertShotEditable(project, source.id);
  const current = project.shotTakes?.find(row => row.shotId === source.id);
  const cohortId = createId(), memberIds: SceneCutReceipt['memberIds'] = [createId(), createId(), createId()];
  const liveId = current?.activeId ?? createId();
  const receipts: SceneCutReceipt[] = [], created: EditorialSequence[] = [];
  const takes = [...(current?.takes ?? [{ id: liveId, name: '原版', overrides: [] }])];
  for (const [index, variant] of input.variants.entries()) {
    const { track, ordered, sourceCameraDigest } = cameraTrack(project, location, input.angles, variant);
    const takeId = createId(), sequenceId = memberIds[index]!;
    const title = input.name.slice(0, 90) + ' · ' + SCENE_EDIT_LABELS[variant.mood];
    let takeName = title;
    for (let n = 2; takes.some(row => row.name === takeName); n++) takeName = title + ' ' + n;
    takes.push({ id: takeId, name: takeName, overrides: shotTakeOverrides(source, { ...span.shot, camera: track }) });
    const receipt: SceneCutReceipt = { ...variant, cuts: ordered, cohortId, memberIds, sourceSequenceId: sequence.id,
      occurrenceId: span.occurrence.id, shotId: source.id, takeId, angles: input.angles, durationMs: clock.durationMs, cameraDigest: fingerprint(track), sourceCameraDigest };
    receipts.push(receipt);
    created.push(copySequence(sequence, sequenceId, title, span.occurrence, receipt));
  }
  let next: Project = { ...project, shotTakes: [...(project.shotTakes ?? []).filter(row => row.shotId !== source.id),
    { shotId: source.id, activeId: liveId, takes }] };
  for (const item of created) next = saveEditorialSequence(next, item);
  loadSceneCutComparison(next, memberIds[0]);
  return { project: next, cohortId, sequenceIds: memberIds, shotId: source.id, occurrenceId: span.occurrence.id, durationMs: clock.durationMs, receipts };
}

export function locateSceneCut(project: Project, sequenceId: string, atMs: number) {
  const sequence = editorialSequence(project, sequenceId), edit = sequence?.cameraCut;
  if (!sequence || !edit) throw new Error('找不到摄影试剪。');
  const located = locate(project, sequence.id, edit.occurrenceId);
  const position = mapProjectTime(editorialView(project, sequence.id), atMs);
  const candidateMs = resolveTimelineFrameTime(position.shotLocalTimeMs, located.source.durationMs, project.fps);
  const snappedAtMs = editorialTimeForSource(located.span, candidateMs);
  const rounded = mapProjectTime(editorialView(project, sequence.id), snappedAtMs);
  const inside = position.occurrenceId === edit.occurrenceId && rounded.occurrenceId === edit.occurrenceId && !position.transition && !rounded.transition &&
    position.projectTimeMs === atMs && atMs < located.span.endMs && candidateMs > located.span.sourceInMs &&
    candidateMs < located.span.sourceOutMs && resolveTimelineFrameTime(rounded.shotLocalTimeMs, located.source.durationMs, project.fps) === candidateMs;
  return { atMs: position.projectTimeMs, shotId: position.shot?.id, occurrenceId: position.occurrenceId,
    sourceTimeMs: position.shotLocalTimeMs, ...(inside && { cutSourceTimeMs: candidateMs, cutAtMs: snappedAtMs }), editable: inside,
    durationMs: located.clock.durationMs };
}

/** Compare exact reusable native playheads, never a nearest occurrence by Shot UUID. */
export function loadSceneCutComparison(project: Project, sequenceId: string) {
  const active = editorialSequence(project, sequenceId), selected = active?.cameraCut;
  const source = selected && editorialSequence(project, selected.sourceSequenceId);
  if (!selected || !source) throw new Error('没有可核对的原版摄影试剪。');
  const originalView = editorialView(project, source.id), originalClock = editorialClock(originalView);
  const variants = selected.memberIds.map(id => {
    const seq = editorialSequence(project, id), cut = seq?.cameraCut;
    if (!seq || !cut || !project.shotTakes?.find(row => row.shotId === cut.shotId)?.takes.some(row => row.id === cut.takeId) ||
      cut.cohortId !== selected.cohortId || cut.occurrenceId !== selected.occurrenceId ||
      cut.durationMs !== originalClock.durationMs || !same(cut.memberIds, selected.memberIds) ||
      !same(seq.subtitleCues, source.subtitleCues) || !same(seq.audioMix, source.audioMix) || !same(seq.range, source.range)) {
      throw new Error('片长、混音、字幕或试剪成员已改变；不能共享同一播放钟。');
    }
    const view = editorialView(project, id), variantClock = editorialClock(view);
    const comparableOccurrence = (row: EditorialOccurrence | undefined) => row?.id !== selected.occurrenceId ? row : {
      ...row, takeId: undefined, selectionReason: undefined, selectionReasonTakeId: undefined, rehearsalDraft: undefined,
    };
    if (variantClock.durationMs !== originalClock.durationMs || variantClock.spans.length !== originalClock.spans.length ||
      !variantClock.spans.every((span, i) => {
        const baseline = originalClock.spans[i]!;
        return span.startMs === baseline.startMs && span.endMs === baseline.endMs && span.transitionMs === baseline.transitionMs &&
          span.occurrence?.id === baseline.occurrence?.id && same(comparableOccurrence(span.occurrence), comparableOccurrence(baseline.occurrence)) &&
          same(withoutCamera(span.shot), withoutCamera(baseline.shot)) &&
          (span.occurrence?.id !== selected.occurrenceId || span.occurrence?.takeId === cut.takeId);
      })) throw new Error('原引用、源时钟、录音或演员已变化；不跳到另一个同名镜头。');
    const span = variantClock.spans.find(row => row.occurrence?.id === cut.occurrenceId)!;
    const cuts = cut.cuts.map(row => ({ ...row, atMs: editorialTimeForSource(span, row.sourceTimeMs) }));
    return { id, mood: cut.mood, label: SCENE_EDIT_LABELS[cut.mood], cuts, angles: cut.angles.map(row => row.angle), soundNotes: cut.soundNotes ?? [],
      manualCameraChanged: fingerprint(span.shot.camera) !== cut.cameraDigest };
  });
  if (new Set(variants.map(row => row.mood)).size !== 3) throw new Error('三版标识发生冲突。');
  return { sourceSequenceId: source.id, durationMs: originalClock.durationMs, occurrenceId: selected.occurrenceId,
    shotId: selected.shotId, variants, sharesOriginalAudioSchedule: true, startMs: locate(project, source.id, selected.occurrenceId).span.startMs };
}

export function editSceneCut(project: Project, raw: SceneCutEdit) {
  const input = SceneCutEditSchema.parse(raw);
  const view = loadSceneCutComparison(project, input.sequenceId);
  const location = locate(project, input.sequenceId, input.occurrenceId), receipt = location.sequence.cameraCut!;
  const original = locate(project, view.sourceSequenceId, input.occurrenceId);
  const time = locateSceneCut(project, input.sequenceId, input.atMs);
  if (!time.editable || time.cutSourceTimeMs === undefined || time.occurrenceId !== receipt.occurrenceId || input.occurrenceId !== view.occurrenceId) {
    throw new Error('当前播放位置不属于指定引用的可编辑原画格；不在另一次出镜代写。');
  }
  const takeSet = project.shotTakes?.find(row => row.shotId === receipt.shotId);
  const take = takeSet?.takes.find(row => row.id === receipt.takeId);
  if (takeSet?.activeId === receipt.takeId) {
    throw new Error('这条摄影方案正在原位编辑；请直接改原生相机键，或切回其他演法再回调。');
  }
  if (!take || !location.span.shot.camera || fingerprint(location.span.shot.camera) !== receipt.cameraDigest ||
    project.editorialSequences?.some(seq => seq.occurrences.some(row => row.takeId === receipt.takeId &&
      (seq.id !== location.sequence.id || row.id !== input.occurrenceId)))) {
    throw new Error('已保存的相机被手修或复用；保留原键，改用原生相机编辑。');
  }
  if (input.replaceSourceTimeMs !== undefined && !receipt.cuts.some(row => row.sourceTimeMs === input.replaceSourceTimeMs))
    throw new Error('要回调的原切点已不存在。');
  const cuts = receipt.cuts.filter(row => row.sourceTimeMs !== (input.replaceSourceTimeMs ?? time.cutSourceTimeMs));
  const edited = { angle: input.angle, sourceTimeMs: time.cutSourceTimeMs };
  const proposed = [...cuts, edited].sort((a, b) => a.sourceTimeMs - b.sourceTimeMs);
  const { span } = original;
  const { firstVisible } = sceneCutOutputClock(span, project.fps);
  const initial = { angle: receipt.firstAngle, sourceTimeMs: span.sourceInMs };
  const originalCuts = [initial, ...receipt.cuts];
  const proposedCuts = [initial, ...proposed];
  const endOf = (items: typeof proposedCuts, index: number) => items[index + 1]?.sourceTimeMs ?? span.sourceOutMs;
  for (const [index, cut] of proposedCuts.entries()) {
    const first = firstVisible(cut.sourceTimeMs);
    if (first < firstVisible(endOf(proposedCuts, index))) continue;
    const originalIndex = originalCuts.indexOf(cut);
    if (cut === edited || (originalIndex >= 0 && first < firstVisible(endOf(originalCuts, originalIndex)))) {
      throw new Error(`这个切点会让「${SCENE_ANGLE_LABELS[cut.angle]}」没有可见画格；原切点已保留，请换一个时间。`);
    }
  }
  const { track, ordered } = cameraTrack(project, original, receipt.angles, {
    ...receipt, cuts: proposed,
  }, { receipt, keys: location.span.shot.camera.keys, editedTimeMs: time.cutSourceTimeMs });
  const updatedReceipt = { ...receipt, cuts: ordered, cameraDigest: fingerprint(track) };
  let next = ProjectSchema.parse({ ...project, shotTakes: project.shotTakes?.map(row => row.shotId !== receipt.shotId ? row : {
    ...row, takes: row.takes.map(t => t.id !== take.id ? t : { ...t, overrides: shotTakeOverrides(original.source, { ...original.span.shot, camera: track }) }),
  }) });
  next = saveEditorialSequence(next, { ...location.sequence, cameraCut: updatedReceipt });
  loadSceneCutComparison(next, input.sequenceId);
  return { project: next, sequenceId: input.sequenceId, sourceTimeMs: time.cutSourceTimeMs, occurrenceId: input.occurrenceId };
}


/** Preview-only candidate; sound remains on the original editorial schedule. */
export function reanchorSceneCutToSound(project: Project, input: {
  sequenceId: string; occurrenceId: string; cutSourceTimeMs: number; soundAtMs: number;
  soundId?: string; soundEdge?: 'start' | 'end';
  intent: 'hold' | 'sound-first' | 'picture-first';
}) {
  const comparison = loadSceneCutComparison(project, input.sequenceId);
  const original = locate(project, comparison.sourceSequenceId, input.occurrenceId);
  const cuts = comparison.variants.find(row => row.id === input.sequenceId)?.cuts ?? [];
  const index = cuts.findIndex(row => row.sourceTimeMs === input.cutSourceTimeMs);
  const cut = cuts[index];
  const sound = editorialCameraSoundReferences(project, comparison.sourceSequenceId, input.occurrenceId)
    .find(row => row.atMs === input.soundAtMs &&
      (input.soundId === undefined || row.id === input.soundId) &&
      (input.soundEdge === undefined || row.edge === input.soundEdge));
  if (comparison.occurrenceId !== input.occurrenceId || !cut || !sound) throw new Error('所选切点或原声参照已变化，请重新选择。');
  const { span } = original;
  const sourceTimeMs = cameraCutRelativeToSound(sound.atMs, project.fps, span, input.intent, {
    previousSourceTimeMs: cuts[index - 1]?.sourceTimeMs ?? span.sourceInMs,
    nextSourceTimeMs: cuts[index + 1]?.sourceTimeMs ?? span.sourceOutMs,
  });
  if (sourceTimeMs === undefined) throw new Error('相邻切点之间没有满足声画先后的可见画格；原切点已保留，请另选声音参照。');
  const result = editSceneCut(project, {
    sequenceId: input.sequenceId, occurrenceId: input.occurrenceId,
    atMs: Math.round(editorialTimeForSource(span, sourceTimeMs)), angle: cut.angle,
    replaceSourceTimeMs: input.cutSourceTimeMs,
  });
  if (result.sourceTimeMs !== sourceTimeMs) throw new Error('当前播放速率无法稳定对齐所选原始画格。');
  return result;
}
