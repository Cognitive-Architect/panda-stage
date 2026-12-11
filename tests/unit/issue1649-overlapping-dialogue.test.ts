import { describe, expect, it } from 'vitest';
import { AutoSubtitleAudioService, DialogueService, ProjectSchema } from '../../src/domain';
import { evaluateFormalExportFrame } from '../../src/export-renderer/evaluateExportShotAtTime';
import { resolveSpeakerFocusCamera } from '../../src/domain/resolve-speaker-focus-camera';
import { placeDialogueSublanes } from '../../src/renderer/features/timeline/dialogueSublanes';
import { buildDialogueSubtitleCues, resolveActiveSubtitleCaptions } from '../../src/shared/preview/dialogue-subtitle';
import { layoutSubtitleStack } from '../../src/shared/preview/subtitle-layout';
import { buildProject, IDS } from './domain/testProject';

const B = '60000000-0000-4000-8000-000000000088';
const AUDIO = '10000000-0000-4000-8000-000000000088';

describe('formal overlapping dialogue', () => {
  it('keeps the sound and two speaker occurrences independent of caption visibility and timing', () => {
    const initial = buildProject();
    initial.assets.push({ kind: 'audio', id: AUDIO, name: '两句.wav', mimeType: 'audio/wav',
      relativePath: 'assets/two.wav', durationMs: 2500 });
    initial.characters[0]!.mouthOpenAssetId = IDS.assetChar2;
    const shot = initial.shots[0]!;
    shot.layers.push({ ...shot.layers.find(({ id }) => id === IDS.layerChar)!, id: B, name: 'B', zIndex: 8 });
    const service = new DialogueService();
    let project = service.createManyTimedWithAudio(initial, {
      shotId: shot.id,
      lines: [
        { characterId: IDS.character, text: '第一句', audioAssetId: AUDIO, startMs: 1000, endMs: 2000 },
        { characterId: IDS.character, text: '第二句', audioAssetId: AUDIO, startMs: 1500, endMs: 2500, offsetMs: 1000 },
      ],
    }).project;
    const [a, b] = project.shots[0]!.dialogues;
    project = service.update(project, { shotId: shot.id, dialogueId: a!.id, speakerLayerId: IDS.layerChar });
    project = service.update(project, { shotId: shot.id, dialogueId: b!.id, speakerLayerId: B });
    project = ProjectSchema.parse(JSON.parse(JSON.stringify(project)));
    const base = project.shots[0]!;
    const cues = buildDialogueSubtitleCues(base.dialogues);
    expect(placeDialogueSublanes(base.dialogues).rowCount).toBe(2);
    const captions = resolveActiveSubtitleCaptions(project.subtitleStyles, cues, 1750);
    expect(captions.map(({ text }) => text)).toEqual(['第二句', '第一句']);
    const placed = layoutSubtitleStack(captions, project.height).sort((left, right) => left.y - right.y);
    expect(placed[0]!.y + placed[0]!.height).toBeLessThan(placed[1]!.y);
    expect(resolveActiveSubtitleCaptions(project.subtitleStyles, cues, 2000).map(({ id }) => id)).toEqual([b!.id]);
    const visible = evaluateFormalExportFrame(project, base, 1650, cues);
    expect(visible.evaluatedShot.layers.filter(({ mouthOverrideAssetId }) => mouthOverrideAssetId === IDS.assetChar2)
      .map(({ id }) => id)).toEqual([IDS.layerChar, B]);

    const hidden = service.update(project, { shotId: shot.id, dialogueId: b!.id, subtitleHidden: true });
    const hiddenShot = hidden.shots[0]!;
    const hiddenCues = buildDialogueSubtitleCues(hiddenShot.dialogues);
    expect(resolveActiveSubtitleCaptions(hidden.subtitleStyles, hiddenCues, 1750).map(({ id }) => id)).toEqual([a!.id]);
    expect(evaluateFormalExportFrame(hidden, hiddenShot, 1650, hiddenCues).evaluatedShot).toEqual(visible.evaluatedShot);
    expect(hiddenShot.audioClips).toEqual(base.audioClips);
    expect(resolveSpeakerFocusCamera(hidden, hiddenShot, 1750)).toEqual(resolveSpeakerFocusCamera(project, base, 1750));
    const shifted = service.update(project, {
      shotId: shot.id, dialogueId: b!.id, subtitleWindow: { startMs: 1900, endMs: 2700 },
    });
    expect(shifted.shots[0]!.audioClips).toEqual(base.audioClips);
    expect(buildDialogueSubtitleCues(shifted.shots[0]!.dialogues).find(({ id }) => id === b!.id))
      .toMatchObject({ startMs: 1900, endMs: 2700 });
    expect(shifted.shots[0]!.dialogues[1]).toMatchObject({ startMs: 1500, endMs: 2500 });
  });

  it('uses exact source lengths for normal gaps and intentional same-start placement', () => {
    const project = buildProject();
    project.assets.push({ kind: 'audio', id: AUDIO, name: '两句.wav', mimeType: 'audio/wav',
      relativePath: 'assets/two.wav', durationMs: 2500 });
    const service = new AutoSubtitleAudioService();
    const rows = [300, 600].map((sourceEndMs, index) => ({
      draftRowId: String(index), sourceLineNumber: index + 1, text: '测试',
      speakerType: 'narrator' as const, audioAssetId: AUDIO, sourceEndMs,
    }));
    const sequential = service.plan(project, { shotId: IDS.shot, startMs: 100, gapMs: 100, rows });
    expect(sequential.rows.map(({ startMs, endMs }) => [startMs, endMs])).toEqual([[100, 400], [500, 1100]]);
    const together = service.apply(project, { shotId: IDS.shot, startMs: 100, overlap: true, rows });
    expect(together.plan.rows.map(({ startMs, endMs }) => [startMs, endMs])).toEqual([[100, 400], [100, 700]]);
    expect(together.project.shots[0]!.audioClips).toHaveLength(2);
  });
});
