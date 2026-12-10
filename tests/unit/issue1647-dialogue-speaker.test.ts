import { describe, expect, it } from 'vitest';
import { DialogueService, evaluateShotAtTime, LayerService, ProjectSchema, projectShotDialogueVisual, ShotService } from '../../src/domain';
import { resolveDialogueSpeakerLayer } from '../../src/domain/selectors/dialogue-speaker';
import { buildDialogueSubtitleCues } from '../../src/shared/preview/dialogue-subtitle';
import { evaluateFormalExportFrame } from '../../src/export-renderer/evaluateExportShotAtTime';
import { resolveSpeakerFocusCamera } from '../../src/domain/resolve-speaker-focus-camera';
import { buildProject, IDS } from './domain/testProject';

const AUDIO = '10000000-0000-4000-8000-000000000089';
const B = '60000000-0000-4000-8000-000000000089';

describe('explicit Dialogue speaker instances', () => {
  it('remaps a copied speaker and preserves the line without auto-rebinding when that instance is deleted', () => {
    const dialogueService = new DialogueService();
    const project = buildProject();
    project.assets.push({
      kind: 'audio', id: AUDIO, name: '你好.wav', relativePath: 'assets/hello.wav',
      mimeType: 'audio/wav', durationMs: 2000,
    });
    project.characters[0]!.mouthOpenAssetId = IDS.assetChar2;
    const shot = project.shots[0]!;
    shot.layers.push({ ...shot.layers.find(({ id }) => id === IDS.layerChar)!, id: B, name: 'B', zIndex: 8 });
    const setup = dialogueService.create(project, {
      shotId: shot.id, text: '你好', characterId: IDS.character, pointTimeMs: 0,
    });
    const original = setup.shots[0]!;
    const line = original.dialogues[0]!;
    expect(resolveDialogueSpeakerLayer(original, line, () => true)).toBeUndefined();
    const bound = dialogueService.update(setup, { shotId: shot.id, dialogueId: line.id, speakerLayerId: IDS.layerChar });
    const timed = dialogueService.setTiming(bound, { shotId: shot.id, dialogueId: line.id, startMs: 0, endMs: 1000 });
    const voiced = dialogueService.bindAudio(timed, { shotId: shot.id, dialogueId: line.id, assetId: AUDIO });
    const voicedShot = voiced.shots[0]!;
    const speaking = projectShotDialogueVisual(voiced, voicedShot, evaluateShotAtTime(voicedShot, 100, voiced));
    expect(speaking.layers.find(({ id }) => id === IDS.layerChar)?.mouthOverrideAssetId).toBe(IDS.assetChar2);
    expect(speaking.layers.find(({ id }) => id === B)?.mouthOverrideAssetId).not.toBe(IDS.assetChar2);
    const hidden = dialogueService.update(voiced, { shotId: shot.id, dialogueId: line.id, subtitleHidden: true });
    const hiddenShot = hidden.shots[0]!;
    expect(hiddenShot.audioClips).toEqual(voicedShot.audioClips);
    const visibleFrame = evaluateFormalExportFrame(voiced, voicedShot, 100, buildDialogueSubtitleCues(voicedShot.dialogues));
    const hiddenFrame = evaluateFormalExportFrame(hidden, hiddenShot, 100, buildDialogueSubtitleCues(hiddenShot.dialogues));
    expect(visibleFrame.subtitle?.id).toBe(line.id);
    expect(hiddenFrame.subtitle).toBeNull();
    expect(hiddenFrame.evaluatedShot).toEqual(visibleFrame.evaluatedShot);
    expect(resolveSpeakerFocusCamera(hidden, hiddenShot, 250)).toEqual(resolveSpeakerFocusCamera(voiced, voicedShot, 250));
    const withCopy = new ShotService().duplicate(voiced, shot.id);
    const copy = withCopy.shots[1]!;
    const copiedLine = copy.dialogues[0]!;
    expect(copiedLine.speakerLayerId).not.toBe(IDS.layerChar);
    expect(resolveDialogueSpeakerLayer(copy, copiedLine, () => true)?.id).toBe(copiedLine.speakerLayerId);
    const removed = new LayerService().deleteLayer(withCopy, copy.id, copiedLine.speakerLayerId!);
    const remaining = ProjectSchema.parse(removed).shots[1]!;
    expect(remaining.dialogues[0]).toMatchObject({ id: copiedLine.id, text: line.text, speakerLayerId: null, audioClipId: copiedLine.audioClipId });
    expect(resolveDialogueSpeakerLayer(remaining, remaining.dialogues[0]!, () => true)).toBeUndefined();
    const automatic = dialogueService.update(removed, {
      shotId: copy.id, dialogueId: copiedLine.id, useAutomaticSpeaker: true,
    }).shots[1]!;
    expect(resolveDialogueSpeakerLayer(automatic, automatic.dialogues[0]!, () => true)?.name).toBe('B');
  });
});
