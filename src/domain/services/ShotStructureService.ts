import { stableReceiptJson as stable } from '../scene/stable-receipt-json';
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import { SHOT_MIN_DURATION_MS } from '../constants';
import { occurrenceId, trimCompositionAudioOccurrence } from '../composition-audio-occurrences';
import { evaluateAnimationEase, insertAnimationTrackSample, sliceAnimationCurve } from '../evaluate-animation-core';
import type { EditorialOccurrence } from '../models/editorialSequence';
import type { Dialogue } from '../models/dialogue';
import { ProjectSchema, type Project } from '../models/project';
import { ShotSchema, type Shot } from '../models/shot';
import { assertShotEditable } from '../models/shotFinal';
import type { ShotCameraKey } from '../models/shotCamera';
import type { TimelineEvent } from '../models/timeline-event';
import { editorialTimeForSource, placeEditorialOccurrences } from '../selectors/editorialTiming';
import { evaluateManualCamera } from '../shot-camera';
import { ShotService } from './ShotService';
import { sequencesReferencingShot } from './EditorialSequenceService';

const signature = (shot: Shot) => bytesToHex(sha256(stable(shot)));
const persistent = new Set<TimelineEvent['type']>(['move', 'scale', 'opacity', 'expression', 'flip', 'visibility',
  'graphic-frame', 'character-part-attachment', 'character-part-order', 'character-skin']);
const crossingSupported = new Set<TimelineEvent['type']>(['move', 'scale', 'opacity', 'expression', 'flip', 'visibility', 'mouth-pose']);

function trimEvent(event: TimelineEvent, start: number, end: number, terminal: boolean): TimelineEvent | undefined {
  if (event.startMs === event.endMs) {
    if (event.startMs >= start && (event.startMs < end || terminal && event.startMs === end)) return { ...event, startMs: event.startMs - start, endMs: event.endMs - start };
    return undefined;
  }
  const from = Math.max(start, event.startMs), to = Math.min(end, event.endMs);
  if (to <= from) return undefined;
  const times = { startMs: from - start, endMs: to - start };
  if (from === event.startMs && to === event.endMs) return { ...event, ...times };
  const pct = (time: number) => (time - event.startMs) / (event.endMs - event.startMs);
  const lerp = (a: number, b: number, value: number) => a + (b - a) * value;
  if (event.type === 'move' || event.type === 'scale') {
    const value = (time: number) => ({ x: lerp(event.from.x, event.to.x, pct(time)), y: lerp(event.from.y, event.to.y, pct(time)) });
    return { ...event, ...times, from: value(from), to: value(to) };
  }
  if (event.type === 'opacity') {
    const value = (time: number) => lerp(event.from, event.to, evaluateAnimationEase(pct(time), event.easing, event.curveToNext));
    return { ...event, ...times, from: value(from), to: value(to),
      ...(event.easing !== 'linear' || event.curveToNext ? { curveToNext: sliceAnimationCurve(event.curveToNext, pct(from), pct(to)) } : {}) };
  }
  return { ...event, ...times };
}

function insertCameraBoundary(shot: Shot, keys: ShotCameraKey[], at: number): ShotCameraKey[] {
  if (!keys.length || keys.some(key => key.timeMs === at)) return keys;
  const laterIndex = keys.findIndex(key => key.timeMs > at);
  const index = laterIndex < 0 ? keys.length : laterIndex;
  const from = keys[index - 1], to = keys[index];
  const result = [...keys];
  const inserted: ShotCameraKey = { timeMs: at, ...evaluateManualCamera(shot, at), interpolationToNext: from?.interpolationToNext ?? 'step' };
  if (from && to && (from.curveToNext || from.interpolationToNext !== 'linear' && from.interpolationToNext !== 'step')) {
    const portion = (at - from.timeMs) / (to.timeMs - from.timeMs);
    result[index - 1] = { ...from, curveToNext: sliceAnimationCurve(from.curveToNext, 0, portion) };
    inserted.curveToNext = sliceAnimationCurve(from.curveToNext, portion, 1);
  }
  result.splice(index, 0, inserted);
  return result;
}

function sliceShot(shot: Shot, start: number, end: number, allocate: () => string): Shot {
  const saved = new Map<string, TimelineEvent>();
  if (start > 0) for (const event of [...shot.timelineEvents].sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs || a.id.localeCompare(b.id))) {
    if (!persistent.has(event.type) || event.startMs >= start) continue;
    const key = `${event.layerId}/${event.type}`;
    if (event.endMs > start) { saved.delete(key); continue; }
    saved.set(key, event);
  }
  const coveredAtStart = new Set(shot.timelineEvents.filter(event => event.startMs === start).map(event => `${event.layerId}/${event.type}`));
  const carry = [...saved.entries()].filter(([key]) => !coveredAtStart.has(key)).map(([, event]): TimelineEvent => {
    const base = { ...event, id: allocate(), startMs: 0, endMs: 0 };
    return base.type === 'scale' || base.type === 'opacity' || base.type === 'move' ? { ...base, from: base.to } as TimelineEvent : base;
  });
  const audioClips = shot.audioClips.flatMap(clip => {
    const a = Math.max(clip.startMs, start), b = Math.min(clip.endMs, end);
    return b > a ? [{ ...trimCompositionAudioOccurrence(clip, a, b), startMs: a - start, endMs: b - start }] : [];
  });
  const audioIds = new Set(audioClips.map(clip => clip.id));
  const dialogues = shot.dialogues.flatMap(line => {
    const a = Math.max(line.startMs, start), b = Math.min(line.endMs, end);
    if (b < a || b === a && (line.startMs !== line.endMs || line.startMs < start || line.startMs >= end)) return [];
    const sa = line.subtitleWindow && Math.max(line.subtitleWindow.startMs, start);
    const sb = line.subtitleWindow && Math.min(line.subtitleWindow.endMs, end);
    const shift = <T extends { startMs: number; endMs: number }>(value: T): T =>
      ({ ...value, startMs: value.startMs - start, endMs: value.endMs - start });
    const splice = line.voiceSplice;
    const voiceSplice = splice ? { ...splice, original: shift(splice.original),
      originalTiming: shift(splice.originalTiming), appliedTiming: shift(splice.appliedTiming), clips: splice.clips.map(shift),
      changedStartMs: splice.changedStartMs - start, changedEndMs: splice.changedEndMs - start } : undefined;
    return [{ ...line, startMs: a - start, endMs: b - start, audioClipId: line.audioClipId && audioIds.has(line.audioClipId) ? line.audioClipId : undefined,
      ...(voiceSplice ? { voiceSplice } : {}),
      subtitleWindow: sa !== undefined && sb !== undefined && sb > sa ? { startMs: sa - start, endMs: sb - start } : undefined }];
  });
  const dialogueIds = new Set(dialogues.map(row => row.id));
  const timelineEvents = [...carry, ...shot.timelineEvents.flatMap(event => {
    if (event.type === 'mouth-pose' && event.dialogueId && !dialogueIds.has(event.dialogueId)) return [];
    return trimEvent(event, start, end, end === shot.durationMs) ?? [];
  })];
  const layers = shot.layers.map(layer => {
    if (!layer.shotMotion) return layer;
    const tracks = layer.shotMotion.tracks.map(track => {
      let keys = track.keys;
      if (keys.length && keys[0]!.timeMs > start) keys = [{ ...keys[0]!, timeMs: start, interpolationToNext: 'step', dialogueAnchorId: undefined }, ...keys];
      if (keys.length) keys = insertAnimationTrackSample(insertAnimationTrackSample(keys, start), end);
      return { ...track, keys: keys.filter(key => key.timeMs >= start && key.timeMs <= end)
        .map(key => ({ ...key, timeMs: key.timeMs - start })) };
    });
    return { ...layer, shotMotion: { ...layer.shotMotion, tracks } };
  });
  const camera = shot.camera ? { ...shot.camera, keys: insertCameraBoundary(shot, insertCameraBoundary(shot, shot.camera.keys, start), end)
    .filter(key => key.timeMs >= start && key.timeMs <= end).map(key => ({ ...key, timeMs: key.timeMs - start })) } : undefined;
  const eventIds = new Set(timelineEvents.map(event => event.id));
  const dialogueAnchors = shot.dialogueAnchors?.flatMap(anchor => {
    if (!dialogueIds.has(anchor.dialogueId)) return [];
    const target = anchor.target;
    if (target.kind === 'event') return eventIds.has(target.eventId) ? [anchor] : [];
    const keys = target.kind === 'camera' ? camera?.keys ?? [] : layers.find(layer => layer.id === target.layerId)?.shotMotion?.tracks
      .filter(track => track.target.kind === 'layer').flatMap(track => track.keys) ?? [];
    const keyCount = keys.filter(key => key.dialogueAnchorId === anchor.id).length;
    return keyCount ? [{ ...anchor, target: { ...target, keyCount } }] : [];
  });
  return ShotSchema.parse({ ...shot, durationMs: end - start, dialogues, audioClips, timelineEvents, layers, camera, dialogueAnchors,
    timelineMarkers: shot.timelineMarkers?.filter(marker => marker.timeMs >= start && (marker.timeMs < end || end === shot.durationMs && marker.timeMs === end))
      .map(marker => ({ ...marker, timeMs: marker.timeMs - start })),
    creativeIntents: shot.creativeIntents?.flatMap(intent => {
      const a = Math.max(start, intent.startMs), b = Math.min(end, intent.endMs);
      return b > a ? [{ ...intent, startMs: a - start, endMs: b - start }] : [];
    }),
  });
}

function spliceBounds(line: Dialogue) {
  const splice = line.voiceSplice!;
  const ranges = [line, splice.original, splice.originalTiming, splice.appliedTiming, ...splice.clips];
  return { startMs: Math.min(splice.changedStartMs, ...ranges.map(range => range.startMs)),
    endMs: Math.max(splice.changedEndMs, ...ranges.map(range => range.endMs)) };
}

export function planShotSplit(project: Project, shotId: string, cutMs: number, operationId: string) {
  const source = project.shots.find(shot => shot.id === shotId);
  if (!source) throw new Error('找不到源镜头。');
  const references = sequencesReferencingShot(project, shotId);
  const impacts = (project.editorialSequences ?? []).flatMap(sequence => sequence.occurrences.filter(row => row.shotId === shotId)
    .map(row => ({ sequenceId: sequence.id, title: sequence.name, occurrenceId: row.id, sourceInMs: row.sourceInMs,
      sourceOutMs: row.sourceOutMs, result: row.sourceOutMs <= cutMs ? 'left' : row.sourceInMs >= cutMs ? 'right' : 'both' })));
  const issues: string[] = [];
  if (source.dialogues.some(line => {
    if (!line.voiceSplice) return false;
    const range = spliceBounds(line);
    return range.startMs < cutMs && cutMs < range.endMs;
  })) issues.push('拆分点穿过局部换录或其原录音范围。请把切点移到完整对白之外。');
  if (project.shotSplitReceipts?.some(row => row.id === operationId)) issues.push('该拆分操作已经有记录。');
  if ((project.shotSplitReceipts?.length ?? 0) >= 24) issues.push('请先合并一个已有拆分，释放可恢复记录空间。');
  if (project.shotFinals?.some(record => record.shotId === shotId)) issues.push('镜头已定稿，请先解除定稿。');
  if (!Number.isSafeInteger(cutMs) || cutMs < SHOT_MIN_DURATION_MS || source.durationMs - cutMs < SHOT_MIN_DURATION_MS)
    issues.push(`切点两侧都需要至少 ${SHOT_MIN_DURATION_MS}ms。`);
  if (source.sharedSceneLink || project.shotTakes?.some(row => row.shotId === source.id) ||
    project.shotSplitReceipts?.some(row => row.leftId === source.id || row.rightId === source.id))
    issues.push('先解除共享场景、将演法整理为单一正式镜头，或合并现有拆分。');
  if (project.editorialSequences?.some(sequence => sequence.occurrences.some(row => row.shotId === shotId &&
    (row.rate !== undefined && row.rate !== 1 || row.reverse || row.transitionIn?.durationMs && row.transitionIn.kind !== 'cut'))))
    issues.push('源镜头已有变速、倒放或过渡。请复制一版并暂用硬切，再拆合以免重叠范围发生误移。');
  if (source.retainedBeyondDuration || source.recurringRules?.length || source.effectCues?.length ||
    source.camera?.overrides?.length || source.camera?.autoFraming || source.layers.some(layer =>
      layer.parentKeys?.length || layer.depthKeys?.length || layer.source.kind === 'video' || layer.source.kind === 'composition' ||
      layer.proceduralMotion))
    issues.push('含锁定范围以外的运动、多段相机、视频、合成或效果。请先在副本处理这些轨道，避免丢失。');
  const crossing = source.timelineEvents.filter(event => event.startMs < cutMs && event.endMs > cutMs);
  for (const event of crossing) if (!crossingSupported.has(event.type) ||
    (event.type === 'move' || event.type === 'scale') && event.easing !== 'linear')
    issues.push(`切点穿过 ${event.type}（${event.startMs}–${event.endMs}ms）；移动切点以保留原曲线或动作。`);
  if (source.dialogues.some(line => line.subtitleWindow && ((line.startMs < cutMs && line.endMs > cutMs &&
    (line.subtitleWindow.startMs >= cutMs || line.subtitleWindow.endMs <= cutMs)) ||
    (line.startMs >= cutMs || line.endMs <= cutMs) && line.subtitleWindow.startMs < cutMs && line.subtitleWindow.endMs > cutMs)))
    issues.push('切点穿过独立字幕窗，只会保留一侧；请先移动切点或统一字幕窗口。');
  if (issues.length) return { project, issues, references, impacts, operationId };
  assertShotEditable(project, shotId);
  let counter = 0;
  const allocate = () => occurrenceId(operationId, [], String(++counter));
  const made = new ShotService({ createId: allocate }).duplicate(project, shotId);
  const index = project.shots.indexOf(source);
  const left = sliceShot(source, 0, cutMs, allocate);
  const duplicate = made.shots[index + 1]!;
  const right = sliceShot(duplicate, cutMs, source.durationMs, allocate);
  const rightAudioIds = new Set(right.audioClips.map(clip => clip.id));
  const leftAudioIds = new Set(left.audioClips.map(clip => clip.id));
  const splitPairs: NonNullable<Project['shotSplitReceipts']>[number]['splitPairs'] = [];
  const sequences = project.editorialSequences?.map(sequence => {
    const identities = new Map<string, string>();
    const mutes = sequence.audioMix?.mutedNativeClipIds && new Set(sequence.audioMix.mutedNativeClipIds);
    const occurrences = sequence.occurrences.flatMap(row => {
      if (row.shotId !== shotId || row.sourceOutMs <= cutMs) return [row];
      const mirrorMutes = (rightId: string, keepsLeft: boolean) => {
        if (!mutes?.size) return;
        for (const [index, clip] of source.audioClips.entries()) {
          const former = occurrenceId(row.id, [], clip.id);
          if (!mutes.has(former)) continue;
          if (!keepsLeft || !leftAudioIds.has(clip.id)) mutes.delete(former);
          const rightClipId = duplicate.audioClips[index]?.id;
          if (rightClipId && rightAudioIds.has(rightClipId)) mutes.add(occurrenceId(rightId, [], rightClipId));
        }
      };
      const rebind = { ...row, shotId: right.id, sourceInMs: Math.max(cutMs, row.sourceInMs) - cutMs, sourceOutMs: row.sourceOutMs - cutMs };
      if (row.sourceInMs >= cutMs) { mirrorMutes(row.id, false); return [rebind]; }
      const rightId = allocate();
      mirrorMutes(rightId, true);
      identities.set(row.id, rightId);
      splitPairs.push({ sequenceId: sequence.id, leftReferenceId: row.id, rightReferenceId: rightId });
      return [{ ...row, sourceOutMs: cutMs }, { ...rebind, id: rightId }];
    });
    if (mutes && mutes.size > 4096) issues.push(`作品“${sequence.name}”的出镜静音记录已满，无法安全拆分。`);
    const before = placeEditorialOccurrences(sequence.occurrences);
    const after = placeEditorialOccurrences(occurrences);
    if (before.at(-1)?.endMs !== after.at(-1)?.endMs)
      issues.push(`作品“${sequence.name}”的转场与切点相互影响。请先保留副本或改用不改变过渡范围的切点。`);
    const crossingAt = new Map(before.flatMap(placed => identities.has(placed.occurrence.id) ? [
      [placed.occurrence.id, editorialTimeForSource({ ...placed, ...placed.occurrence, rate: placed.rate, reverse: placed.reverse }, cutMs)] as const,
    ] : []));
    return { ...sequence, occurrences,
      ...(mutes && sequence.audioMix ? { audioMix: { ...sequence.audioMix, mutedNativeClipIds: [...mutes] } } : {}),
      markers: sequence.markers?.map(marker => {
      const id = marker.occurrenceId;
      return id && marker.timeMs >= (crossingAt.get(id) ?? Infinity) ? { ...marker, occurrenceId: identities.get(id) } : marker;
    }) };
  });
  if (issues.length) return { project, issues, references, impacts, operationId };
  const receipt = { id: operationId, leftId: shotId, rightId: right.id, cutMs, original: source,
    leftSignature: signature(left), rightSignature: signature(right), splitPairs };
  if (new TextEncoder().encode(stable(receipt)).byteLength > 4_000_000)
    return { project, issues: ['镜头内容超过可恢复拆分的容量。请先另存并整理复杂轨道。'], references, impacts, operationId };
  const next = ProjectSchema.parse({ ...project, updatedAt: new Date().toISOString(),
    shots: [...project.shots.slice(0, index), left, right, ...project.shots.slice(index + 1)],
    editorialSequences: sequences, shotSplitReceipts: [...(project.shotSplitReceipts ?? []), receipt] });
  return { project: next, issues, references, impacts, operationId, leftId: shotId, rightId: right.id };
}

export function planShotMerge(project: Project, operationId: string) {
  const receipt = project.shotSplitReceipts?.find(item => item.id === operationId);
  if (!receipt) throw new Error('找不到可合并的原拆分记录。');
  const leftIndex = project.shots.findIndex(row => row.id === receipt.leftId);
  const left = project.shots[leftIndex], right = project.shots[leftIndex + 1];
  const references = [...sequencesReferencingShot(project, receipt.leftId), ...sequencesReferencingShot(project, receipt.rightId)];
  const impacts: ReturnType<typeof planShotSplit>['impacts'] = [];
  const issues: string[] = [];
  if (!left || right?.id !== receipt.rightId) issues.push('原拆分段已不相邻或有缺失，请把它们重新排在一起。');
  else if (signature(left) !== receipt.leftSignature || signature(right) !== receipt.rightSignature)
    issues.push('拆分后的镜头含手工修改。保留两段，或先另存修改再合并；不会覆盖。');
  if (project.shotFinals?.some(row => row.shotId === receipt.leftId || row.shotId === receipt.rightId))
    issues.push('至少一段已定稿，请先解除定稿。');
  if (project.shotTakes?.some(row => row.shotId === receipt.leftId || row.shotId === receipt.rightId))
    issues.push('拆分后新增了独立演法，合并会丢失其归属。');
  if (issues.length) return { project, references, impacts, issues, operationId };
  // The signed split preserved native clip order on each side.
  const rightAudio = new Map(receipt.original.audioClips.filter(clip => clip.endMs > receipt.cutMs)
    .flatMap((clip, index) => right?.audioClips[index] ? [[clip.id, right.audioClips[index]!.id] as const] : []));
  const leftAudio = new Set(left?.audioClips.map(clip => clip.id));
  const sequences = project.editorialSequences?.map(sequence => {
    const remap = new Map<string, string>();
    const mutes = sequence.audioMix?.mutedNativeClipIds && new Set(sequence.audioMix.mutedNativeClipIds);
    const occurrences: EditorialOccurrence[] = [];
    for (const entry of sequence.occurrences) {
      const row = entry.shotId !== receipt.rightId ? entry : { ...entry, shotId: receipt.leftId,
        sourceInMs: entry.sourceInMs + receipt.cutMs, sourceOutMs: entry.sourceOutMs + receipt.cutMs };
      const previous = occurrences.at(-1);
      const mutedOnRight = receipt.original.audioClips.filter(clip => {
        const rightId = rightAudio.get(clip.id);
        return entry.shotId === receipt.rightId && rightId && mutes?.has(occurrenceId(entry.id, [], rightId));
      });
      const mergePreservesMutes = !mutes?.size || !previous || !receipt.original.audioClips.some(clip => {
        if (!leftAudio.has(clip.id) || !rightAudio.has(clip.id) ||
          clip.startMs >= previous.sourceOutMs || clip.endMs <= previous.sourceInMs ||
          clip.startMs >= row.sourceOutMs || clip.endMs <= row.sourceInMs) return false;
        const mutedOnLeft = mutes.has(occurrenceId(previous.id, [], clip.id));
        return mutedOnLeft !== mutedOnRight.includes(clip);
      });
      const restoreMutes = (targetId: string) => {
        if (!mutes) return;
        for (const clip of mutedOnRight) {
          mutes.delete(occurrenceId(entry.id, [], rightAudio.get(clip.id)!));
          mutes.add(occurrenceId(targetId, [], clip.id));
        }
      };
      if (previous && mergePreservesMutes && receipt.splitPairs.some(link => link.sequenceId === sequence.id && link.leftReferenceId === previous.id &&
        link.rightReferenceId === row.id) && entry.shotId === receipt.rightId && previous.shotId === receipt.leftId &&
        previous.sourceOutMs === row.sourceInMs && (previous.rate ?? 1) === 1 && (row.rate ?? 1) === 1 &&
        !previous.reverse && !row.reverse && !previous.transitionIn?.durationMs && !row.transitionIn?.durationMs &&
        previous.takeId === row.takeId && (previous.dialogueOffsetMs ?? 0) === (row.dialogueOffsetMs ?? 0) &&
        stable(previous.exchange) === stable(row.exchange)) {
        occurrences[occurrences.length - 1] = { ...previous, sourceOutMs: row.sourceOutMs };
        remap.set(row.id, previous.id);
        restoreMutes(previous.id);
      } else {
        restoreMutes(row.id);
        occurrences.push(row);
      }
    }
    return { ...sequence, occurrences,
      ...(mutes && sequence.audioMix ? { audioMix: { ...sequence.audioMix, mutedNativeClipIds: [...mutes] } } : {}),
      markers: sequence.markers?.map(marker => marker.occurrenceId && remap.has(marker.occurrenceId)
      ? { ...marker, occurrenceId: remap.get(marker.occurrenceId) } : marker) };
  });
  return { project: ProjectSchema.parse({ ...project, updatedAt: new Date().toISOString(),
    shots: [...project.shots.slice(0, leftIndex), receipt.original, ...project.shots.slice(leftIndex + 2)],
    editorialSequences: sequences, shotSplitReceipts: project.shotSplitReceipts!.filter(row => row.id !== receipt.id) }),
    references, impacts, issues, operationId, leftId: receipt.leftId, rightId: receipt.rightId };
}
