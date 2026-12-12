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

  it('exports silent speech on only its bound instance and binds a later recording without moving other lines', () => {
    const initial = buildProject();
    initial.assets.push({ kind: 'audio', id: AUDIO, name: '配音', mimeType: 'audio/wav',
      relativePath: 'assets/two.wav', durationMs: 6000 });
    initial.characters[0]!.mouthOpenAssetId = IDS.assetChar2;
    const shot = initial.shots[0]!;
    shot.durationMs = 12000;
    shot.layers.push({ ...shot.layers.find(({ id }) => id === IDS.layerChar)!, id: B, name: 'B', zIndex: 8 });
    const scheduler = new AutoSubtitleAudioService();
    const text = '天气不错，我们一起出门吧。等你回来，我还有一些事情要告诉你。';
    const rows = [{ draftRowId: 'a', sourceLineNumber: 1, characterId: IDS.character,
      speakerType: 'character' as const, speakerLayerId: IDS.layerChar, text },
      { draftRowId: 'b', sourceLineNumber: 2, characterId: IDS.character,
        speakerType: 'character' as const, speakerLayerId: B, durationMs: 4000, text: '请等一下' }];
    const input = { shotId: shot.id, startMs: 1000, rows, overlap: true };
    const before = scheduler.apply(initial, input);
    const [a, b] = before.project.shots[0]!.dialogues;
    expect(a).toMatchObject({ audioDurationMode: 'auto', startMs: 1000 });
    expect(b).toMatchObject({ audioDurationMode: 'manual', startMs: 1000, endMs: 5000 });
    expect(before.audioClipIds).toEqual([null, null]);
    expect(before.project.shots[0]!.audioClips).toEqual([]);
    expect(scheduler.plan(initial, { ...input, speechPace: 1.25 }).rows[0]!.durationMs)
      .toBeLessThan(a!.endMs - a!.startMs);

    const service = new DialogueService();
    const disabled = service.update(before.project, { shotId: shot.id, dialogueId: b!.id, autoSpeechDisabled: true });
    const mixedShot = disabled.shots[0]!;
    const cues = buildDialogueSubtitleCues(mixedShot.dialogues);
    const exportAt = (time: number) => evaluateFormalExportFrame(disabled, mixedShot, time, cues);
    expect(exportAt(1080).evaluatedShot.layers.filter(({ mouthOverrideAssetId }) => mouthOverrideAssetId === IDS.assetChar2)
      .map(({ id }) => id)).toEqual([IDS.layerChar]);
    expect(exportAt(1080).subtitle).not.toBeNull();
    expect(exportAt(1220).evaluatedShot.layers.every(({ mouthOverrideAssetId }) => mouthOverrideAssetId == null)).toBe(true);

    const rebound = service.bindAudio(disabled, { shotId: shot.id, dialogueId: a!.id, assetId: AUDIO });
    expect(rebound.shots[0]!.dialogues[0]!).toMatchObject({ id: a!.id, speakerLayerId: IDS.layerChar,
      text, startMs: 1000, endMs: 7000 });
    expect(rebound.shots[0]!.dialogues[1]!).toEqual(mixedShot.dialogues[1]);
    const manual = service.bindAudio(rebound, {
      shotId: shot.id, dialogueId: b!.id, assetId: AUDIO, sourceStartMs: 0, sourceEndMs: 6000,
    });
    expect(manual.shots[0]!.dialogues[1]).toMatchObject({ id: b!.id, startMs: 1000, endMs: 5000 });
    expect(manual.shots[0]!.audioClips[1]).toMatchObject({ startMs: 1000, endMs: 7000 });
    const repacked = service.reflowTimed(manual, { shotId: shot.id, dialogueIds: [b!.id], startMs: 3500 });
    expect(repacked.shots[0]!.dialogues[0]).toEqual(manual.shots[0]!.dialogues[0]);
    expect(repacked.shots[0]!.dialogues[1]).toMatchObject({ id: b!.id, startMs: 3500, endMs: 7500 });
    expect(repacked.shots[0]!.audioClips[1]).toMatchObject({ startMs: 3500, endMs: 9500, offsetMs: 0 });
    expect(service.reflowTimed(repacked, { shotId: shot.id, dialogueIds: [b!.id], startMs: 3500 })).toBe(repacked);
    const bounded = ProjectSchema.parse({ ...manual, shots: [{ ...manual.shots[0], durationMs: 8000 }] });
    const late = service.setTiming(bounded, { shotId: shot.id, dialogueId: b!.id, startMs: 7200, endMs: 8000 });
    const detached = service.unbindAudio(late, shot.id, b!.id);
    expect(() => service.bindAudio(detached, { shotId: shot.id, dialogueId: b!.id, assetId: AUDIO,
      sourceStartMs: 0, sourceEndMs: 6000 })).toThrow(/延长镜头/);
  });

  it('never moves the unselected dialogue when reflow must split a legacy shared clip', () => {
    const initial = buildProject();
    initial.assets.push({ kind: 'audio', id: AUDIO, name: '录音', mimeType: 'audio/wav',
      relativePath: 'assets/shared.wav', durationMs: 5000 });
    const service = new DialogueService();
    const seed = service.createManyTimedWithAudio(initial, { shotId: IDS.shot,
      lines: [{ text: '首句', characterId: IDS.character, audioAssetId: AUDIO,
        startMs: 200, endMs: 700, offsetMs: 1000 }] }).project;
    const base = seed.shots[0]!;
    const [fixed] = base.dialogues;
    const picked = { ...fixed!, id: crypto.randomUUID(), text: '第二句', startMs: 900, endMs: 1400 };
    const shared = ProjectSchema.parse({ ...seed, shots: [{ ...base, dialogues: [fixed, picked] }] });
    const changed = service.reflowTimed(shared, { shotId: IDS.shot, dialogueIds: [picked.id], startMs: 1000 });
    const shot = changed.shots[0]!;
    expect(shot.dialogues[0]).toEqual(fixed);
    expect(shot.audioClips[0]).toEqual(base.audioClips[0]);
    expect(shot.dialogues[1]).toMatchObject({ id: picked.id, startMs: 1700, endMs: 2200 });
    expect(shot.audioClips[1]).toMatchObject({ id: shot.dialogues[1]!.audioClipId, startMs: 1000, endMs: 1500, offsetMs: 1000 });
    expect(shot.audioClips[1]!.id).not.toBe(shot.audioClips[0]!.id);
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
