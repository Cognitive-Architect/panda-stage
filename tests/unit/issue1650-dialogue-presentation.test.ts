import { describe, expect, it } from 'vitest';
import { DialogueService, evaluateShotAtTime, ProjectSchema, projectShotDialogueVisual, SubtitleStyleService } from '../../src/domain';
import { resolveDialogueSubtitleStyle } from '../../src/shared/preview/dialogue-subtitle';
import { buildProject, IDS } from './domain/testProject';

const AUDIO = '10000000-0000-4000-8000-000000000093';
const CUE = '80000000-0000-4000-8000-000000000093';

describe('Dialogue presentation is separate from speech assets and manual performance', () => {
  it('resolves local style over role and shot, without changing a legacy explicit reference', () => {
    const input = buildProject();
    const service = new DialogueService();
    let project = service.createMany(input, { shotId: IDS.shot, pointTimeMs: 0,
      lines: [{ characterId: IDS.character, text: 'A' }, { characterId: IDS.character, text: 'B' }] });
    const [a, b] = project.shots[0]!.dialogues;
    project = service.update(project, {
      shotId: IDS.shot, dialogueId: a!.id, subtitleLocalStyle: { fontSize: 52, position: 'top' },
    });
    project = service.update(project, { shotId: IDS.shot, dialogueId: b!.id, subtitleStyleInherits: false });
    project = new SubtitleStyleService().setCharacterPreference(project, IDS.character, { fontSize: 62, textColor: '#ffcc00' });
    project = ProjectSchema.parse(JSON.parse(JSON.stringify(project)));
    const shot = project.shots[0]!;
    const style = (line: typeof a) => resolveDialogueSubtitleStyle(project.subtitleStyles, shot, line!, project.characters);
    expect(style(shot.dialogues[0])).toMatchObject({ fontSize: 52, textColor: '#ffcc00', position: 'top' });
    expect(style(shot.dialogues[1])).toMatchObject({ fontSize: input.subtitleStyles[0]!.fontSize });
    expect(project.subtitleStyles).toEqual(input.subtitleStyles);
    project = service.update(project, { shotId: IDS.shot, dialogueId: a!.id, subtitleLocalStyle: null });
    const inherited = project.shots[0]!;
    expect(resolveDialogueSubtitleStyle(project.subtitleStyles, inherited, inherited.dialogues[0]!, project.characters))
      .toMatchObject({ fontSize: 62, textColor: '#ffcc00', position: 'bottom' });
  });

  it('can mute automatic speech without removing the bound source or manual mouth cue', () => {
    const input = buildProject();
    input.assets.push({ kind: 'audio', id: AUDIO, name: '你好.wav', mimeType: 'audio/wav',
      relativePath: 'assets/hello.wav', durationMs: 1200 });
    input.characters[0]!.mouthOpenAssetId = IDS.assetChar2;
    const service = new DialogueService();
    const voiced = service.createManyTimedWithAudio(input, { shotId: IDS.shot, lines: [
      { characterId: IDS.character, text: '你好', audioAssetId: AUDIO, startMs: 0, endMs: 1000 },
    ] }).project;
    const line = voiced.shots[0]!.dialogues[0]!;
    const layerAt = (project: typeof input, time: number) => {
      const shot = project.shots[0]!;
      return projectShotDialogueVisual(project, shot, evaluateShotAtTime(shot, time, project)).layers
        .find(({ id }) => id === IDS.layerChar);
    };
    expect(layerAt(voiced, 100)?.mouthOverrideAssetId).toBe(IDS.assetChar2);
    const disabled = service.update(voiced, { shotId: IDS.shot, dialogueId: line.id, autoSpeechDisabled: true });
    expect(disabled.shots[0]!.audioClips).toEqual(voiced.shots[0]!.audioClips);
    expect(layerAt(disabled, 100)?.mouthOverrideAssetId).not.toBe(IDS.assetChar2);
    const shot = disabled.shots[0]!;
    const manual = ProjectSchema.parse({ ...disabled, shots: [{ ...shot, timelineEvents: [
      ...shot.timelineEvents, { id: CUE, type: 'mouth-cue', layerId: IDS.layerChar, startMs: 300, endMs: 300, state: 'open' },
    ] }] });
    expect(layerAt(manual, 350)?.mouthOverrideAssetId).toBe(IDS.assetChar2);
  });
});
