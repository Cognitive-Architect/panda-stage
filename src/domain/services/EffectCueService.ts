import { validateProjectEdit } from '../editor-project-edit';
import { evaluateManualCamera, setShotCameraKey } from '../shot-camera';
import type { Project, Shot } from '../models';
import { assertShotEditable } from '../models/shotFinal';
import { effectDriverTime, normalizeEffectCues, FootContactEditSchema, type FootContact, type FootContactEdit, type EffectCue, type EffectDriver } from '../models/effectCue';
import { frameIndexForTimeMs, frameTimeMs, resolveTimelineFrameTime } from '../timeline/frame-grid';
import { evaluateShotAtTime } from '../evaluate-shot-at-time';
import { LayerService, type RadialBurstInput } from './LayerService';
import { isAirborneFootContactPhase, summarizeFootSupportTimeline } from './FootContactAlignment';

const update = (project: Project, shot: Shot) =>
  validateProjectEdit(project, { ...project, shots: project.shots.map(row => row.id === shot.id ? shot : row), updatedAt: new Date().toISOString() });
const findShot = (project: Project, id: string) => {
  const shot = project.shots.find(row => row.id === id);
  if (!shot) throw new Error('找不到用于特效关联的镜头。');
  return shot;
};
const available = (shot: Shot, timeMs: number) => {
  if (!Number.isSafeInteger(timeMs) || timeMs < 0 || timeMs > shot.durationMs) throw new Error('特效关联超出镜头范围；本次编辑未保存。');
  return timeMs;
};

export function setEffectMarker(project: Project, shotId: string, input: { id?: string; name: string; timeMs: number },
  createId: () => string = () => crypto.randomUUID()) {
  const shot = findShot(project, shotId);
  const prior = shot.timelineMarkers?.find(row => row.id === input.id);
  if (prior?.footContact) throw new Error('请用落脚标定来移动或修正此标记。');
  const marker = { ...prior, ...input, id: input.id ?? createId(), timeMs: available(shot, input.timeMs) };
  if (input.id && !shot.timelineMarkers?.some(row => row.id === input.id)) throw new Error('时间标记已找不到。');
  return { marker, project: update(project, { ...shot, timelineMarkers: [...(shot.timelineMarkers ?? []).filter(row => row.id !== marker.id), marker] }) };
}

export const footContactPhaseLabel = {
  support: '承重', 'heel-lift': '抬跟', 'lift-off': '离地', passing: '经过', landing: '落脚', pause: '停顿',
} as const;

export function setFootContactMarker(project: Project, shotId: string, input: FootContactEdit) {
  const { frame: requestedFrame, alignment, range, markerId, clearPoints, clearIntentionalAirborne, ...requestedContact } = FootContactEditSchema.parse(input);
  const { frame: sourceFrame, fps } = requestedContact.source;
  const elapsedSourceMs = ((sourceFrame - (alignment?.sourceStartFrame ?? 0)) / fps) * 1000;
  if (!Number.isFinite(elapsedSourceMs) || (requestedFrame === undefined && elapsedSourceMs < 0)) {
    throw new Error('参考帧无法按已知时间对齐。');
  }
  const aligned = (alignment?.shotStartFrame ?? 0) + frameIndexForTimeMs(elapsedSourceMs, project.fps);
  const sourceAlignedFrame = elapsedSourceMs >= 0 && Number.isSafeInteger(aligned) ? aligned : null;
  const frame = requestedFrame ?? sourceAlignedFrame;
  if (frame === null || !Number.isSafeInteger(frame)) throw new Error('参考帧超出可编辑时间范围。');
  const shot = findShot(project, shotId);
  const layer = shot.layers.find(row => row.id === requestedContact.layerId);
  if (!layer || layer.source.kind !== 'character' || layer.locked) throw new Error('请选择可编辑的角色图层。');
  if (range.first > frame || frame > range.last || frameTimeMs(range.last, project.fps) >= shot.durationMs) {
    throw new Error('落脚帧不在所选镜头范围内。');
  }
  const markers = shot.timelineMarkers ?? [];
  const old = markers.find(row => row.id === markerId);
  if (markerId && (!old?.footContact || old.footContact.layerId !== requestedContact.layerId
      || old.footContact.occurrence !== requestedContact.occurrence)) throw new Error('所选落脚已失效。');
  const oldFrame = old ? frameIndexForTimeMs(old.timeMs, project.fps) : frame;
  const priorPoints = oldFrame === frame ? old?.footContact : undefined;
  if (requestedContact.intentionalAirborne && !isAirborneFootContactPhase(requestedContact.phase)) {
    throw new Error('仅可在离地或经过阶段标记有意离地。');
  }
  const keepIntentionalAirborne = !clearIntentionalAirborne
    && Boolean(old?.footContact?.intentionalAirborne)
    && old?.footContact?.phase === requestedContact.phase
    && isAirborneFootContactPhase(requestedContact.phase);
  let intentionalAirborne: true | undefined =
    requestedContact.intentionalAirborne || keepIntentionalAirborne ? true : undefined;
  const contact: FootContact = {
    ...requestedContact,
    ...(intentionalAirborne ? { intentionalAirborne } : {}),
    source: old?.footContact?.source ?? requestedContact.source,
    heel: requestedContact.heel ?? (clearPoints ? undefined : priorPoints?.heel),
    forefoot: requestedContact.forefoot ?? (clearPoints ? undefined : priorPoints?.forefoot),
  };
  if (markers.some(row => row.id !== markerId && row.footContact?.layerId === contact.layerId
      && row.footContact.side === contact.side && row.footContact.occurrence === contact.occurrence
      && row.footContact.phase === contact.phase)) throw new Error('此脚的该次动作阶段已有标记。');
  const timeMs = frameTimeMs(frame, project.fps);
  if (oldFrame < range.first || oldFrame > range.last) throw new Error('原落脚帧不在所选范围内。');
  const candidateMarker = { id: markerId ?? crypto.randomUUID(),
    name: `${contact.side === 'left' ? '左' : '右'}脚 ${contact.occurrence} · ${footContactPhaseLabel[contact.phase]}`,
    timeMs, footContact: contact };
  const candidateMarkers = old ? markers.map(row => row.id === old.id ? candidateMarker : row) : [...markers, candidateMarker];
  if (intentionalAirborne) {
    const resultingSupport = summarizeFootSupportTimeline({ ...shot, timelineMarkers: candidateMarkers }, contact.layerId, project.fps).supportAtFrame(frame);
    if (resultingSupport !== 'airborne') {
      if (requestedContact.intentionalAirborne) {
        throw new Error('当前帧另一只脚仍撑地，无法标记有意离地。');
      }
      intentionalAirborne = undefined;
    }
  }
  let finalContact: FootContact = contact;
  if (!intentionalAirborne && 'intentionalAirborne' in contact) {
    finalContact = { ...contact };
    delete finalContact.intentionalAirborne;
  }
  const marker = finalContact === contact ? candidateMarker : { ...candidateMarker, footContact: finalContact };
  const isSameCycle = (foot: FootContact) => foot.layerId === contact.layerId &&
    foot.occurrence === contact.occurrence && foot.source.version === contact.source.version;
  const isReliable = (foot: FootContact) => foot.origin === 'manual' || foot.origin === 'observed';
  const points = ['heel', 'forefoot'] as const;
  const pointRange = (side: FootContact['side'], point: typeof points[number], from: number, to: number) => {
    let { first, last } = range;
    for (const row of markers) {
      const foot = row.footContact;
      if (!foot?.[point] || row.id === markerId || foot.side !== side || !isSameCycle(foot) || !isReliable(foot)) continue;
      const neighbor = frameIndexForTimeMs(row.timeMs, project.fps);
      if (neighbor < from) first = Math.max(first, neighbor);
      if (neighbor > to) last = Math.min(last, neighbor);
    }
    return { first, last };
  };
  const prior = old?.footContact;
  const sameSide = prior?.side === contact.side;
  const pointWindows = points.map(point => {
    const corrected = contact[point] || (sameSide && prior?.[point])
      ? pointRange(contact.side, point, sameSide ? Math.min(frame, oldFrame) : frame, sameSide ? Math.max(frame, oldFrame) : frame)
      : undefined;
    const former = prior && !sameSide && prior[point] && isReliable(prior) ? pointRange(prior.side, point, oldFrame, oldFrame) : undefined;
    return { point, corrected, former };
  });
  const windows = pointWindows.flatMap(({ corrected, former }) => [corrected, former].filter(window => window !== undefined));
  const first = windows.length ? Math.min(...windows.map(window => window.first)) : range.first;
  const last = windows.length ? Math.max(...windows.map(window => window.last)) : range.last;
  const nextMarkers = old ? markers.map(row => row.id === old.id ? marker : row) : [...markers, marker];
  // Only an observation estimate bracketed by known points can be refreshed.
  // Unseen points stay absent; this does not solve or edit the actor's leg keys.
  let refreshedEstimateCount = 0;
  const recomputed = !old ? nextMarkers : nextMarkers.map(row => {
    const foot = row.footContact;
    if (row.id === marker.id || !foot || foot.origin !== 'inferred' || !isSameCycle(foot)) return row;
    const updates: Partial<Pick<FootContact, 'heel' | 'forefoot'>> = {};
    for (const { point, corrected, former } of pointWindows) {
      const window = foot.side === contact.side ? corrected : former;
      if (!foot[point] || !window) continue;
      const start = frameTimeMs(window.first, project.fps);
      const end = frameTimeMs(window.last, project.fps);
      if (row.timeMs <= start || row.timeMs >= end) continue;
      let from: { id: string; timeMs: number; value: NonNullable<FootContact[typeof point]> } | undefined;
      let to: typeof from;
      for (const anchor of nextMarkers) {
        const reliable = anchor.footContact;
        if (!reliable || (reliable.side !== foot.side || !isSameCycle(reliable)) || !isReliable(reliable) ||
            anchor.timeMs < start || anchor.timeMs > end || !reliable[point]) continue;
        const value = reliable[point];
        if (anchor.timeMs < row.timeMs && (!from || anchor.timeMs > from.timeMs)) from = { id: anchor.id, timeMs: anchor.timeMs, value };
        if (anchor.timeMs > row.timeMs && (!to || anchor.timeMs < to.timeMs)) to = { id: anchor.id, timeMs: anchor.timeMs, value };
      }
      if (!from || !to) continue;
      const usesNewPoint = from.id === marker.id || to.id === marker.id;
      const lostOldPoint = prior && foot.side === prior.side && isReliable(prior) && prior[point] &&
        from.timeMs < old.timeMs && old.timeMs < to.timeMs;
      if (!usesNewPoint && !lostOldPoint) continue;
      const ratio = (row.timeMs - from.timeMs) / (to.timeMs - from.timeMs);
      const estimate = { x: (1 - ratio) * from.value.x + ratio * to.value.x, y: (1 - ratio) * from.value.y + ratio * to.value.y };
      if (estimate.x !== foot[point]?.x || estimate.y !== foot[point]?.y) updates[point] = estimate;
    }
    if (!Object.keys(updates).length) return row;
    refreshedEstimateCount++;
    return { ...row, footContact: { ...foot, ...updates } };
  });
  let clearedAirborneCount = 0;
  const postSupport = summarizeFootSupportTimeline({ ...shot, timelineMarkers: recomputed }, contact.layerId, project.fps);
  const cleanedMarkers = recomputed.map(row => {
    if (row.id === marker.id || !row.footContact?.intentionalAirborne || row.footContact.layerId !== contact.layerId) {
      return row;
    }
    const rowFrame = frameIndexForTimeMs(row.timeMs, project.fps);
    if (postSupport.supportAtFrame(rowFrame) === 'airborne') return row;
    clearedAirborneCount++;
    const cleaned: FootContact = { ...row.footContact };
    delete cleaned.intentionalAirborne;
    return { ...row, footContact: cleaned };
  });
  return {
    marker, authoringFrame: frame, sourceAlignedFrame, range: { first, last, count: last - first + 1 },
    sourceTimeMs: (contact.source.frame / contact.source.fps) * 1000, refreshedEstimateCount,
    project: old && JSON.stringify(old) === JSON.stringify(marker) && !refreshedEstimateCount && !clearedAirborneCount
      ? project : update(project, { ...shot, timelineMarkers: cleanedMarkers }),
  };
}

const driverEventId = (shot: Shot, driver: EffectDriver) => {
  if (driver.kind === 'event') return driver.id;
  if (driver.kind !== 'dialogue-anchor') return undefined;
  const anchor = shot.dialogueAnchors?.find(row => row.id === driver.id);
  return anchor?.target.kind === 'event' ? anchor.target.eventId : undefined;
};

export function bindEffectCue(project: Project, shotId: string, input: Omit<EffectCue, 'id' | 'lastDriverMs'>) {
  const shot = findShot(project, shotId);
  const start = effectDriverTime(shot, input.driver);
  if (start === undefined) throw new Error('找不到特效要跟随的动作、时间标记、对白或音频。');
  if ([...input.layerIds, ...input.eventIds, ...input.audioClipIds, ...(input.dialogueIds ?? []), ...(input.parentKeys ?? []), ...(input.cameraKeyTimes ?? [])].length === 0) throw new Error('请先选中生成对象或音效。');
  const cues = shot.effectCues ?? [];
  const layerIds = new Set(cues.flatMap(cue => cue.layerIds));
  const eventIds = new Set(cues.flatMap(cue => cue.eventIds));
  const audioIds = new Set(cues.flatMap(cue => cue.audioClipIds));
  const dialogueIds = new Set(cues.flatMap(cue => cue.dialogueIds ?? []));
  const parentKeys = new Set(cues.flatMap(cue => (cue.parentKeys ?? []).map(ref => `${ref.layerId}/${ref.timeMs}`)));
  const drivingEvent = driverEventId(shot, input.driver);
  const existingDriverEvents = new Set(cues.flatMap(cue => driverEventId(shot, cue.driver) ?? []));
  if (input.anchorLayerId && !shot.layers.some(row => row.id === input.anchorLayerId) || input.layerIds.some(id => layerIds.has(id) || !shot.layers.some(row => row.id === id)) ||
    input.eventIds.some(id => eventIds.has(id) || !shot.timelineEvents.some(row => row.id === id)) ||
    input.audioClipIds.some(id => audioIds.has(id) || !shot.audioClips.some(row => row.id === id && row.role !== 'dialogue')) ||
    input.dialogueIds?.some(id => dialogueIds.has(id) || !shot.dialogues.some(row => row.id === id) ||
      input.driver.kind === 'dialogue' && input.driver.id === id) ||
    input.parentKeys?.some(ref => parentKeys.has(`${ref.layerId}/${ref.timeMs}`) ||
      !shot.layers.some(layer => layer.id === ref.layerId && layer.parentKeys?.some(key => key.timeMs === ref.timeMs))) ||
    drivingEvent && (eventIds.has(drivingEvent) || input.eventIds.includes(drivingEvent)) ||
    input.driver.kind === 'audio' && (audioIds.has(input.driver.id) || input.audioClipIds.includes(input.driver.id)) ||
    input.eventIds.some(id => existingDriverEvents.has(id)) ||
    cues.some(cue => cue.driver.kind === 'audio' && input.audioClipIds.includes(cue.driver.id))) {
    throw new Error('目标不在当前镜头、已有归属，或会形成循环关联。');
  }
  const cue: EffectCue = { ...input, id: crypto.randomUUID(), lastDriverMs: start };
  const audioClips=shot.audioClips.map(clip=>{
    if (!clip.missingSoundEvent || !cue.audioClipIds.includes(clip.id)) return clip;
    const connected={...clip};
    delete connected.missingSoundEvent;
    return connected;
  });
  return { cue, project: update(project, { ...shot, audioClips, effectCues: [...cues, cue] }) };
}

/** Entry for explicit author-selected native keys; generated effects still own their existing planners. */
export function bindAuthoredEffectCue(project: Project, shotId: string, input: Omit<EffectCue, 'id' | 'lastDriverMs'>) {
  if (!input.parentKeys?.length && !input.cameraKeyTimes?.length) return bindEffectCue(project, shotId, input);
  const shot = findShot(project, shotId);
  const cues = shot.effectCues ?? [];
  const requestedParents = input.parentKeys?.map(ref => `${ref.layerId}/${ref.timeMs}`);
  const ownedCameraKeys = new Set(cues.flatMap(cue => cue.cameraKeyTimes ?? []));
  if (requestedParents && (new Set(requestedParents).size !== requestedParents.length ||
        input.parentKeys?.some(ref => shot.layers.find(layer => layer.id === ref.layerId)?.locked)) ||
      input.cameraKeyTimes?.length && (shot.camera?.mode !== 'manual' ||
        new Set(input.cameraKeyTimes).size !== input.cameraKeyTimes.length ||
        input.cameraKeyTimes.some(time => time === 0 || ownedCameraKeys.has(time) ||
          !shot.camera?.keys.some(key => key.timeMs === time && !key.dialogueAnchorId)))) {
    throw new Error('交接键不能重复；运镜须选非起始、未绑定且无对白锚点的手动关键帧。');
  }
  return bindEffectCue(project, shotId, input);
}

export function unbindEffectCue(project: Project, shotId: string, cueId: string) {
  const shot = findShot(project, shotId);
  if (!shot.effectCues?.some(row => row.id === cueId)) throw new Error('找不到要解除的特效关联。');
  return update(project, { ...shot, effectCues: shot.effectCues.filter(row => row.id !== cueId) });
}

export interface ResolvedClipSyncPoint {
  origin: 'manual' | 'onset';
  sourceTimeMs: number;
  preRollMs: number;
  shotTimeMs: number;
  outOfTrimRange: boolean;
}

function clipSourceRange(clip: Pick<Shot['audioClips'][number], 'startMs' | 'endMs' | 'offsetMs'>) {
  const durationMs = clip.endMs - clip.startMs;
  return { durationMs, sourceStartMs: clip.offsetMs, sourceEndMs: clip.offsetMs + durationMs };
}

/** Manual in-clip sync point takes priority over automatic first-onset suggestion. */
export function resolveClipSyncPoint(
  clip: Pick<Shot['audioClips'][number], 'startMs' | 'endMs' | 'offsetMs' | 'syncPointSourceMs'>,
  onsetSuggestion?: { sourceTimeMs: number; shotTimeMs: number; leadingSilenceMs: number },
): ResolvedClipSyncPoint | undefined {
  const { sourceStartMs, sourceEndMs } = clipSourceRange(clip);
  if (clip.syncPointSourceMs !== undefined) {
    const outOfTrimRange = clip.syncPointSourceMs < sourceStartMs || clip.syncPointSourceMs >= sourceEndMs;
    const preRollMs = clip.syncPointSourceMs - sourceStartMs;
    return {
      origin: 'manual',
      sourceTimeMs: clip.syncPointSourceMs,
      preRollMs,
      shotTimeMs: clip.startMs + preRollMs,
      outOfTrimRange,
    };
  }
  if (!onsetSuggestion) return undefined;
  return {
    origin: 'onset',
    sourceTimeMs: onsetSuggestion.sourceTimeMs,
    preRollMs: onsetSuggestion.leadingSilenceMs,
    shotTimeMs: onsetSuggestion.shotTimeMs,
    outOfTrimRange: false,
  };
}

export function setAudioClipSyncPoint(
  project: Project,
  shotId: string,
  clipId: string,
  syncPointSourceMs: number | null,
): Project {
  assertShotEditable(project, shotId);
  const shot = findShot(project, shotId);
  const clip = shot.audioClips.find(row => row.id === clipId);
  if (!clip) throw new Error('找不到要设置片内响点的音频片段。');
  if (clip.role === 'dialogue' || shot.dialogues.some(line => line.audioClipId === clipId)) {
    throw new Error('仅支持非对白音效设置片内响点。');
  }
  if (syncPointSourceMs === null) {
    if (clip.syncPointSourceMs === undefined) return project;
    const nextClip = { ...clip };
    delete nextClip.syncPointSourceMs;
    return update(project, { ...shot, audioClips: shot.audioClips.map(row => row.id === clipId ? nextClip : row) });
  }
  const { sourceStartMs, sourceEndMs } = clipSourceRange(clip);
  if (!Number.isSafeInteger(syncPointSourceMs) || syncPointSourceMs < sourceStartMs || syncPointSourceMs >= sourceEndMs) {
    throw new Error(`片内响点须位于当前裁切范围 [${sourceStartMs}ms, ${sourceEndMs}ms) 内。`);
  }
  if (clip.syncPointSourceMs === syncPointSourceMs) return project;
  return update(project, {
    ...shot,
    audioClips: shot.audioClips.map(row => row.id === clipId ? { ...row, syncPointSourceMs } : row),
  });
}

export interface AlignAudioClipSyncPointResult {
  ok: boolean;
  project: Project;
  impactShotMs: number;
  preRollMs: number;
  shortfallMs: number;
  reason?: string;
}

/** Align a bound audio clip's chosen in-source impact point to its cue driver (+ optional offset). */
export function planAlignAudioClipSyncPointToCue(
  project: Project,
  shotId: string,
  cueId: string,
  clipId: string,
  options?: { syncPointSourceMs?: number; cueOffsetMs?: number },
): AlignAudioClipSyncPointResult {
  try {
    assertShotEditable(project, shotId);
  } catch (error) {
    return { ok: false, project, impactShotMs: 0, preRollMs: 0, shortfallMs: 0,
      reason: error instanceof Error ? error.message : '镜头已定稿，无法调整音效响点。' };
  }
  const shot = findShot(project, shotId);
  const cue = shot.effectCues?.find(row => row.id === cueId);
  const driverTime = cue && effectDriverTime(shot, cue.driver);
  if (!cue || driverTime === undefined) {
    return { ok: false, project, impactShotMs: 0, preRollMs: 0, shortfallMs: 0, reason: '找不到有效的动作音效关联。' };
  }
  if (!cue.audioClipIds.includes(clipId)) {
    return { ok: false, project, impactShotMs: driverTime, preRollMs: 0, shortfallMs: 0, reason: '该音效不属于当前动作关联。' };
  }
  if (cue.lockedAudioClipIds?.includes(clipId)) {
    return { ok: false, project, impactShotMs: driverTime, preRollMs: 0, shortfallMs: 0, reason: '该音效时间已锁定，保留原版。' };
  }
  const clip = shot.audioClips.find(row => row.id === clipId);
  if (!clip || clip.role === 'dialogue' || shot.dialogues.some(line => line.audioClipId === clipId)) {
    return { ok: false, project, impactShotMs: driverTime, preRollMs: 0, shortfallMs: 0, reason: '仅支持非对白关联音效的片内响点对位。' };
  }
  const { durationMs: clipDuration, sourceStartMs, sourceEndMs } = clipSourceRange(clip);
  const syncPointSourceMs = options?.syncPointSourceMs ?? clip.syncPointSourceMs;
  if (syncPointSourceMs === undefined || !Number.isSafeInteger(syncPointSourceMs) ||
      syncPointSourceMs < sourceStartMs || syncPointSourceMs >= sourceEndMs) {
    return {
      ok: false,
      project,
      impactShotMs: driverTime,
      preRollMs: 0,
      shortfallMs: 0,
      reason: `片内响点不在当前裁切范围 [${sourceStartMs}ms, ${sourceEndMs}ms) 内，请重新选点。`,
    };
  }
  const preRollMs = syncPointSourceMs - sourceStartMs;
  const cueOffsetMs = Math.round(options?.cueOffsetMs ?? 0);
  const targetImpactMs = driverTime + cueOffsetMs;
  const nextStartMs = targetImpactMs - preRollMs;
  const nextEndMs = nextStartMs + clipDuration;
  if (nextStartMs < 0) {
    const shortfallMs = -nextStartMs;
    return {
      ok: false,
      project,
      impactShotMs: targetImpactMs,
      preRollMs,
      shortfallMs,
      reason: `片头放不下前奏（前奏 ${preRollMs}ms，目标落点 ${targetImpactMs}ms，差额 ${shortfallMs}ms），保留原版且不自动裁切。`,
    };
  }
  if (nextEndMs > shot.durationMs) {
    const shortfallMs = nextEndMs - shot.durationMs;
    return {
      ok: false,
      project,
      impactShotMs: targetImpactMs,
      preRollMs,
      shortfallMs,
      reason: `对位后音效尾端超出镜长 ${shortfallMs}ms，保留原版。`,
    };
  }
  const nextOffsets = [...(cue.audioSyncOffsets ?? []).filter(row => row.clipId !== clipId), { clipId, offsetMs: cueOffsetMs }];
  const nextProject = update(project, {
    ...shot,
    audioClips: shot.audioClips.map(row => row.id === clipId
      ? { ...row, startMs: nextStartMs, endMs: nextEndMs, syncPointSourceMs }
      : row),
    effectCues: shot.effectCues?.map(row => row.id === cueId ? { ...row, audioSyncOffsets: nextOffsets } : row),
  });
  return { ok: true, project: nextProject, impactShotMs: targetImpactMs, preRollMs, shortfallMs: 0 };
}

export interface AudioClipTrimSyncResult {
  status: 'aligned' | 'impact-trimmed-out' | 'untracked';
  project: Project;
  affectedClipId: string;
  syncPointSourceMs?: number;
  cueOffsetMs?: number;
  trimRange: { sourceStartMs: number; sourceEndMs: number };
  fallbackToOnset: false;
  reason?: string;
}

/** Reconcile trimming a clip's pre-roll/tail against its manual sync point and cue offset.
 * If the impact point remains inside the new trim range, re-anchor the clip so the exact
 * source impact still hits driverTime + cueOffsetMs. If the impact point is trimmed out,
 * flag the clip explicitly without silently falling back to automatic first-onset. */
export function planAudioClipTrimWithCueSync(
  project: Project,
  shotId: string,
  clipId: string,
  nextTrim: { offsetMs: number; durationMs: number },
): AudioClipTrimSyncResult {
  assertShotEditable(project, shotId);
  const shot = findShot(project, shotId);
  const clip = shot.audioClips.find(row => row.id === clipId);
  if (!clip) throw new Error('找不到要裁切的音频片段。');
  if (clip.role === 'dialogue' || shot.dialogues.some(line => line.audioClipId === clipId)) {
    throw new Error('仅支持非对白音效的片内响点裁切对位。');
  }
  const nextOffsetMs = Math.round(nextTrim.offsetMs);
  const nextDurationMs = Math.round(nextTrim.durationMs);
  if (!Number.isSafeInteger(nextOffsetMs) || nextOffsetMs < 0 || !Number.isSafeInteger(nextDurationMs) || nextDurationMs <= 0) {
    throw new Error('音频裁切范围无效。');
  }
  const asset = project.assets.find(row => row.id === clip.assetId);
  if (asset?.kind === 'audio' && asset.durationMs !== undefined && nextOffsetMs + nextDurationMs > asset.durationMs) {
    throw new Error('音频裁切范围超出源录音时长。');
  }
  const trimRange = { sourceStartMs: nextOffsetMs, sourceEndMs: nextOffsetMs + nextDurationMs };
  if (clip.syncPointSourceMs === undefined) {
    return { status: 'untracked', project, affectedClipId: clipId, trimRange, fallbackToOnset: false };
  }
  const cue = shot.effectCues?.find(row => row.audioClipIds.includes(clipId) && !row.lockedAudioClipIds?.includes(clipId));
  const syncOffsetEntry = cue?.audioSyncOffsets?.find(row => row.clipId === clipId);
  const cueOffsetMs = syncOffsetEntry?.offsetMs;
  if (clip.syncPointSourceMs < trimRange.sourceStartMs || clip.syncPointSourceMs >= trimRange.sourceEndMs) {
    return {
      status: 'impact-trimmed-out',
      project,
      affectedClipId: clipId,
      syncPointSourceMs: clip.syncPointSourceMs,
      cueOffsetMs,
      trimRange,
      fallbackToOnset: false,
      reason: `裁切范围 [${trimRange.sourceStartMs}ms, ${trimRange.sourceEndMs}ms) 已裁掉原响点 ${clip.syncPointSourceMs}ms，请试听原版、重新选点或取消，不会自动改为首响。`,
    };
  }
  const newPreRollMs = clip.syncPointSourceMs - nextOffsetMs;
  const driverTime = cue ? effectDriverTime(shot, cue.driver) : undefined;
  const targetImpactMs = driverTime !== undefined && syncOffsetEntry !== undefined
    ? driverTime + syncOffsetEntry.offsetMs
    : clip.startMs + (clip.syncPointSourceMs - clip.offsetMs);
  const nextStartMs = targetImpactMs - newPreRollMs;
  const nextEndMs = nextStartMs + nextDurationMs;
  if (nextStartMs < 0 || nextEndMs > shot.durationMs) {
    return {
      status: 'impact-trimmed-out',
      project,
      affectedClipId: clipId,
      syncPointSourceMs: clip.syncPointSourceMs,
      cueOffsetMs,
      trimRange,
      fallbackToOnset: false,
      reason: '裁切后音频片段超出镜头范围，保留原版。',
    };
  }
  const nextProject = update(project, {
    ...shot,
    audioClips: shot.audioClips.map(row => row.id === clipId
      ? { ...row, offsetMs: nextOffsetMs, startMs: nextStartMs, endMs: nextEndMs }
      : row),
  });
  return {
    status: 'aligned',
    project: nextProject,
    affectedClipId: clipId,
    syncPointSourceMs: clip.syncPointSourceMs,
    cueOffsetMs,
    trimRange,
    fallbackToOnset: false,
  };
}

export function setEffectCueAudioTiming(project: Project, shotId: string, cueId: string, clipId: string,
  mode: 'lock' | 'follow' | 'detach'): Project {
  const shot = findShot(project, shotId);
  const cue = shot.effectCues?.find(row => row.id === cueId);
  if (!cue?.audioClipIds.includes(clipId) || !shot.audioClips.some(clip => clip.id === clipId)) {
    throw new Error('这段声音已不属于当前关联。');
  }
  const locked = new Set(cue.lockedAudioClipIds);
  if (mode === 'lock' && locked.has(clipId) || mode === 'follow' && !locked.has(clipId)) return project;
  if (mode === 'lock') locked.add(clipId);
  else locked.delete(clipId);
  const clip = shot.audioClips.find(row => row.id === clipId)!;
  const nextAudioSyncOffsets = mode === 'detach'
    ? cue.audioSyncOffsets?.filter(row => row.clipId !== clipId)
    : mode === 'follow' && clip.syncPointSourceMs !== undefined && cue.audioSyncOffsets?.some(row => row.clipId === clipId)
      ? cue.audioSyncOffsets.map(row => row.clipId !== clipId ? row : {
          clipId,
          offsetMs: clip.startMs + (clip.syncPointSourceMs! - clip.offsetMs) - cue.lastDriverMs,
        })
      : cue.audioSyncOffsets;
  const next = { ...cue, lockedAudioClipIds: locked.size ? [...locked] : undefined,
    audioSyncOffsets: nextAudioSyncOffsets?.length ? nextAudioSyncOffsets : undefined,
    audioClipIds: mode === 'detach' ? cue.audioClipIds.filter(id => id !== clipId) : cue.audioClipIds };
  return update(project, normalizeEffectCues({ ...shot, effectCues: shot.effectCues!.map(row => row.id === cueId ? next : row) }));
}

export function effectDrivers(shot: Shot): { driver: EffectDriver; label: string; timeMs: number }[] {
  return [
    ...shot.timelineEvents.filter(row => row.type === 'character-action' || row.type === 'move').map(row => ({
      driver: { kind: 'event' as const, id: row.id, edge: 'start' as const },
      label: `动作 · ${shot.layers.find(layer => layer.id === row.layerId)?.name ?? row.type}`, timeMs: row.startMs,
    })),
    ...(shot.timelineMarkers ?? []).map(row => ({ driver: { kind: 'marker' as const, id: row.id }, label: `标记 · ${row.name}`, timeMs: row.timeMs })),
    ...shot.dialogues.map(row => ({ driver: { kind: 'dialogue' as const, id: row.id, edge: 'start' as const },
      label: `对白 · ${row.text.slice(0, 40)}`, timeMs: row.startMs })),
    ...(shot.dialogueAnchors ?? []).flatMap(row => {
      const driver = { kind: 'dialogue-anchor' as const, id: row.id };
      const timeMs = effectDriverTime(shot, driver);
      return timeMs === undefined ? [] : [{ driver, timeMs, label: `对白锚点 · ${shot.dialogues.find(line => line.id === row.dialogueId)?.text.slice(0, 40) ?? row.id}` }];
    }),
    ...shot.audioClips.map(row => ({ driver: { kind: 'audio' as const, id: row.id, edge: 'start' as const },
      label: `声音 · ${row.name}`, timeMs: row.startMs })),
  ].sort((a, b) => a.timeMs - b.timeMs);
}

export function effectCueFollowingAudioIds(shot: Shot, cue: EffectCue): ReadonlySet<string> {
  const audioIds = new Set(cue.audioClipIds);
  const dialogueIds = new Set(cue.dialogueIds ?? []);
  for (const line of shot.dialogues) if (dialogueIds.has(line.id) && line.audioClipId) audioIds.add(line.audioClipId);
  for (const clipId of cue.lockedAudioClipIds ?? []) audioIds.delete(clipId);
  return audioIds;
}

/** Move the same ordinary editable tracks in the originating editor transaction. */
export function followEffectCues(previous: Project, edited: Project,
  nativeCatch?: { shotId: string; cueId: string; propId: string },
  fixedCamera?: { shotId: string; cueId: string }): Project {
  let changed = false;
  const oldShots = new Map([...previous.shots, ...(previous.compositions ?? []).map(row => row.content)].map(shot => [shot.id, shot]));
  const apply = (raw: Shot): Shot => {
    const old = oldShots.get(raw.id);
    if (!old?.effectCues?.length || old === raw || !raw.effectCues?.length) return raw;
    let shot = normalizeEffectCues(raw);
    const oldCues = new Map(old.effectCues.map(cue => [cue.id, cue]));
    const cues = (shot.effectCues ?? []).map(cue => {
      const prior = oldCues.get(cue.id);
      const now = effectDriverTime(shot, cue.driver);
      // A rehearsed/reversed candidate may already include the settled driver and followers.
      // Never apply its shift again when the formal transaction commits the same values.
      if (!prior || now === undefined || now === prior.lastDriverMs || now === cue.lastDriverMs) return cue;
      const delta = now - prior.lastDriverMs;
      const frames = frameIndexForTimeMs(now) - frameIndexForTimeMs(prior.lastDriverMs);
      const shift = (value: number, before?: number, onGrid = false) => {
        if (before !== undefined && (value - before === delta || (onGrid && frameIndexForTimeMs(value) - frameIndexForTimeMs(before) === frames))) return value;
        const target = onGrid ? frameTimeMs(frameIndexForTimeMs(value) + frames) : value + delta;
        if (onGrid && frameIndexForTimeMs(value) + frames < 0) throw new Error('特效关联不能移到镜头起点之前。');
        return available(raw, target);
      };
      const keep = (value: number, oldValue?: number) =>
        shift(value, oldValue, frameTimeMs(frameIndexForTimeMs(value)) === value);
      const catchLayers = old.layers.filter(layer => (cue.layerIds.includes(layer.id) ||
        cue.parentKeys?.some(key => key.layerId === layer.id)) && layer.source.kind === 'asset' &&
        (layer.contactPasses?.some(pass => pass.kind === 'catch') || (cue.driver.kind === 'marker' &&
          layer.parentKeys?.some(key => key.timeMs === prior.lastDriverMs && key.parentAttachment?.target.kind === 'character-part'))));
      if (catchLayers.length && (catchLayers.length !== 1 || nativeCatch?.shotId !== raw.id ||
          nativeCatch.cueId !== cue.id || nativeCatch.propId !== catchLayers[0]!.id))
        throw new Error('此接点有真实握持依赖；请预览接住重排，不直接移动归属和关键帧。');
      const layerIds = new Set(cue.layerIds.filter(id => id !== catchLayers[0]?.id)), eventIds = new Set(cue.eventIds);
      const dialogueIds = new Set(cue.dialogueIds ?? []), audioIds = effectCueFollowingAudioIds(shot, cue);
      shot = { ...shot, layers: shot.layers.map(layer => {
        if (!layerIds.has(layer.id)) return layer;
        const oldLayer = old.layers.find(row => row.id === layer.id);
        return { ...layer,
          ...(layer.startTimeMs === undefined ? {} : { startTimeMs: keep(layer.startTimeMs, oldLayer?.startTimeMs) }),
          ...(layer.shotMotion ? { shotMotion: { ...layer.shotMotion, tracks: layer.shotMotion.tracks.map(track => {
            const before = oldLayer?.shotMotion?.tracks.find(candidate => candidate.property === track.property &&
              JSON.stringify(candidate.target) === JSON.stringify(track.target));
            const keys = track.keys.map((key, i) => ({ ...key,
              timeMs: key.timeMs === 0 ? 0 : keep(key.timeMs, before?.keys[i]?.timeMs),
            }));
            return { ...track, keys: [...new Map(keys.map(key => [key.timeMs, key])).values()] };
          }) } } : {}),
        };
      }), timelineEvents: shot.timelineEvents.map(event => {
        if (!eventIds.has(event.id)) return event;
        const oldEvent = old.timelineEvents.find(row => row.id === event.id);
        return { ...event, startMs: keep(event.startMs, oldEvent?.startMs), endMs: keep(event.endMs, oldEvent?.endMs) };
      }), dialogues: shot.dialogues.map(line => {
        if (!dialogueIds.has(line.id)) return line;
        const before = old.dialogues.find(row => row.id === line.id);
        return { ...line, startMs: shift(line.startMs, before?.startMs), endMs: shift(line.endMs, before?.endMs) };
      }), audioClips: shot.audioClips.map(clip => {
        if (!audioIds.has(clip.id)) return clip;
        const oldClip = old.audioClips.find(row => row.id === clip.id);
        const syncOffsetEntry = cue.audioSyncOffsets?.find(row => row.clipId === clip.id);
        if (clip.syncPointSourceMs !== undefined && syncOffsetEntry !== undefined) {
          const { durationMs, sourceStartMs, sourceEndMs } = clipSourceRange(clip);
          if (clip.syncPointSourceMs >= sourceStartMs && clip.syncPointSourceMs < sourceEndMs) {
            const preRollMs = clip.syncPointSourceMs - sourceStartMs;
            const targetStartMs = now + syncOffsetEntry.offsetMs - preRollMs;
            if (targetStartMs < 0) {
              throw new Error(`音效“${clip.name}”片头放不下前奏（差额 ${-targetStartMs}ms），保留原版。`);
            }
            const targetEndMs = available(raw, targetStartMs + durationMs);
            return { ...clip, startMs: targetStartMs, endMs: targetEndMs };
          }
        }
        if (resolveClipSyncPoint(clip)?.outOfTrimRange) throw new Error('原响点已裁出当前范围，请重新选点。');
        if (clip.syncPointSourceMs !== undefined && oldClip && clip.startMs - oldClip.startMs !== delta && clip.startMs + delta < 0) {
          throw new Error(`音效“${clip.name}”片头放不下前奏（差额 ${-(clip.startMs + delta)}ms），保留原版。`);
        }
        return { ...clip, startMs: shift(clip.startMs, oldClip?.startMs), endMs: shift(clip.endMs, oldClip?.endMs) };
      }) };
      const parentKeys = cue.parentKeys?.map(ref => ({
        ...ref, targetTimeMs: resolveTimelineFrameTime(keep(ref.timeMs), shot.durationMs),
      }));
      if (parentKeys?.length) {
        // Move later keys first when shifting right (and vice versa) so an
        // adjacent key in this same group does not create a false collision.
        const layerService = new LayerService();
        const ordered = [...parentKeys].sort((left, right) => delta > 0 ? right.timeMs - left.timeMs : left.timeMs - right.timeMs);
        for (const { layerId, timeMs, targetTimeMs } of ordered) {
          shot = layerService.planParentKeyMove(edited, shot, layerId, timeMs, targetTimeMs);
        }
      }
      const updatedParents = parentKeys?.map(({ layerId, targetTimeMs }) => ({ layerId, timeMs: targetTimeMs }));
      let cameraKeyTimes = cue.cameraKeyTimes;
      if (cameraKeyTimes?.length && shot.camera && !(fixedCamera?.shotId === raw.id && fixedCamera.cueId === cue.id)) {
        const active = new Set(cameraKeyTimes);
        const occupied = new Set(shot.camera.keys.filter(key => !active.has(key.timeMs)).map(key => key.timeMs));
        const nextKeys = shot.camera.keys.map(key => {
          if (!active.has(key.timeMs)) return key;
          const timeMs = keep(key.timeMs);
          if (timeMs === 0 || occupied.has(timeMs)) throw new Error('震动关键帧与现有运镜冲突；本次编辑未保存。');
          return { ...key, timeMs };
        }).sort((a, b) => a.timeMs - b.timeMs);
        cameraKeyTimes = cameraKeyTimes.map(time => keep(time));
        shot = { ...shot, camera: { ...shot.camera, keys: nextKeys } };
      }
      return { ...cue, lastDriverMs: now, ...(updatedParents?.length ? { parentKeys: updatedParents } : {}), ...(cameraKeyTimes?.length ? { cameraKeyTimes } : {}) };
    });
    if (shot === raw && cues.every((cue, i) => cue === raw.effectCues?.[i])) return raw;
    changed = true;
    return { ...shot, effectCues: cues.length ? cues : undefined };
  };
  const shots = edited.shots.map(apply);
  const compositions = edited.compositions?.map(definition => {
    const content = apply(definition.content);
    return content === definition.content ? definition : { ...definition, content };
  });
  return changed ? { ...edited, shots, ...(compositions ? { compositions } : {}) } : edited;
}

export type LinkedEffectKind = 'burst' | 'speed-lines' | 'flash';
export const linkedEffectNames: Record<LinkedEffectKind, string> = { burst: '径向爆炸', 'speed-lines': '速度线', flash: '冲击闪光' };

export function generateLinkedBurst(project: Project, input: { shotId: string; sourceLayerId: string; driver: EffectDriver;
  startFrame?: number; offsetFrames?: number; radius: number; seed: number; durationFrames: number;
  count?: number; audioClipIds?: string[]; anchorLayerId?: string; center?: { x: number; y: number };
  style?: LinkedEffectKind; shakeStrength?: number }) {
  const shot = findShot(project, input.shotId);
  const driverTime = effectDriverTime(shot, input.driver);
  if (driverTime === undefined) throw new Error('找不到特效的时间驱动。');
  const startFrame = input.startFrame ?? frameIndexForTimeMs(driverTime) + (input.offsetFrames ?? 0);
  const actor = evaluateShotAtTime(shot, frameTimeMs(startFrame), project).layers.find(row => row.id === (input.anchorLayerId ?? input.sourceLayerId));
  if (!actor) throw new Error('找不到特效落点图层。');
  const request: RadialBurstInput = { count: input.count ?? 8, center: input.center ?? { x: actor.x, y: actor.y }, radius: input.radius,
    startAngleDeg: 0, maxRotationDeg: 52, startFrame, durationFrames: input.durationFrames, staggerFrames: 0, seed: input.seed, fadeOut: true };
  return generateLinkedRadialBurst(project, input.shotId, input.sourceLayerId, request, input.driver, input.audioClipIds, input.style, input.shakeStrength, input.anchorLayerId);
}

export function generateLinkedRadialBurst(project: Project, shotId: string, sourceLayerId: string, request: RadialBurstInput,
  driver: EffectDriver, audioClipIds: string[] = [], style: LinkedEffectKind = 'burst', shakeStrength = 0, anchorLayerId?: string) {
  const name = linkedEffectNames[style];
  const result = new LayerService().generateRadialBurst(project, shotId, sourceLayerId,
    style === 'flash' ? { ...request, count: 1, radius: 1, maxRotationDeg: 0, staggerFrames: 0, fadeOut: true } : request);
  let next = result.project;
  const ids = new Set(result.layers.map(row => row.id));
  if (style !== 'burst') {
    const generated = findShot(next, shotId);
    const layers = generated.layers.map(layer => !ids.has(layer.id) ? layer : {
      ...layer, name: `${name} · ${layer.name}`.slice(0, 200),
      ...(style === 'speed-lines' ? { scaleY: Math.max(0.01, layer.scaleY * 0.2) } : {}),
      ...(style === 'flash' ? { shotMotion: undefined } : {}),
    });
    next = update(next, { ...generated, layers });
  }
  let cameraKeyTimes: number[] | undefined;
  if (shakeStrength > 0) {
    if (!Number.isFinite(shakeStrength) || shakeStrength > 96) throw new Error('震动强度须在 0–96 像素之间。');
    const original = findShot(next, shotId);
    if (original.camera?.mode === 'hybrid' || original.camera?.mode === 'speaker-focus') {
      throw new Error('请在手动运镜中加入震动，保留现有自动取景。');
    }
    const first = Math.max(1, request.startFrame);
    const length = Math.max(3, Math.min(8, request.durationFrames));
    cameraKeyTimes = Array.from({ length: length + 1 }, (_, i) => available(original, frameTimeMs(first + i)));
    if (original.camera?.keys.some(key => key.timeMs >= cameraKeyTimes![0]! && key.timeMs <= cameraKeyTimes!.at(-1)!)) {
      throw new Error('震动区间已有运镜关键帧，请选择空闲区间。');
    }
    if (!original.camera?.keys.length) next = setShotCameraKey(next, shotId, 0, evaluateManualCamera(original, 0));
    for (const [i, time] of cameraKeyTimes.entries()) {
      const base = evaluateManualCamera(original, time);
      const sign = (i + request.seed) % 2 === 0 ? 1 : -1;
      const strength = i === 0 || i === length ? 0 : shakeStrength * (1 - i / length) * sign;
      next = setShotCameraKey(next, shotId, time, { ...base, interpolationToNext: 'linear',
        centerX: base.centerX + strength, centerY: base.centerY + strength * 0.35 });
    }
  }
  const generated = findShot(next, shotId);
  const events = generated.timelineEvents.filter(row => ids.has(row.layerId));
  const bound = bindEffectCue(next, shotId, { name, driver, sourceLayerId, ...(anchorLayerId ? { anchorLayerId } : {}),
    layerIds: [...ids], eventIds: events.map(row => row.id), audioClipIds, ...(cameraKeyTimes ? { cameraKeyTimes } : {}) });
  return { ...bound, layers: generated.layers.filter(row => ids.has(row.id)) };
}
