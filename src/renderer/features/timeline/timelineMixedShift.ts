import {
  AudioClipService,
  TIMELINE_FPS,
  TimelineEventBatchService,
  applyDiscretePropertyKeyMove,
  frameIndexForTimeMs,
  frameTimeMs,
  lastValidFrameTime,
  planClipGroupMove,
  planDiscretePropertyKeyMove,
  type CrossTypeBatchShiftInput,
  type CrossTypeBatchShiftPlan,
  type DiscretePropertyKeyMovePlan,
  type Project,
  type AudioClip,
  type SharedAudioClipPolicy,
  type TimelineClipRef,
} from '../../../domain';
import { sameAnimationTarget } from '../../../domain/models/animationCore';
import { MOTION_PROPERTY_LABELS } from '../../../domain/user-motion-presets';
import { followEffectCues } from '../../../domain/services/EffectCueService';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { shotStore } from '../../stores/shotStore';
import type { TimelineTimeSelectionRef } from '../../stores/selectionStore';

const batchService = new TimelineEventBatchService();
const audioClipService = new AudioClipService();

export interface MixedTimelineShiftOptions {
  readonly sharedClipPolicy?: SharedAudioClipPolicy;
  /** Explicit middle-beat operation: keep neighboring unselected poses fixed. */
  readonly preserveMiddleBeat?: boolean;
  readonly expectedSession?: {
    readonly snapshot: EditorProjectSnapshot;
    readonly instanceId: number | null;
    readonly shotId: string;
  };
}

export interface MixedTimelineShiftPlan {
  readonly shotId: string;
  readonly requestedDeltaMs: number;
  readonly effectiveDeltaMs: number;
  readonly clamped: boolean;
  readonly frameSnapped: boolean;
  readonly changed: boolean;
  readonly discreteKeyPlan: DiscretePropertyKeyMovePlan | null;
  readonly crossTypePlan: CrossTypeBatchShiftPlan | null;
  readonly standaloneAudioClipIds: readonly string[];
  readonly totalParticipants: number;
}

/** Subtitle and timed dialogue share one ID. Voice clips move only with their bound dialogues. */
export function timelineClipRefsForTimeItems(
  project: Project,
  shotId: string,
  items: readonly TimelineTimeSelectionRef[],
): TimelineClipRef[] {
  const shot = project.shots.find((candidate) => candidate.id === shotId);
  if (!shot) throw new Error('找不到当前镜头。');
  const deduped = new Map<string, TimelineClipRef>();
  const add = (ref: TimelineClipRef) => deduped.set(`${ref.kind}:${ref.clipId}`, ref);
  for (const item of items) {
    if (item.kind !== 'clip') continue;
    if (item.clipKind === 'dialogue-audio') {
      const audio = shot.audioClips.find((clip) => clip.id === item.clipId && clip.role === 'dialogue');
      const bound = audio ? shot.dialogues.filter((dialogue) => dialogue.audioClipId === audio.id) : [];
      if (bound.length === 0 || bound.some((dialogue) => dialogue.endMs <= dialogue.startMs)) {
        throw new Error('此配音未完整关联到有时长的对白，无法加入整体移动。');
      }
      for (const dialogue of bound) add({ kind: 'dialogue', clipId: dialogue.id });
    } else if (item.clipKind === 'character-action') {
      const action = shot.timelineEvents.find((event) =>
        event.type === 'character-action' && event.id === item.clipId &&
        (item.layerId === undefined || event.layerId === item.layerId),
      );
      if (!action) throw new Error('找不到目标动作片段。');
      add({ kind: 'character-action', layerId: action.layerId, clipId: item.clipId });
    } else {
      add({ kind: item.clipKind, clipId: item.clipId });
    }
  }
  return [...deduped.values()];
}

/**
 * Frames are persisted as rounded milliseconds. A single frame count does not
 * necessarily shift keys at different phases by the same number of ms. Probe
 * around the requested anchor frame for a count that translates every key
 * exactly. One second (TIMELINE_FPS frames) always preserves each rounding phase.
 */
function nearestCommonKeyShift(
  sourceKeys: readonly { timeMs: number; firstFrame: number }[],
  requested: number,
  minDeltaMs: number,
  maxDeltaMs: number,
): { deltaFrames: number; deltaMs: number } {
  const anchor = sourceKeys[0]!.timeMs;
  const anchorFrame = frameIndexForTimeMs(anchor);
  const preferredFrame = frameIndexForTimeMs(anchor + requested);
  const keys = sourceKeys.map((key) => ({ ...key, frame: frameIndexForTimeMs(key.timeMs) }));
  let best = { deltaFrames: 0, deltaMs: 0 };
  let bestDistance = Math.abs(requested);
  for (let frame = preferredFrame - TIMELINE_FPS; frame <= preferredFrame + TIMELINE_FPS; frame += 1) {
    if (frame < 0) continue;
    const deltaMs = frameTimeMs(frame) - anchor;
    const distance = Math.abs(deltaMs - requested);
    if (
      deltaMs < minDeltaMs || deltaMs > maxDeltaMs ||
      distance > bestDistance ||
      (distance === bestDistance && Math.abs(deltaMs) >= Math.abs(best.deltaMs))
    ) continue;
    const deltaFrames = frame - anchorFrame;
    if (keys.some((key) =>
      key.frame + deltaFrames < key.firstFrame || frameTimeMs(key.frame + deltaFrames) - key.timeMs !== deltaMs,
    )) continue;
    best = { deltaFrames, deltaMs };
    bestDistance = distance;
  }
  return best;
}

function crossTypeInput(
  shotId: string,
  clips: readonly TimelineClipRef[],
  sharedClipPolicy: SharedAudioClipPolicy | undefined,
  attachmentEventIds: readonly string[],
): Omit<CrossTypeBatchShiftInput, 'deltaMs'> | null {
  const dialogueIds = clips.filter((ref) => ref.kind === 'dialogue').map((ref) => ref.clipId);
  const eventIds = [...clips.filter((ref) => ref.kind === 'character-action').map((ref) => ref.clipId), ...attachmentEventIds];
  return dialogueIds.length > 0 || eventIds.length > 0
    ? { shotId, dialogueIds, eventIds, sharedClipPolicy, boundaryMode: 'reject' }
    : null;
}

/** Plan one legal Project time translation for every participating key and clip. */
export function planMixedTimelineShift(
  project: Project,
  shotId: string,
  items: readonly TimelineTimeSelectionRef[],
  requestedDeltaMs: number,
  options: MixedTimelineShiftOptions = {},
): MixedTimelineShiftPlan {
  const shot = project.shots.find((candidate) => candidate.id === shotId);
  if (!shot) throw new Error('找不到当前镜头。');
  if (!Number.isFinite(requestedDeltaMs)) throw new Error('移动偏移量必须是有效数字。');
  const roundedDelta = Math.round(requestedDeltaMs);
  const discreteKeys = items.filter((item) => item.kind === 'property-key');
  const clips = timelineClipRefsForTimeItems(project, shotId, items);
  const standaloneAudioClipIds = clips
    .filter((ref) => ref.kind === 'bgm' || ref.kind === 'sfx').map((ref) => ref.clipId);
  const attachmentRefs = items.filter((item) => item.kind === 'part-attachment');
  const attachmentsById = new Map(attachmentRefs.length > 0
    ? shot.timelineEvents.filter((event) => event.type === 'character-part-attachment').map((event) => [event.id, event])
    : []);
  const attachmentPoints = attachmentRefs.map(({ layerId, partId, eventId }) => {
    const event = attachmentsById.get(eventId);
    if (!event || event.layerId !== layerId || event.partId !== partId) throw new Error('找不到选中的部件换件点。');
    return event.startMs;
  });
  const crossInput = crossTypeInput(shotId, clips, options.sharedClipPolicy, attachmentRefs.map(({ eventId }) => eventId));
  if (crossInput && attachmentRefs.length > 0 && discreteKeys.length === 0 && clips.length === 0) {
    // Rounded 24fps timestamps do not always move by the same millisecond
    // count. A point-only batch can share one frame step instead.
    const crossTypePlan = batchService.planCrossTypeShift(project, {
      ...crossInput, deltaMs: roundedDelta, boundaryMode: 'clamp',
    });
    if (crossTypePlan.skipped.length) throw new Error(crossTypePlan.skipped[0]!.reason);
    const totalParticipants = crossTypePlan.changedCount;
    return {
      shotId,
      requestedDeltaMs: roundedDelta,
      effectiveDeltaMs: crossTypePlan.deltaMs,
      clamped: crossTypePlan.deltaMs !== roundedDelta,
      frameSnapped: true,
      changed: totalParticipants > 0,
      discreteKeyPlan: null,
      crossTypePlan,
      standaloneAudioClipIds,
      totalParticipants,
    };
  }
  const clipBounds = clips.length > 0
    ? planClipGroupMove(project, {
        shotId, clips, requestedDeltaMs: 0, sharedAudioClipPolicy: options.sharedClipPolicy,
      })
    : null;
  const crossBounds = crossInput
    ? batchService.planCrossTypeShift(project, { ...crossInput, deltaMs: 0 })
    : null;
  let minDeltaMs = Math.max(
    -shot.durationMs,
    clipBounds?.commonMinDeltaMs ?? -Infinity,
    crossBounds?.allowedDeltaRange.minDeltaMs ?? -Infinity,
    crossBounds?.actionPlan?.allowedDeltaRange?.minDeltaMs ?? -Infinity,
  );
  let maxDeltaMs = Math.min(
    shot.durationMs,
    clipBounds?.commonMaxDeltaMs ?? Infinity,
    crossBounds?.allowedDeltaRange.maxDeltaMs ?? Infinity,
    crossBounds?.actionPlan?.allowedDeltaRange?.maxDeltaMs ?? Infinity,
  );
  const lastFrameMs = lastValidFrameTime(shot.durationMs);
  for (const { timeMs } of discreteKeys) {
    if (timeMs === 0) {
      minDeltaMs = Math.max(minDeltaMs, 0);
      maxDeltaMs = Math.min(maxDeltaMs, 0);
    } else {
      minDeltaMs = Math.max(minDeltaMs, frameTimeMs(1) - timeMs);
      maxDeltaMs = Math.min(maxDeltaMs, lastFrameMs - timeMs);
    }
  }
  for (const timeMs of attachmentPoints) {
    minDeltaMs = Math.max(minDeltaMs, -timeMs);
    maxDeltaMs = Math.min(maxDeltaMs, lastValidFrameTime(shot.durationMs - 1) - timeMs);
  }
  if (minDeltaMs > 0 || maxDeltaMs < 0) {
    throw new Error('所选对象没有共同可行的移动范围。');
  }
  const bounded = Math.min(maxDeltaMs, Math.max(minDeltaMs, roundedDelta));
  const points = [
    ...discreteKeys.map(({ timeMs }) => ({ timeMs, firstFrame: 1 })),
    ...attachmentPoints.map((timeMs) => ({ timeMs, firstFrame: 0 })),
  ];
  const { deltaFrames, deltaMs: effectiveDeltaMs } = points.length > 0
    ? nearestCommonKeyShift(points, bounded, minDeltaMs, maxDeltaMs)
    : { deltaFrames: 0, deltaMs: clips.length > 0 ? bounded : 0 };

  const discreteKeyPlan = discreteKeys.length > 0
    ? planDiscretePropertyKeyMove(project, { shotId, keys: discreteKeys, deltaFrames })
    : null;
  const crossTypePlan = crossInput && effectiveDeltaMs !== 0
    ? batchService.planCrossTypeShift(project, { ...crossInput, deltaMs: effectiveDeltaMs })
    : crossBounds;
  if (crossTypePlan?.skipped.length) {
    throw new Error(crossTypePlan.skipped[0]!.reason);
  }
  if (
    (discreteKeyPlan?.moves.some(({ key, toTimeMs }) => toTimeMs - key.timeMs !== effectiveDeltaMs)) ||
    (crossTypePlan && crossTypePlan.deltaMs !== effectiveDeltaMs)
  ) {
    throw new Error('所选对象无法按同一个时间偏移移动。');
  }
  const totalParticipants = (discreteKeyPlan?.moves.length ?? 0) +
    (crossTypePlan?.changedCount ?? 0) + standaloneAudioClipIds.length;
  return {
    shotId,
    requestedDeltaMs: roundedDelta,
    effectiveDeltaMs,
    clamped: effectiveDeltaMs !== roundedDelta,
    frameSnapped: points.length > 0,
    changed: effectiveDeltaMs !== 0 && totalParticipants > 0,
    discreteKeyPlan,
    crossTypePlan,
    standaloneAudioClipIds,
    totalParticipants,
  };
}

/** Applies the mixed translation in one Project edit, from the captured gesture snapshot. */
export function applyMixedTimelineShift(
  items: readonly TimelineTimeSelectionRef[],
  requestedDeltaMs: number,
  options: MixedTimelineShiftOptions = {},
): MixedTimelineShiftPlan {
  const snapshot = editorProjectStore.getSnapshot();
  const shotId = shotStore.getCurrentShotId();
  const { expectedSession } = options;
  if (expectedSession && (
    snapshot !== expectedSession.snapshot ||
    shotId !== expectedSession.shotId ||
    editorProjectStore.getProjectInstanceId() !== expectedSession.instanceId
  )) {
    throw new Error('时间轴移动手势已失效，请重新拖动。');
  }
  if (!snapshot || !shotId) throw new Error('请先打开项目并选择镜头。');

  const plan = planMixedTimelineShift(snapshot.project, shotId, items, requestedDeltaMs, options);
  if (!plan.changed) return plan;

  editorProjectStore.editProject((project) => {
    if (options.preserveMiddleBeat) return previewMiddleBeat(project, shotId, items, requestedDeltaMs, options).project;
    return materializeMixedShift(project, plan, items, options);
  }, options.preserveMiddleBeat ? '局部改拍' : '混合移动时间轴对象');
  return plan;
}

function materializeMixedShift(project: Project, plan: MixedTimelineShiftPlan,
  items: readonly TimelineTimeSelectionRef[], options: MixedTimelineShiftOptions) {
  const shotId = plan.shotId;
  const clips = timelineClipRefsForTimeItems(project, shotId, items);
  const crossInput = crossTypeInput(shotId, clips, options.sharedClipPolicy,
    items.flatMap((item) => item.kind === 'part-attachment' ? [item.eventId] : []));
  let next = project;
  if (plan.discreteKeyPlan?.changed) next = applyDiscretePropertyKeyMove(next, plan.discreteKeyPlan).project;
  if (crossInput) next = batchService.applyCrossTypeShift(next, { ...crossInput, deltaMs: plan.effectiveDeltaMs });
  for (const clipId of plan.standaloneAudioClipIds) {
    const clip = next.shots.find((shot) => shot.id === shotId)?.audioClips.find((clip) => clip.id === clipId);
    if (!clip) throw new Error('找不到目标音频片段。');
    next = audioClipService.move(next, { shotId, clipId, startMs: clip.startMs + plan.effectiveDeltaMs });
  }
  return next;
}

export interface MiddleBeatSoundWindow {
  startMs: number; endMs: number;
  /** Actual candidate clips, not an immediate original-source snippet. */
  clips: AudioClip[];
}

/** Narrow creator-facing preview: exact selected middle poses and optional effects only.
 * The ordinary mixed shift remains unchanged for deliberate reordering. */
export function previewMiddleBeat(project: Project, shotId: string, items: readonly TimelineTimeSelectionRef[],
  requestedDeltaMs: number, options: MixedTimelineShiftOptions = {}) {
  if (!items.some(row => row.kind === 'property-key') ||
      items.some(row => row.kind !== 'property-key' && !(row.kind === 'clip' && row.clipKind === 'sfx')))
    throw new Error('请选择中间关键姿势和本次需要跟随的音效；对白及配乐留在原位。');
  const shot = project.shots.find(row => row.id === shotId);
  if (!shot) throw new Error('镜头已变化。');
  const plan = planMixedTimelineShift(project, shotId, items, requestedDeltaMs, options);
  const moves = plan.discreteKeyPlan?.moves ?? [];
  const fixed: { label: string; atMs: number }[] = [];
  const seen = new Set<string>();
  const addFixed = (label: string, atMs: number, key: string) => {
    if (seen.has(key)) return;
    seen.add(key); fixed.push({ label, atMs });
  };
  for (const { key, toTimeMs } of moves) {
    const layer = shot.layers.find(row => row.id === key.layerId);
    const track = layer?.shotMotion?.tracks.find(row => row.property === key.property && sameAnimationTarget(row.target, key.target));
    if (!layer || !track) throw new Error('选中的关键姿势已变化。');
    const selected = new Set(moves.filter(row => row.key.layerId === key.layerId && row.key.property === key.property &&
      sameAnimationTarget(row.key.target, key.target)).map(row => row.key.timeMs));
    const left = [...track.keys].reverse().find(row => row.timeMs < key.timeMs && !selected.has(row.timeMs));
    const right = track.keys.find(row => row.timeMs > key.timeMs && !selected.has(row.timeMs));
    if (!left || !right) throw new Error('中间姿势的两侧需要已有固定关键帧。可继续使用普通整体平移。');
    if (toTimeMs <= left.timeMs || toTimeMs >= right.timeMs) throw new Error('中间姿势会越过固定关键帧；请减小移动量。');
    const label = layer.name + ' · ' + MOTION_PROPERTY_LABELS[key.property];
    for (const endpoint of [left, right]) addFixed(label, endpoint.timeMs, JSON.stringify([key.layerId, key.target, key.property, endpoint.timeMs]));
  }
  const raw = plan.changed ? materializeMixedShift(project, plan, items, options) : project;
  const shifted = raw === project ? project : followEffectCues(project, raw);
  const next = shifted.shots.find(row => row.id === shotId)!;
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  if (!same(raw.shots.find(row => row.id === shotId)!.layers, next.layers) ||
      !same(raw.shots.find(row => row.id === shotId)!.audioClips, next.audioClips) ||
      !same(shot.dialogues, next.dialogues) || !same(shot.camera, next.camera) ||
      !same(shot.timelineEvents, next.timelineEvents) ||
      shot.audioClips.some(clip => !plan.standaloneAudioClipIds.includes(clip.id) &&
        !same(clip, next.audioClips.find(row => row.id === clip.id))) ||
      project.shots.some(row => row.id !== shotId && !same(row, shifted.shots.find(after => after.id === row.id))))
    throw new Error('本次会牵动未选的正式内容；请另选关联或使用原编辑入口。');
  const sound = plan.standaloneAudioClipIds.map(id => {
    const before = shot.audioClips.find(row => row.id === id)!;
    const after = next.audioClips.find(row => row.id === id)!;
    const overlap = (line: { startMs: number; endMs: number }, clip: { startMs: number; endMs: number }) =>
      Math.max(0, Math.min(line.endMs, clip.endMs) - Math.max(line.startMs, clip.startMs));
    return { id, name: before.name, fromMs: before.startMs, toMs: after.startMs,
      beforeEndMs: before.endMs, endMs: after.endMs,
      overlaps: next.dialogues.filter(line => overlap(line, after) > overlap(line, before)).map(line => line.text) };
  });
  // Compare every candidate against the same authored reference clock.
  // Distant endpoint poses use a bounded lead-in to the original sound,
  // never a moving window anchored to the shifted sound.
  let soundWindow: MiddleBeatSoundWindow | undefined;
  if (sound.length) {
    const originalSoundMs = Math.min(...sound.map(row => row.fromMs));
    const referenceMs = Math.min(...fixed.map(row => row.atMs), ...moves.map(row => row.key.timeMs), originalSoundMs);
    const startMs = Math.max(0, referenceMs, originalSoundMs - 750);
    const endMs = Math.min(next.durationMs, startMs + 1800);
    const clips = next.audioClips.filter(clip => plan.standaloneAudioClipIds.includes(clip.id));
    // Keep every candidate's start (including its original lead silence)
    // inside the fixed window. The shared audio scheduler already clips the
    // tail to endMs; the clip length says nothing about where sound begins.
    const fits = clips.every(clip => clip.startMs >= startMs && clip.startMs < endMs) &&
      moves.every(move => move.toTimeMs >= startMs && move.toTimeMs < endMs);
    if (fits && endMs > startMs && clips.length) soundWindow = { startMs, endMs, clips };
  }
  return { project: shifted, plan, fixed, sound, soundWindow,
    impactStartMs: Math.min(...fixed.map(row => row.atMs), ...sound.map(row => Math.min(row.fromMs, row.toMs))),
    impactEndMs: Math.max(...fixed.map(row => row.atMs), ...sound.map(row => Math.max(row.beforeEndMs, row.endMs))) };
}
