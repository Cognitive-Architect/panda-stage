import {
  AudioClipService,
  TimelineEventBatchService,
  applyDiscretePropertyKeyMove,
  audioClipDurationMs,
  planDiscretePropertyKeyMove,
  type BatchBoundaryMode,
  type CrossTypeBatchShiftPlan,
  type DiscretePropertyKeyMovePlan,
  type DiscretePropertyKeyRef,
  type Project,
  type SharedAudioClipPolicy,
} from '../../../domain';
import { editorProjectStore } from '../../stores/EditorProjectStore';
import { shotStore } from '../../stores/shotStore';
import type { TimelineTimeSelectionRef } from '../../stores/selectionStore';

const batchService = new TimelineEventBatchService();
const audioClipService = new AudioClipService();

export interface MixedTimelineShiftOptions {
  readonly sharedClipPolicy?: SharedAudioClipPolicy;
  readonly boundaryMode?: BatchBoundaryMode;
}

export interface MixedTimelineShiftPlan {
  readonly shotId: string;
  readonly requestedDeltaMs: number;
  readonly effectiveDeltaMs: number;
  readonly clamped: boolean;
  readonly changed: boolean;
  readonly discreteKeyPlan: DiscretePropertyKeyMovePlan | null;
  readonly crossTypePlan: CrossTypeBatchShiftPlan | null;
  readonly standaloneAudioClipIds: readonly string[];
  readonly totalParticipants: number;
}

function partitionTimeSelection(
  project: Project,
  shotId: string,
  items: readonly TimelineTimeSelectionRef[],
): {
  discreteKeys: DiscretePropertyKeyRef[];
  dialogueIds: string[];
  eventIds: string[];
  standaloneAudioIds: string[];
} {
  const shot = project.shots.find((candidate) => candidate.id === shotId);
  const discreteKeys: DiscretePropertyKeyRef[] = [];
  const dialogueIds: string[] = [];
  const eventIds: string[] = [];
  const standaloneAudioIds: string[] = [];

  for (const item of items) {
    if (item.kind === 'property-key') {
      discreteKeys.push({
        layerId: item.layerId,
        target: item.target,
        property: item.property,
        timeMs: item.timeMs,
      });
    } else if (item.kind === 'clip') {
      if (item.clipKind === 'dialogue') {
        if (!dialogueIds.includes(item.clipId)) dialogueIds.push(item.clipId);
      } else if (item.clipKind === 'character-action') {
        if (!eventIds.includes(item.clipId)) eventIds.push(item.clipId);
      } else if (item.clipKind === 'bgm' || item.clipKind === 'sfx') {
        if (shot?.audioClips.some((c) => c.id === item.clipId && c.role === item.clipKind)) {
          if (!standaloneAudioIds.includes(item.clipId)) standaloneAudioIds.push(item.clipId);
        }
      }
    }
  }
  return { discreteKeys, dialogueIds, eventIds, standaloneAudioIds };
}

/**
 * Plans a mixed-type direct shift across discrete property keys, character actions,
 * dialogues (including linked performances & shared audio clips), and standalone
 * BGM/SFX clips using ONE common feasible delta so relative spacing is preserved.
 */
export function planMixedTimelineShift(
  project: Project,
  shotId: string,
  items: readonly TimelineTimeSelectionRef[],
  requestedDeltaMs: number,
  options: MixedTimelineShiftOptions = {},
): MixedTimelineShiftPlan {
  const shot = project.shots.find((candidate) => candidate.id === shotId);
  if (!shot) {
    throw new Error('找不到当前镜头。');
  }
  const roundedDelta = Math.round(requestedDeltaMs);
  const { discreteKeys, dialogueIds, eventIds, standaloneAudioIds } = partitionTimeSelection(
    project,
    shotId,
    items,
  );

  let commonMinDeltaMs = -shot.durationMs;
  let commonMaxDeltaMs = shot.durationMs;

  // 1. Constrain by discrete property keys (0ms protected keys cannot move; non-zero keys stay in [0, shot.durationMs]).
  for (const ref of discreteKeys) {
    if (ref.timeMs === 0) {
      commonMinDeltaMs = Math.max(commonMinDeltaMs, 0);
      commonMaxDeltaMs = Math.min(commonMaxDeltaMs, 0);
    } else {
      commonMinDeltaMs = Math.max(commonMinDeltaMs, -ref.timeMs);
      commonMaxDeltaMs = Math.min(commonMaxDeltaMs, shot.durationMs - ref.timeMs);
    }
  }

  // 2. Constrain by standalone audio clips.
  for (const clipId of standaloneAudioIds) {
    const clip = shot.audioClips.find((c) => c.id === clipId);
    if (!clip) continue;
    const dur = audioClipDurationMs(clip);
    commonMinDeltaMs = Math.max(commonMinDeltaMs, -clip.startMs);
    commonMaxDeltaMs = Math.min(commonMaxDeltaMs, shot.durationMs - (clip.startMs + dur));
  }

  // 3. Constrain by dialogues and events to stay within shot bounds.
  for (const dialogueId of dialogueIds) {
    const d = shot.dialogues.find((entry) => entry.id === dialogueId);
    if (!d) continue;
    commonMinDeltaMs = Math.max(commonMinDeltaMs, -d.startMs);
    commonMaxDeltaMs = Math.min(commonMaxDeltaMs, shot.durationMs - d.endMs);
  }
  for (const eventId of eventIds) {
    const ev = shot.timelineEvents.find((entry) => entry.id === eventId);
    if (!ev) continue;
    if ('startMs' in ev && 'endMs' in ev) {
      commonMinDeltaMs = Math.max(commonMinDeltaMs, -ev.startMs);
      commonMaxDeltaMs = Math.min(commonMaxDeltaMs, shot.durationMs - ev.endMs);
    }
  }

  if (commonMinDeltaMs > commonMaxDeltaMs) {
    throw new Error('所选混合对象之间没有共同可行的移动范围（可能包含 0ms 保护关键帧或边界冲突）。');
  }

  const effectiveDeltaMs = Math.min(
    commonMaxDeltaMs,
    Math.max(commonMinDeltaMs, roundedDelta),
  );
  const deltaFrames = Math.round((effectiveDeltaMs * 24) / 1_000);

  const discreteKeyPlan =
    discreteKeys.length > 0
      ? planDiscretePropertyKeyMove(project, {
          shotId,
          keys: discreteKeys,
          deltaFrames,
        })
      : null;

  const crossTypePlan =
    dialogueIds.length > 0 || eventIds.length > 0
      ? batchService.planCrossTypeShift(project, {
          shotId,
          dialogueIds,
          eventIds,
          deltaMs: effectiveDeltaMs,
          ...(options.sharedClipPolicy ? { sharedClipPolicy: options.sharedClipPolicy } : {}),
          ...(options.boundaryMode ? { boundaryMode: options.boundaryMode } : {}),
        })
      : null;

  const totalParticipants =
    discreteKeys.length +
    (crossTypePlan ? crossTypePlan.changedCount : 0) +
    standaloneAudioIds.length;

  return {
    shotId,
    requestedDeltaMs: roundedDelta,
    effectiveDeltaMs,
    clamped: effectiveDeltaMs !== roundedDelta,
    changed: effectiveDeltaMs !== 0 && totalParticipants > 0,
    discreteKeyPlan,
    crossTypePlan,
    standaloneAudioClipIds: standaloneAudioIds,
    totalParticipants,
  };
}

/**
 * Applies a mixed-type direct shift in ONE atomic Project snapshot and ONE History commit.
 */
export function applyMixedTimelineShift(
  items: readonly TimelineTimeSelectionRef[],
  requestedDeltaMs: number,
  options: MixedTimelineShiftOptions = {},
): MixedTimelineShiftPlan {
  const snapshot = editorProjectStore.getSnapshot();
  const shotId = shotStore.getCurrentShotId();
  if (!snapshot || !shotId) {
    throw new Error('请先打开项目并选择镜头。');
  }
  const plan = planMixedTimelineShift(
    snapshot.project,
    shotId,
    items,
    requestedDeltaMs,
    options,
  );
  if (!plan.changed) return plan;

  const { dialogueIds, eventIds, standaloneAudioIds } = partitionTimeSelection(
    snapshot.project,
    shotId,
    items,
  );

  editorProjectStore.editProject((project) => {
    let next = project;
    if (plan.discreteKeyPlan && plan.discreteKeyPlan.changed) {
      next = applyDiscretePropertyKeyMove(next, plan.discreteKeyPlan).project;
    }
    if (dialogueIds.length > 0 || eventIds.length > 0) {
      next = batchService.applyCrossTypeShift(next, {
        shotId,
        dialogueIds,
        eventIds,
        deltaMs: plan.effectiveDeltaMs,
        ...(options.sharedClipPolicy ? { sharedClipPolicy: options.sharedClipPolicy } : {}),
        ...(options.boundaryMode ? { boundaryMode: options.boundaryMode } : {}),
      });
    }
    for (const clipId of standaloneAudioIds) {
      const currentShot = next.shots.find((s) => s.id === shotId);
      const clip = currentShot?.audioClips.find((c) => c.id === clipId);
      if (!clip) continue;
      next = audioClipService.move(next, {
        shotId,
        clipId,
        startMs: clip.startMs + plan.effectiveDeltaMs,
      });
    }
    return next;
  }, '混合移动时间轴对象');

  return plan;
}
