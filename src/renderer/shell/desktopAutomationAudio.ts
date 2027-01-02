import { applySingleLineMouthFill } from '../../domain/services/MouthPoseRuleService';
import type { RecordingSteps } from '../../domain/services/DialogueService';
import { AudioClipService, DialogueService, integerFrameSpanMs, resolveTimelineFrameTime, type AudioClip, type Dialogue, type Project } from '../../domain';
import { deleteMouthCueEvent, upsertMouthCueEventAtTime } from '../../domain/services/MouthCueEventService';
import type { DesktopAutomationRendererRequest } from '../../shared/desktop-automation-api';
import { editorProjectStore } from '../stores/EditorProjectStore';

type SoundCommand = Extract<DesktopAutomationRendererRequest['command'], {
  name: 'audio.place' | 'audio.edit' | 'dialogue.create' | 'dialogue.edit' | 'mouth.cue';
}>;
const clips = new AudioClipService();
const dialogues = new DialogueService({ ownsValidatedSnapshot: editorProjectStore.ownsValidatedSnapshot });

type SoundEditResult = { project: Project; label: string; value: Record<string, unknown> };

export function dialogueReceipt(dialogue: Dialogue, audioClips: readonly AudioClip[]) {
  const voice = audioClips.find(clip => clip.id === dialogue.audioClipId);
  return {
    dialogueId: dialogue.id, speakerType: dialogue.speakerType ?? 'character', characterId: dialogue.characterId ?? null,
    voiceProfileId: dialogue.voiceProfileId ?? null,
    voiceProfileInherits: dialogue.voiceProfileInherits ?? false, voiceContext: dialogue.voiceContext ?? 'speech',
    speechArrangement: dialogue.speechArrangement ?? null,
    speakerLayerId: dialogue.speakerLayerId ?? null, startMs: dialogue.startMs, endMs: dialogue.endMs,
    audioClipId: dialogue.audioClipId ?? null, voiceSplice: dialogue.voiceSplice ?? null, voice: voice ? audioReceipt(voice) : null,
    preparedAudio: dialogue.preparedAudio ?? null, audioDurationMode: dialogue.audioDurationMode ?? null,
    subtitle: { hidden: dialogue.subtitleHidden ?? false, styleId: dialogue.subtitleStyleId,
      inheritsStyle: dialogue.subtitleStyleInherits ?? false, localStyle: dialogue.subtitleLocalStyle ?? null,
      anchorY: dialogue.subtitleAnchorY ?? null, window: dialogue.subtitleWindow ?? null, revealMs: dialogue.subtitleRevealMs ?? null },
  };
}

function audioReceipt(clip: AudioClip) {
  return { clipId: clip.id, assetId: clip.assetId, title: clip.name, role: clip.role,
    startMs: clip.startMs, endMs: clip.endMs, offsetMs: clip.offsetMs, volume: clip.volume, ...(clip.muted ? { muted: true } : {}) };
}

function applyDialogueEdit(project: Project, command: Extract<SoundCommand, { name: 'dialogue.edit' }>,
  assertAssetAvailable: (id: string) => void, recordingSteps?: RecordingSteps): SoundEditResult {
  const { shotId, dialogueId, edit } = command;
  const target = { shotId, dialogueId };
  const shot = project.shots.find(candidate => candidate.id === shotId);
  if (!shot) throw new Error('指定镜头不存在。');
  const dialogue = shot.dialogues.find(candidate => candidate.id === dialogueId);
  if (!dialogue) throw new Error('指定镜头中没有该对白。');
  let next: Project;
  let label: string;
  switch (edit.kind) {
    case 'speaker':
      next = dialogues.update(project, { ...target, ...(edit.speaker.kind === 'narrator'
        ? { speakerType: 'narrator' }
        : { characterId: edit.speaker.characterId, speakerLayerId: edit.speaker.layerId, useAutomaticSpeaker: !edit.speaker.layerId }) });
      label = '修改对白说话人';
      break;
    case 'arrange':
      if (dialogue.preparedAudio) assertAssetAvailable(dialogue.preparedAudio.assetId);
      next = dialogues.arrange(project, { ...target, frameSpanMs: integerFrameSpanMs(), startMs: edit.startMs });
      label = '安排对白';
      break;
    case 'speech.arrangement':
      next = dialogues.setSpeechArrangement(project, shotId, dialogueId, edit.arrangement);
      label = '选择单句自动演法';
      break;
    case 'voice.profile':
      next = dialogues.update(project, { ...target, voiceProfileId: edit.voiceProfileId, voiceContext: edit.voiceContext });
      label = '修改单句声音配置';
      break;
    case 'voice.prepare':
      if (edit.source) assertAssetAvailable(edit.source.assetId);
      next = dialogues.prepareDialogueAudio(project, shotId, dialogueId, edit.source);
      label = '准备对白配音';
      break;
    case 'voice.bind':
      assertAssetAvailable(edit.source.assetId);
      next = dialogues.bindAudio(project, { ...target, ...edit.source, preserveRecordingLength: true, recordingSteps });
      if (recordingSteps && dialogue.speechSteps?.kind === 'temporary' && dialogue.speechSteps.reason === 'analysis-unavailable' &&
          shot.audioClips.some(clip => clip.id === dialogue.audioClipId && clip.assetId === edit.source.assetId)) {
        next = applySingleLineMouthFill(next, { ...target, steps: recordingSteps });
        label = '补单句口型';
      } else label = '绑定对白配音';
      break;
    case 'voice.edit': {
      const clip = shot.audioClips.find(candidate => candidate.id === dialogue.audioClipId);
      if (clip) assertAssetAvailable(clip.assetId);
      next = dialogues.editBoundAudio(project, { ...target,
        startMs: edit.startMs, sourceStartMs: edit.sourceStartMs, sourceEndMs: edit.sourceEndMs });
      label = '精调对白配音';
      break;
    }
    case 'voice.splice':
    case 'voice.splice.restore':
      throw new Error('请走本地素材核验入口，不从通用同步路径改写音轨。');
    case 'voice.fit':
      next = dialogues.fitDialogueToVoice(project, shotId, dialogueId);
      label = '按配音适配对白时长';
      break;
    case 'voice.unbind':
      next = dialogues.unbindAudio(project, shotId, dialogueId);
      label = '解除对白配音';
      break;
    case 'subtitle':
      next = dialogues.update(project, { ...target, subtitleHidden: edit.hidden,
        ...(edit.style === 'inherit' ? { subtitleStyleInherits: true } : { subtitleStyleId: edit.style }),
        subtitleLocalStyle: edit.localStyle, subtitleAnchorY: edit.anchorY, subtitleWindow: edit.window, subtitleRevealMs: edit.revealMs });
      label = '修改对白字幕';
      break;
    case 'remove':
      next = dialogues.remove(project, shotId, dialogueId);
      return { project: next, label: '删除对白', value: { shotId, dialogueId, removed: true } };
  }
  const installedShot = next.shots.find(candidate => candidate.id === shotId)!;
  const line = installedShot.dialogues.find(candidate => candidate.id === dialogueId)!;
  return { project: next, label, value: { shotId, ...dialogueReceipt(line, installedShot.audioClips) } };
}

function applyMouthCueEdit(project: Project, command: Extract<SoundCommand, { name: 'mouth.cue' }>): SoundEditResult {
  const { shotId, layerId, edit } = command;
  if (edit.kind === 'remove') {
    return { project: deleteMouthCueEvent(project, shotId, layerId, edit.eventId), label: '删除嘴型关键帧',
      value: { shotId, layerId, eventId: edit.eventId, removed: true } };
  }
  const next = upsertMouthCueEventAtTime(project, shotId, layerId, edit.state, edit.timeMs);
  const shot = next.shots.find(candidate => candidate.id === shotId)!;
  const timeMs = resolveTimelineFrameTime(edit.timeMs, shot.durationMs);
  // A no-op may inherit the requested state from an earlier authored cue.
  const cue = shot.timelineEvents
    .filter(event => event.type === 'mouth-cue' && event.layerId === layerId && event.startMs === timeMs)
    .sort((left, right) => left.id.localeCompare(right.id)).at(-1);
  return { project: next, label: '设置嘴型关键帧',
    value: { shotId, layerId, eventId: cue?.id ?? null, timeMs, state: edit.state } };
}

export function applyDesktopSoundEdit(project: Project, command: SoundCommand,
  assertAssetAvailable: (id: string) => void, steps?: ReadonlyMap<string, RecordingSteps>): SoundEditResult {
  if (command.name === 'dialogue.edit') return applyDialogueEdit(project, command, assertAssetAvailable,
    command.edit.kind === 'voice.bind' ? steps?.get(command.edit.source.assetId) : undefined);
  if (command.name === 'mouth.cue') return applyMouthCueEdit(project, command);
  const { shotId } = command;
  if (command.name === 'dialogue.create') {
    const next = dialogues.create(project, {
      shotId, pointTimeMs: command.pointTimeMs, text: command.text,
      ...(command.speaker.kind === 'narrator'
        ? { speakerType: 'narrator' }
        : { characterId: command.speaker.characterId, voiceProfileId: command.speaker.voiceProfileId, voiceContext: command.speaker.voiceContext }),
    });
    const dialogue = next.shots.find(shot => shot.id === shotId)!.dialogues.at(-1)!;
    return { project: next, label: '创建对白', value: {
      shotId, dialogueId: dialogue.id, speakerType: dialogue.speakerType ?? 'character', characterId: dialogue.characterId ?? null,
      startMs: dialogue.startMs, endMs: dialogue.endMs, voiceProfileId: dialogue.voiceProfileId ?? null,
      voiceProfileInherits: dialogue.voiceProfileInherits ?? false, voiceContext: dialogue.voiceContext ?? 'speech',
    } };
  }

  let next: Project;
  let label: string;
  let clipId: string | undefined;
  if (command.name === 'audio.place') {
    assertAssetAvailable(command.assetId);
    const { assetId, role, startMs, endMs, offsetMs, title, volume } = command;
    next = clips.create(project, { shotId, assetId, role, startMs, endMs, offsetMs, name: title, volume });
    label = '添加音频片段';
  } else {
    const target = { shotId, clipId: command.clipId };
    clipId = target.clipId;
    if (command.edit.kind === 'duplicate' || command.edit.kind === 'split') {
      const source = project.shots.find(shot => shot.id === shotId)?.audioClips.find(clip => clip.id === clipId);
      if (source) assertAssetAvailable(source.assetId);
    }
    switch (command.edit.kind) {
      case 'rename':
        next = clips.rename(project, { ...target, name: command.edit.title });
        label = '重命名音频片段';
        break;
      case 'reset-trim':
        next = clips.resetTrim(project, target);
        label = '还原音频裁剪';
        break;
      case 'move':
        next = clips.move(project, { ...target, startMs: command.edit.startMs });
        label = '移动音频片段';
        break;
      case 'trim-start':
        next = clips.trimStart(project, { ...target, startMs: command.edit.startMs });
        label = '裁剪音频起点';
        break;
      case 'trim-end':
        next = clips.trimEnd(project, { ...target, endMs: command.edit.endMs });
        label = '裁剪音频终点';
        break;
      case 'volume':
        next = clips.setVolume(project, { ...target, volume: command.edit.volume });
        label = '调整音频音量';
        break;
      case 'mute':
        next = clips.setMuted(project, { ...target, muted: command.edit.muted });
        label = command.edit.muted ? '静音音频片段' : '取消静音音频片段';
        break;
      case 'replace-source':
        assertAssetAvailable(command.edit.assetId);
        next = clips.replaceSource(project, { ...target, assetId: command.edit.assetId });
        label = '替换音频片段素材';
        break;
      case 'duplicate':
        next = clips.duplicate(project, { ...target, startMs: command.edit.startMs });
        return { project: next, label: '复制音频片段', value: { shotId, originalClipId: clipId,
          ...audioReceipt(next.shots.find(shot => shot.id === shotId)!.audioClips.at(-1)!) } };
      case 'split': {
        next = clips.split(project, { ...target, atMs: command.edit.atMs });
        const shotClips = next.shots.find(shot => shot.id === shotId)!.audioClips;
        const leftIndex = shotClips.findIndex(clip => clip.id === clipId);
        return { project: next, label: '分割音频片段', value: { shotId, clipId,
          left: audioReceipt(shotClips[leftIndex]!), right: audioReceipt(shotClips[leftIndex + 1]!) } };
      }
      case 'remove':
        return { project: clips.remove(project, target), label: '删除音频片段', value: { shotId, clipId, removed: true } };
    }
  }
  const shotClips = next.shots.find(shot => shot.id === shotId)!.audioClips;
  const clip = clipId ? shotClips.find(candidate => candidate.id === clipId)! : shotClips.at(-1)!;
  return { project: next, label, value: { shotId, ...audioReceipt(clip) } };
}


export function prepareDesktopAudioBatch(
  project: Project,
  command: Extract<DesktopAutomationRendererRequest['command'], { name: 'audio.batch.plan' | 'audio.batch.apply' }>,
  assertAssetAvailable: (assetId: string) => void,
) {
  const { shotId, operations } = command;
  const shot = project.shots.find(candidate => candidate.id === shotId);
  if (!shot) throw new Error('The specified Shot does not exist.');
  const beforeById = new Map(shot.audioClips.map(clip => [clip.id, clip]));
  const rows: { clipId: string; before: ReturnType<typeof audioReceipt>; after: ReturnType<typeof audioReceipt> | null;
    clamped: boolean; changed: boolean }[] = [];
  let draft = project;
  for (const { clipId, edit } of operations) {
    const before = beforeById.get(clipId);
    if (!before) throw new Error(`Audio clip ${clipId} is not in the addressed Shot.`);
    assertAssetAvailable(before.assetId);
    const target = { shotId, clipId };
    const previous = draft;
    switch (edit.kind) {
      case 'rename': draft = clips.rename(draft, { ...target, name: edit.title }); break;
      case 'move': draft = clips.move(draft, { ...target, startMs: edit.startMs }); break;
      case 'volume': draft = clips.setVolume(draft, { ...target, volume: edit.volume }); break;
      case 'trim-start': draft = clips.trimStart(draft, { ...target, startMs: edit.startMs }); break;
      case 'trim-end': draft = clips.trimEnd(draft, { ...target, endMs: edit.endMs }); break;
      case 'reset-trim': draft = clips.resetTrim(draft, target); break;
      case 'remove': draft = clips.remove(draft, target); break;
    }
    const after = draft.shots.find(item => item.id === shotId)!.audioClips.find(clip => clip.id === clipId);
    const clamped = edit.kind === 'trim-start' || edit.kind === 'move' ? after?.startMs !== edit.startMs
      : edit.kind === 'trim-end' ? after?.endMs !== edit.endMs : false;
    rows.push({ clipId, before: audioReceipt(before), after: after ? audioReceipt(after) : null, changed: draft !== previous, clamped });
  }
  return { project: draft, value: { shotId, clips: rows, changedCount: rows.filter(row => row.changed).length,
    clampedCount: rows.filter(row => row.clamped).length } };
}
