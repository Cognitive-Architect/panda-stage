import { isAutomaticSpeechDisabled } from '../models/speechPerformance';
import type { MouthPoseCategory, MouthPoseEvent, Project, Shot, TimelineEvent } from '../models';
import { ProjectSchema } from '../models';
import { resolveDialogueVoiceParts, resolveDialogueVoiceClip } from '../selectors/dialogue-voice';
import { resolveDialogueSpeakerLayer } from '../selectors/dialogue-speaker';
import { exportFrameTimeMs, firstExportFrameTimeAtOrAfter } from '../timeline/frame-grid';

export interface MouthPoseWindow { startMs: number; endMs: number }
export interface MouthPoseDraftSegment extends MouthPoseWindow { category: MouthPoseCategory }
interface MouthPoseSelection extends MouthPoseWindow {
  shotId: string;
  layerId: string;
  dialogueId: string;
}

export function intersectMouthPoseWindow(a: MouthPoseWindow, b: MouthPoseWindow): MouthPoseWindow | null {
  const startMs = Math.max(a.startMs, b.startMs);
  const endMs = Math.min(a.endMs, b.endMs);
  return startMs < endMs ? { startMs, endMs } : null;
}

export function selectMouthPoseGeneration(project: Project, selection: MouthPoseSelection) {
  const shot = project.shots.find((item) => item.id === selection.shotId);
  const layer = shot?.layers.find((item) => item.id === selection.layerId);
  const characterId = layer?.source.kind === 'character' ? layer.source.characterId : undefined;
  const character = project.characters.find((item) => item.id === characterId);
  const dialogue = shot?.dialogues.find((item) => item.id === selection.dialogueId);
  if (!shot || !layer || layer.locked || !character?.mouthPoseSet || characterId !== dialogue?.characterId) {
    throw new Error('请选择当前对白角色的一个可编辑镜头实例，并配置口型。');
  }
  if (dialogue && isAutomaticSpeechDisabled(dialogue)) throw new Error('请先启用这条对白的自动说话表现。');
  // An authoring request owns a persistent occurrence, not a temporary
  // visibility winner. With two occurrences, bind explicitly before analysis.
  if (dialogue && resolveDialogueSpeakerLayer(shot, dialogue)?.id !== selection.layerId) {
    throw new Error('请先在对白属性中绑定具体说话实例。');
  }
  const editable = dialogue?.voiceSplice ? intersectMouthPoseWindow(selection, dialogue) : selection;
  if (!editable) throw new Error('这段替录不在可编辑台词时间内，不能宣称已经对嘴。');
  const voices = dialogue ? resolveDialogueVoiceParts(shot, dialogue, id => project.assets.find(item => item.id === id)) : [];
  const picked = voices.filter(part => intersectMouthPoseWindow(editable, part));
  if (picked.length > 1) throw new Error('请逐段分析局部换录的实际录音。');
  const voice = picked[0];
  if (!dialogue || !voice || voice.asset.durationMs === undefined || !voice.asset.sha256) {
    throw new Error('请先为这段对白绑定可读的配音。');
  }
  if (!Number.isSafeInteger(selection.startMs) || !Number.isSafeInteger(selection.endMs) ||
      selection.startMs < 0 || selection.endMs > shot.durationMs ||
      selection.startMs >= selection.endMs) throw new Error('请选择镜头内的有效时间范围。');
  const { clip, asset } = voice;
  const audio = intersectMouthPoseWindow(editable, voice);
  if (!audio || audio.endMs - audio.startMs > 120_000) throw new Error('所选范围须包含配音，单次最多分析 120 秒。');
  return {
    shot, layer, dialogue, poseSet: character.mouthPoseSet, asset, sha256: voice.asset.sha256, audio,
    sourceStartMs: clip.offsetMs + audio.startMs - clip.startMs,
  };
}

function replaceEvents(project: Project, shot: Shot, timelineEvents: TimelineEvent[]): Project {
  return ProjectSchema.parse({
    ...project,
    shots: project.shots.map((item) => item.id === shot.id ? { ...item, timelineEvents } : item),
  });
}

function subtract(window: MouthPoseWindow, blockers: readonly MouthPoseWindow[]): MouthPoseWindow[] {
  let startMs = window.startMs;
  const result: MouthPoseWindow[] = [];
  for (const blocker of blockers) {
    if (blocker.endMs <= startMs) continue;
    if (blocker.startMs >= window.endMs) break;
    if (blocker.startMs > startMs) result.push({ startMs, endMs: blocker.startMs });
    startMs = blocker.endMs;
    if (startMs >= window.endMs) return result;
  }
  if (startMs < window.endMs) result.push({ startMs, endMs: window.endMs });
  return result;
}

export function applyMouthPoseDraft(
  project: Project, selection: MouthPoseSelection, draft: readonly MouthPoseDraftSegment[], createId: () => string,
): Project {
  const { shot, poseSet, audio } = selectMouthPoseGeneration(project, selection);
  let cursor = selection.startMs;
  for (const segment of draft) {
    if (segment.startMs !== cursor || segment.endMs <= cursor || !poseSet.analyzerMapping[segment.category]) {
      throw new Error('口型草稿时间或映射无效，请重新生成。');
    }
    cursor = segment.endMs;
  }
  if (cursor !== selection.endMs || draft.length > 6_000) throw new Error('口型草稿范围不完整。');

  // Export samples one project-wide grid. A Shot after an off-grid cut has
  // that same grid shifted by its own start time.
  const shotStartMs = project.shots.slice(0, project.shots.indexOf(shot))
    .reduce((start, item) => start + item.durationMs, 0);
  const snap = (timeMs: number) =>
    exportFrameTimeMs(Math.round((shotStartMs + timeMs) * project.fps / 1_000), project.fps) - shotStartMs;
  const hasSample = (window: MouthPoseWindow): boolean =>
    firstExportFrameTimeAtOrAfter(shotStartMs + window.startMs, project.fps) < shotStartMs + window.endMs;
  if (!hasSample(audio)) throw new Error('这段范围没有可显示口型的帧，请稍微扩大范围。');

  const manuals = shot.timelineEvents.filter((event) =>
    event.type === 'mouth-pose' && event.origin === 'manual' && event.layerId === selection.layerId)
    .sort((a, b) => a.startMs - b.startMs);
  const retained = shot.timelineEvents.flatMap((event): TimelineEvent[] => {
    if (selection.dialogueId && shot.dialogues.find(line => line.id === selection.dialogueId)
      ?.voiceSplice?.beforeGeneratedMouthPoses?.includes(event.id)) return [event];
    if (event.type !== 'mouth-pose' || event.origin !== 'generated' ||
        event.layerId !== selection.layerId || event.dialogueId !== selection.dialogueId ||
        !intersectMouthPoseWindow(event, selection)) return [event];
    return subtract(event, [selection]).filter(hasSample)
      .map((window, index) => ({ ...event, ...window, id: index ? createId() : event.id }));
  });
  const generationId = createId();
  const generated: MouthPoseEvent[] = [];
  for (const [index, segment] of draft.entries()) {
    const snapped = intersectMouthPoseWindow(audio, {
      startMs: index === 0 ? selection.startMs : snap(segment.startMs),
      endMs: index === draft.length - 1 ? selection.endMs : snap(segment.endMs),
    });
    if (!snapped) continue;
    for (const window of subtract(snapped, manuals).filter(hasSample)) {
      const poseId = poseSet.analyzerMapping[segment.category];
      const last = generated.at(-1);
      if (last?.poseId === poseId && last.endMs === window.startMs) {
        last.endMs = window.endMs;
      } else {
        generated.push({ ...window, id: createId(), type: 'mouth-pose', origin: 'generated', poseId,
          generationId, layerId: selection.layerId, dialogueId: selection.dialogueId });
      }
    }
  }
  return replaceEvents(project, shot, [...retained, ...generated]);
}

export function setManualMouthPose(project: Project, shotId: string, layerId: string, id: string,
  values: MouthPoseWindow & { poseId: string; dialogueId?: string }): Project {
  const shot = project.shots.find((item) => item.id === shotId);
  if (!shot || !shot.layers.some((layer) => layer.id === layerId && !layer.locked)) throw new Error('口型图层不可编辑。');
  const existing = shot.timelineEvents.find((event) => event.id === id);
  if (existing && (existing.type !== 'mouth-pose' || existing.layerId !== layerId)) throw new Error('找不到该口型段。');
  const dialogueId = existing?.type === 'mouth-pose' ? existing.dialogueId : values.dialogueId;
  const updated: MouthPoseEvent = {
    id, layerId, type: 'mouth-pose', origin: 'manual', poseId: values.poseId,
    startMs: values.startMs, endMs: values.endMs, ...(dialogueId ? { dialogueId } : {}),
  };
  return replaceEvents(project, shot, [...shot.timelineEvents.filter((event) => event.id !== id), updated]);
}

export function resolveMouthPoseEvent(
  shot: Shot, layerId: string, timeMs: number,
  acceptsGenerated: (event: MouthPoseEvent) => boolean = () => true,
): MouthPoseEvent | undefined {
  let winner: MouthPoseEvent | undefined;
  for (const event of shot.timelineEvents) {
    if (event.type !== 'mouth-pose' || event.layerId !== layerId ||
        event.startMs > timeMs || timeMs >= event.endMs ||
        (event.origin === 'generated' && !acceptsGenerated(event))) continue;
    if (!winner || (event.origin === winner.origin
      ? event.startMs > winner.startMs || (event.startMs === winner.startMs && event.id > winner.id)
      : event.origin === 'manual')) winner = event;
  }
  return winner;
}

export type DialogueMouthPoseMove =
  | { readonly dialogueId: string; readonly deltaMs: number }
  | ReadonlyMap<string, number>
  | Readonly<Record<string, number>>;

function resolveMovedDeltaMs(
  moved: DialogueMouthPoseMove | undefined,
  dialogueId: string,
): number {
  if (!moved) return 0;
  if (moved instanceof Map) {
    return moved.get(dialogueId) ?? 0;
  }
  if (
    'dialogueId' in moved &&
    'deltaMs' in moved &&
    typeof moved.dialogueId === 'string' &&
    typeof moved.deltaMs === 'number'
  ) {
    return moved.dialogueId === dialogueId ? moved.deltaMs : 0;
  }
  const value = (moved as Readonly<Record<string, number>>)[dialogueId];
  return typeof value === 'number' ? value : 0;
}

export function reconcileDialogueMouthPoses(
  before: Shot,
  after: Shot,
  moved?: DialogueMouthPoseMove,
  preserveManualDialogueId?: string,
): TimelineEvent[] {
  return after.timelineEvents.flatMap((event): TimelineEvent[] => {
    if (event.type !== 'mouth-pose' || !event.dialogueId) return [event];
    const oldDialogue = before.dialogues.find((item) => item.id === event.dialogueId);
    const dialogue = after.dialogues.find((item) => item.id === event.dialogueId);
    if (!dialogue) return [];
    if (dialogue.voiceSplice && event.origin === 'generated' && oldDialogue?.characterId === dialogue.characterId &&
      oldDialogue?.speakerLayerId === dialogue.speakerLayerId) return [event];
    if (oldDialogue && oldDialogue.characterId !== dialogue.characterId) {
      if (event.origin !== 'manual') return [];
      const detached = { ...event };
      delete detached.dialogueId;
      return [detached];
    }
    const delta = resolveMovedDeltaMs(moved, event.dialogueId);
    const oldClip = oldDialogue && resolveDialogueVoiceClip(before, oldDialogue);
    const clip = resolveDialogueVoiceClip(after, dialogue);
    const voiceChanged = Boolean(oldClip || clip) && !(
      oldClip?.assetId === clip?.assetId && oldClip?.startMs === clip?.startMs &&
      oldClip?.endMs === clip?.endMs && oldClip?.offsetMs === clip?.offsetMs
    );
    const window = intersectMouthPoseWindow(dialogue, { startMs: event.startMs + delta, endMs: event.endMs + delta });
    if (event.origin === 'manual' && delta === 0 &&
      (voiceChanged || preserveManualDialogueId === dialogue.id)) {
      if (window?.startMs === event.startMs && window.endMs === event.endMs) return [event];
      // The hand-authored performance stays on the instance. Only the
      // association no longer fits the automatically adjusted dialogue.
      const detached = { ...event };
      delete detached.dialogueId;
      return [detached];
    }
    if (event.origin === 'manual') return window ? [{ ...event, ...window }] : [];
    if (oldDialogue?.speakerLayerId !== dialogue.speakerLayerId &&
      resolveDialogueSpeakerLayer(after, dialogue)?.id !== event.layerId) return [];
    if (!clip) return [];
    if (!oldDialogue) {
      // A duplicated line already shifted its events and now owns its own clip.
      const clipped = intersectMouthPoseWindow(clip, event);
      return clipped ? [{ ...event, ...clipped }] : [];
    }
    if (!oldClip || oldClip.assetId !== clip.assetId) return [];
    if (!voiceChanged && (dialogue.startMs === oldDialogue.startMs && dialogue.endMs === oldDialogue.endMs)) return [event];
    // Keep only previously analyzed source audio. Map its source clock to
    // the new playback position, then trim the result to the new clip.
    const analyzed = intersectMouthPoseWindow(event, oldClip);
    if (!analyzed) return [];
    const shift = (clip.startMs - clip.offsetMs) - (oldClip.startMs - oldClip.offsetMs);
    const clipped = intersectMouthPoseWindow(clip, {
      startMs: analyzed.startMs + shift,
      endMs: analyzed.endMs + shift,
    });
    return clipped ? [{ ...event, ...clipped }] : [];
  });
}
