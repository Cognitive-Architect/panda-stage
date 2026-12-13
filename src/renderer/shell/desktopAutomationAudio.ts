import { AudioClipService, DialogueService, type Project } from '../../domain';
import type { DesktopAutomationRendererRequest } from '../../shared/desktop-automation-api';

type SoundCommand = Extract<DesktopAutomationRendererRequest['command'], {
  name: 'audio.place' | 'audio.edit' | 'dialogue.create';
}>;
const clips = new AudioClipService();
const dialogues = new DialogueService();

export function applyDesktopSoundEdit(project: Project, command: SoundCommand, assertAssetAvailable: (id: string) => void): {
  project: Project; label: string; value: Record<string, unknown>;
} {
  const { shotId } = command;
  if (command.name === 'dialogue.create') {
    const next = dialogues.create(project, {
      shotId, pointTimeMs: command.pointTimeMs, text: command.text,
      ...(command.speaker.kind === 'narrator'
        ? { speakerType: 'narrator' }
        : { characterId: command.speaker.characterId }),
    });
    const dialogue = next.shots.find(shot => shot.id === shotId)!.dialogues.at(-1)!;
    return { project: next, label: '创建对白', value: {
      shotId, dialogueId: dialogue.id, speakerType: dialogue.speakerType ?? 'character', characterId: dialogue.characterId ?? null,
      startMs: dialogue.startMs, endMs: dialogue.endMs,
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
    switch (command.edit.kind) {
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
    }
  }
  const shotClips = next.shots.find(shot => shot.id === shotId)!.audioClips;
  const clip = clipId ? shotClips.find(candidate => candidate.id === clipId)! : shotClips.at(-1)!;
  return { project: next, label, value: {
    shotId, clipId: clip.id, assetId: clip.assetId, title: clip.name, role: clip.role,
    startMs: clip.startMs, endMs: clip.endMs, offsetMs: clip.offsetMs, volume: clip.volume,
  } };
}
