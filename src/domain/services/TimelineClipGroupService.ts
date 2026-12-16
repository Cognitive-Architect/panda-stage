import { audioClipDurationMs } from '../audio-contract';
import { ProjectSchema, type Project } from '../models/project';
import type { CharacterActionEvent } from '../models/timeline-event';
import { DialogueService, type SharedAudioClipPolicy } from './DialogueService';

export type TimelineClipRef =
  | { readonly kind: 'character-action'; readonly clipId: string; readonly layerId: string }
  | { readonly kind: 'dialogue'; readonly clipId: string }
  | { readonly kind: 'bgm' | 'sfx'; readonly clipId: string };

export interface ClipGroupMovePlan {
  readonly shotId: string;
  readonly requestedDeltaMs: number;
  readonly effectiveDeltaMs: number;
  readonly commonMinDeltaMs: number;
  readonly commonMaxDeltaMs: number;
  readonly clamped: boolean;
  readonly changed: boolean;
  readonly clips: readonly TimelineClipRef[];
  readonly sharedAudioClipPolicy: SharedAudioClipPolicy;
  readonly includedDialogueIds: readonly string[];
  readonly splitAudioClipIds: readonly string[];
}

const dialogueService = new DialogueService();

function deduplicateClipRefs(clips: readonly TimelineClipRef[]): TimelineClipRef[] {
  const seen = new Set<string>();
  const unique: TimelineClipRef[] = [];
  for (const clip of clips) {
    const key = `${clip.kind}:${clip.clipId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(clip);
  }
  return unique;
}

/**
 * Plan a unified group move across heterogeneous timeline clips (character actions,
 * dialogues + bound audio, standalone BGM/SFX) from a single Project snapshot.
 *
 * Adapted from OpenCut Classic `group-move/resolve-move.ts` and
 * `group-resize/compute-resize.ts` (cf5e79e, MIT): intersects every participating
 * clip's feasible `[minDeltaMs, maxDeltaMs]` interval so all clips share ONE
 * uniform `effectiveDeltaMs`, preserving relative spacing and durations without
 * per-clip clamping.
 */
export function planClipGroupMove(
  project: Project,
  input: {
    readonly shotId: string;
    readonly clips: readonly TimelineClipRef[];
    readonly requestedDeltaMs: number;
    readonly sharedAudioClipPolicy?: SharedAudioClipPolicy;
  },
): ClipGroupMovePlan {
  const shot = project.shots.find((s) => s.id === input.shotId);
  if (!shot) throw new Error('找不到当前镜头。');
  const uniqueClips = deduplicateClipRefs(input.clips);
  if (uniqueClips.length === 0) {
    throw new Error('请先选择要移动的片段。');
  }
  if (!Number.isFinite(input.requestedDeltaMs)) {
    throw new Error('移动偏移量必须是有效数字。');
  }
  const requestedDeltaMs = Math.round(input.requestedDeltaMs);
  const sharedAudioClipPolicy = input.sharedAudioClipPolicy ?? 'split';

  let commonMinDeltaMs = Number.NEGATIVE_INFINITY;
  let commonMaxDeltaMs = Number.POSITIVE_INFINITY;

  const selectedActionIds = new Set(uniqueClips.filter(c => c.kind === 'character-action').map(c => c.clipId));
  const selectedDialogueIds: string[] = [];

  for (const ref of uniqueClips) {
    if (ref.kind === 'character-action') {
      const layer = shot.layers.find((l) => l.id === ref.layerId);
      if (!layer) throw new Error('找不到动作片段所属图层。');
      if (layer.locked) throw new Error(`图层「${layer.name}」已锁定，无法移动动作片段。`);
      const event = shot.timelineEvents.find(
        (e): e is CharacterActionEvent =>
          e.type === 'character-action' && e.id === ref.clipId && e.layerId === ref.layerId,
      );
      if (!event) throw new Error('找不到目标动作片段。');

      let minD = -event.startMs;
      let maxD = shot.durationMs - event.endMs;
      const source = layer.source;
      const owner = source.kind === 'character' ? project.characters.find(c => c.id === source.characterId) : undefined;
      const layered = (id: string) => owner?.actions?.some(action => action.id === id && 'kind' in action);
      for (const sibling of shot.timelineEvents) {
        if (sibling.type !== 'character-action' || sibling.layerId !== ref.layerId ||
            selectedActionIds.has(sibling.id) || (layered(event.actionId) && layered(sibling.actionId))) continue;
        if (sibling.endMs <= event.startMs) minD = Math.max(minD, sibling.endMs - event.startMs);
        else if (sibling.startMs >= event.endMs) maxD = Math.min(maxD, sibling.startMs - event.endMs);
      }

      commonMinDeltaMs = Math.max(commonMinDeltaMs, minD);
      commonMaxDeltaMs = Math.min(commonMaxDeltaMs, maxD);
    } else if (ref.kind === 'dialogue') {
      const dialogue = shot.dialogues.find((d) => d.id === ref.clipId);
      if (!dialogue) throw new Error('找不到目标对白片段。');
      selectedDialogueIds.push(dialogue.id);
      commonMinDeltaMs = Math.max(commonMinDeltaMs, -dialogue.startMs);
      commonMaxDeltaMs = Math.min(commonMaxDeltaMs, shot.durationMs - dialogue.endMs);
    } else {
      const clip = shot.audioClips.find((c) => c.id === ref.clipId && c.role === ref.kind);
      if (!clip) throw new Error('找不到目标音频片段。');
      const dur = audioClipDurationMs(clip);
      commonMinDeltaMs = Math.max(commonMinDeltaMs, -clip.startMs);
      commonMaxDeltaMs = Math.min(commonMaxDeltaMs, shot.durationMs - (clip.startMs + dur));
    }
  }

  let includedDialogueIds: readonly string[] = selectedDialogueIds;
  let splitAudioClipIds: readonly string[] = [];

  if (selectedDialogueIds.length > 0) {
    const dialogueProbe = dialogueService.planMoveMany(project, {
      shotId: input.shotId,
      dialogueIds: selectedDialogueIds,
      deltaMs: 0,
      sharedClipPolicy: sharedAudioClipPolicy,
    });
    includedDialogueIds = dialogueProbe.includedDialogueIds;
    splitAudioClipIds = dialogueProbe.splitAudioClipIds;
    // Voice clips can extend before or after their dialogue. Fold their limits
    // into the shared delta instead of finding out at the final validation.
    commonMinDeltaMs = Math.max(commonMinDeltaMs, dialogueProbe.allowedDeltaRange.minDeltaMs);
    commonMaxDeltaMs = Math.min(commonMaxDeltaMs, dialogueProbe.allowedDeltaRange.maxDeltaMs);
    const includedSet = new Set([...selectedDialogueIds, ...includedDialogueIds]);
    const unselectedDialogues = shot.dialogues.filter(
      (entry) => !includedSet.has(entry.id) && entry.endMs > entry.startMs,
    );
    // Also constrain common bounds by any implicitly included shared-clip dialogues
    // and non-overlap against unselected timed dialogues.
    for (const id of includedSet) {
      const d = shot.dialogues.find((entry) => entry.id === id);
      if (!d) continue;
      let minD = -d.startMs;
      let maxD = shot.durationMs - d.endMs;
      for (const other of unselectedDialogues) {
        if (other.endMs <= d.startMs) {
          minD = Math.max(minD, other.endMs - d.startMs);
        } else if (other.startMs >= d.endMs) {
          maxD = Math.min(maxD, other.startMs - d.endMs);
        }
      }
      commonMinDeltaMs = Math.max(commonMinDeltaMs, minD);
      commonMaxDeltaMs = Math.min(commonMaxDeltaMs, maxD);
    }
  }

  if (commonMinDeltaMs > commonMaxDeltaMs) {
    throw new Error('所选片段之间存在边界或重叠冲突，没有共同可行的移动范围。');
  }

  const effectiveDeltaMs = Math.min(
    commonMaxDeltaMs,
    Math.max(commonMinDeltaMs, requestedDeltaMs),
  );

  if (selectedDialogueIds.length > 0 && effectiveDeltaMs !== 0) {
    const validated = dialogueService.planMoveMany(project, {
      shotId: input.shotId,
      dialogueIds: selectedDialogueIds,
      deltaMs: effectiveDeltaMs,
      sharedClipPolicy: sharedAudioClipPolicy,
    });
    includedDialogueIds = validated.includedDialogueIds;
    splitAudioClipIds = validated.splitAudioClipIds;
  }

  return {
    shotId: input.shotId,
    requestedDeltaMs,
    effectiveDeltaMs,
    commonMinDeltaMs,
    commonMaxDeltaMs,
    clamped: effectiveDeltaMs !== requestedDeltaMs,
    changed: effectiveDeltaMs !== 0,
    clips: uniqueClips,
    sharedAudioClipPolicy,
    includedDialogueIds,
    splitAudioClipIds,
  };
}

/** Apply a validated `ClipGroupMovePlan` atomically as one Project transition. */
export function applyClipGroupMove(project: Project, plan: ClipGroupMovePlan): Project {
  if (!plan.changed) return project;
  let nextProject = project;

  const dialogueIds = plan.clips.filter((c) => c.kind === 'dialogue').map((c) => c.clipId);
  if (dialogueIds.length > 0) {
    nextProject = dialogueService.moveMany(nextProject, {
      shotId: plan.shotId,
      dialogueIds,
      deltaMs: plan.effectiveDeltaMs,
      sharedClipPolicy: plan.sharedAudioClipPolicy,
    });
  }

  const actionIds = new Set(
    plan.clips.filter((c) => c.kind === 'character-action').map((c) => c.clipId),
  );
  const standaloneAudioIds = new Set(
    plan.clips.filter((c) => c.kind === 'bgm' || c.kind === 'sfx').map((c) => c.clipId),
  );

  if (actionIds.size > 0 || standaloneAudioIds.size > 0) {
    nextProject = ProjectSchema.parse({
      ...nextProject,
      shots: nextProject.shots.map((shot) => {
        if (shot.id !== plan.shotId) return shot;
        return {
          ...shot,
          timelineEvents: shot.timelineEvents.map((event) => {
            if (event.type !== 'character-action' || !actionIds.has(event.id)) return event;
            return {
              ...event,
              startMs: event.startMs + plan.effectiveDeltaMs,
              endMs: event.endMs + plan.effectiveDeltaMs,
            };
          }),
          audioClips: shot.audioClips.map((clip) => {
            if (!standaloneAudioIds.has(clip.id)) return clip;
            const dur = audioClipDurationMs(clip);
            const nextStart = clip.startMs + plan.effectiveDeltaMs;
            return {
              ...clip,
              startMs: nextStart,
              endMs: nextStart + dur,
            };
          }),
        };
      }),
    });
  }

  return nextProject;
}
