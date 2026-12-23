import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { DialogueService, ProjectSchema } from '../../../src/domain';
import { cameraCutRelativeToSound, editorialCameraSoundReferences } from '../../../src/domain/selectors/editorialCameraSoundReferences';
import { editorialClock, editorialView } from '../../../src/domain/selectors/editorialClock';
import { mapProjectTime } from '../../../src/domain/selectors/projectTime';
import { prepareShotCamera } from '../../../src/domain/shot-camera';
import { resolveExportFrameAuthoringTime } from '../../../src/domain/timeline/frame-grid';
import { selectExportAudioGroups } from '../../../src/domain/selectors/editorialMix';
import { loadSceneCutComparison, planSceneCuts, reanchorSceneCutToSound } from '../../../src/domain/services/EditorialCameraCutService';
import { applyDialogueVoiceSplice } from '../../../src/domain/services/DialogueVoiceSplice';
import { saveAndReopenProject } from '../../helpers/saveAndReopenProject';
import { sceneCameraCutFixture } from '../../helpers/sceneCameraCutFixture';

it('uses a real scheduled clip in the chosen occurrence to move picture before/after it without rescheduling sound', () => {
  const { base, input } = sceneCameraCutFixture();
  const sequence = base.editorialSequences![0]!;
  const asset = base.assets.find(item => item.kind === 'audio')!;
  const mixed = ProjectSchema.parse({ ...base, editorialSequences: [{ ...sequence, audioMix: { ...sequence.audioMix,
    clips: [
      { id: randomUUID(), assetId: asset.id, name: '外段提示', bus: 'effects', startMs: 80, endMs: 400, offsetMs: 0, gain: 1 },
      { id: randomUUID(), assetId: asset.id, name: '本段敲击', bus: 'effects', startMs: 1800, endMs: 1900, offsetMs: 0, gain: 1 },
      { id: randomUUID(), assetId: asset.id, name: '静音提示', bus: 'effects', startMs: 1900, endMs: 1950, offsetMs: 0, gain: 0 },
    ],
  } }] });
  const refs = editorialCameraSoundReferences(mixed, input.sourceSequenceId, input.occurrenceId);
  expect(refs.some(ref => ref.label === '外段提示' || ref.label === '静音提示')).toBe(false);
  const sound = refs.find(ref => ref.label === '本段敲击')!;
  expect(sound).toMatchObject({ atMs: 1800, sourceTimeMs: 1200 });
  const span = editorialClock(editorialView(mixed, sequence.id)).spans[1]!;
  const before = cameraCutRelativeToSound(sound.atMs, 24, span, 'picture-first')!;
  const after = cameraCutRelativeToSound(sound.atMs, 24, span, 'sound-first')!;
  expect(before).toBeLessThan(sound.sourceTimeMs);
  expect(after).toBeGreaterThan(sound.sourceTimeMs);
  expect(cameraCutRelativeToSound(span.startMs + 20, 24, span, 'picture-first')).toBeUndefined();
  const recipes = structuredClone(input);
  recipes.variants[0].cuts = [{ sourceTimeMs: before, angle: 'reaction' }];
  recipes.variants[1].cuts = [{ sourceTimeMs: after, angle: 'reaction' }];
  const result = planSceneCuts(mixed, recipes);
  const schedule = (id: string) => selectExportAudioGroups(editorialView(result.project, id));
  expect(schedule(result.sequenceIds[0])).toEqual(schedule(input.sourceSequenceId));
  expect(schedule(result.sequenceIds[1])).toEqual(schedule(input.sourceSequenceId));
});


it('reanchors only the chosen saved picture cut and preserves actual scheduled sound after reopening', async () => {
  const { base, input, previousId } = sceneCameraCutFixture();
  const source = base.editorialSequences![0]!, asset = base.assets.find(item => item.kind === 'audio')!;
  const project = ProjectSchema.parse({ ...base, editorialSequences: [{ ...source, audioMix: { ...source.audioMix,
    clips: [{ id: randomUUID(), assetId: asset.id, name: '回调参照', bus: 'effects',
      startMs: 1800, endMs: 1950, offsetMs: 0, gain: 1 }],
  } }] });
  const planned = planSceneCuts(project, input);
  const original = await saveAndReopenProject(planned.project);
  const sequenceId = planned.sequenceIds[0], originalCut = input.variants[0].cuts[0]!;
  const request = { sequenceId, occurrenceId: input.occurrenceId, cutSourceTimeMs: originalCut.sourceTimeMs,
    soundAtMs: 1800, intent: 'sound-first' as const };
  const candidate = reanchorSceneCutToSound(original, request);
  expect(candidate.sourceTimeMs).toBe(1292);
  const comparison = (value: typeof project) => loadSceneCutComparison(value, sequenceId);
  const after = await saveAndReopenProject(candidate.project);
  expect(comparison(after).variants[0]!.cuts).toMatchObject([
    { angle: originalCut.angle, sourceTimeMs: 1292, atMs: 1892 }, input.variants[0].cuts[1],
  ]);
  expect(comparison(original).variants[0]!.cuts[0]).toMatchObject(originalCut);
  expect(comparison(after).variants.slice(1)).toEqual(comparison(original).variants.slice(1));
  const schedule = (value: typeof project, id: string) => selectExportAudioGroups(editorialView(value, id));
  expect(schedule(after, sequenceId)).toEqual(schedule(original, input.sourceSequenceId));
  expect(() => reanchorSceneCutToSound(original, { ...request, soundAtMs: 1799 })).toThrow('原声参照已变化');
  expect(() => reanchorSceneCutToSound(original, { ...request, occurrenceId: previousId })).toThrow('原声参照已变化');
});

it.each([1, 4])('shows the intended picture before or after the sound on the native output grid at %sx', rate => {
  const { base, input } = sceneCameraCutFixture();
  const sequence = base.editorialSequences![0]!;
  const asset = base.assets.find(item => item.kind === 'audio')!;
  const cue = 116;
  const project = ProjectSchema.parse({ ...base, editorialSequences: [{ ...sequence,
    occurrences: [{ ...sequence.occurrences[1], sourceInMs: 0, transitionIn: undefined, rate }], subtitleCues: [],
    audioMix: { clips: [{ id: randomUUID(), assetId: asset.id, name: '敲击', bus: 'effects',
      startMs: cue, endMs: 320, offsetMs: 0, gain: 1 }] },
  }] });
  const span = editorialClock(editorialView(project, sequence.id)).spans[0]!;
  const before = cameraCutRelativeToSound(cue, 24, span, 'picture-first')!;
  const after = cameraCutRelativeToSound(cue, 24, span, 'sound-first')!;
  const recipes = structuredClone(input);
  recipes.variants[0].cuts = [{ sourceTimeMs: before, angle: 'reaction' }];
  recipes.variants[1].cuts = [{ sourceTimeMs: after, angle: 'reaction' }];
  const planned = planSceneCuts(project, recipes);
  const centerX = (id: string, atMs: number) => {
    const view = editorialView(planned.project, id);
    const position = mapProjectTime(view, atMs);
    const shot = position.shot!;
    const camera = prepareShotCamera(view, shot, 'static')(
      resolveExportFrameAuthoringTime(position.shotLocalTimeMs, shot.durationMs)
    );
    if (!camera) throw new Error('Expected a rendered camera for the output frame.');
    return camera.centerX;
  };
  expect(centerX(planned.sequenceIds[0], 0)).toBe(960);
  expect(centerX(planned.sequenceIds[0], 41)).toBe(940);
  expect(centerX(planned.sequenceIds[1], 166)).toBe(960);
  expect(centerX(planned.sequenceIds[1], 250)).toBe(940);
  expect(selectExportAudioGroups(editorialView(planned.project, planned.sequenceIds[1])))
    .toEqual(selectExportAudioGroups(editorialView(project, sequence.id)));
});

it('reports only the real clip entrance when the mixer internally splits a combined gain envelope', () => {
  const { base, input } = sceneCameraCutFixture();
  const sequence = base.editorialSequences![0]!;
  const asset = base.assets.find(item => item.kind === 'audio')!;
  const shot = { ...base.shots[0]!, durationMs: 90_000 };
  const id = randomUUID();
  const project = ProjectSchema.parse({ ...base, shots: [shot, ...base.shots.slice(1)],
    assets: base.assets.map(row => row.id === asset.id ? { ...row, durationMs: 90_000 } : row),
    editorialSequences: [{ ...sequence, occurrences: [{ ...sequence.occurrences[1], sourceInMs: 0,
      sourceOutMs: 90_000, transitionIn: undefined }],
    audioMix: { clips: [{ id, assetId: asset.id, name: '配乐入点', bus: 'music',
      startMs: 1000, endMs: 89_000, offsetMs: 0, gain: 1 }],
    buses: { master: { gain: 1, keys: Array.from({ length: 800 }, (_, i) => ({ timeMs: 1010 + i * 100, gain: i % 2 ? .5 : 1 })) },
      music: { gain: 1, keys: Array.from({ length: 800 }, (_, i) => ({ timeMs: 1050 + i * 100, gain: i % 2 ? .7 : 1 })) } } },
  }] });
  expect(selectExportAudioGroups(editorialView(project, sequence.id))[0]!.clips.filter(clip => clip.mixSourceClipId === id).length)
    .toBeGreaterThan(1);
  expect(editorialCameraSoundReferences(project, sequence.id, input.occurrenceId)
    .filter(ref => ref.label === '配乐入点')).toEqual([{ id, edge: 'start', label: '配乐入点', atMs: 1000, sourceTimeMs: 1000 }]);
});

it('keeps a retimed reaction visible before the neighboring cut, or leaves the plan unchanged', async () => {
  const { base, input } = sceneCameraCutFixture();
  const sequence = base.editorialSequences![0]!;
  const asset = base.assets.find(item => item.kind === 'audio')!;
  const mixed = ProjectSchema.parse({ ...base, editorialSequences: [{ ...sequence,
    occurrences: [{ ...sequence.occurrences[1], sourceInMs: 0, transitionIn: undefined, rate: 4 }], subtitleCues: [],
    audioMix: { clips: [116, 218].map((startMs, i) => ({ id: randomUUID(), assetId: asset.id,
      name: '敲击 ' + i, bus: 'effects', startMs, endMs: startMs + 100, offsetMs: 0, gain: 1 })) },
  }] });
  const recipes = structuredClone(input);
  recipes.variants[0].cuts = [{ sourceTimeMs: 500, angle: 'reaction' }, { sourceTimeMs: 1000, angle: 'hand' }];
  const planned = planSceneCuts(mixed, recipes);
  const original = await saveAndReopenProject(planned.project);
  const sequenceId = planned.sequenceIds[0];
  const request = { sequenceId, occurrenceId: input.occurrenceId, cutSourceTimeMs: 500, intent: 'sound-first' as const };
  const baseline = structuredClone(original);
  const candidate = reanchorSceneCutToSound(original, { ...request, soundAtMs: 116 });
  const rendered = await saveAndReopenProject(candidate.project);
  const view = editorialView(rendered, sequenceId);
  const centerX = (atMs: number) => {
    const position = mapProjectTime(view, atMs);
    const shot = position.shot!;
    const camera = prepareShotCamera(view, shot, 'static')(
      resolveExportFrameAuthoringTime(position.shotLocalTimeMs, shot.durationMs)
    );
    if (!camera) throw new Error('Expected a rendered camera for the output frame.');
    return camera.centerX;
  };
  expect(centerX(83)).toBe(960);
  expect(centerX(208)).toBe(940);
  expect(centerX(250)).toBe(1100);
  expect(loadSceneCutComparison(rendered, sequenceId).variants[0]!.cuts[1]).toMatchObject({ angle: 'hand', sourceTimeMs: 1000 });
  expect(selectExportAudioGroups(view)).toEqual(selectExportAudioGroups(editorialView(original, sequenceId)));
  expect(() => reanchorSceneCutToSound(original, { ...request, soundAtMs: 218 })).toThrow('原切点已保留');
  expect(original).toEqual(baseline);
});

it('uses a specific dialogue tail to retime one picture cut without touching the native voice or effects', async () => {
  const { base, input } = sceneCameraCutFixture(true);
  const asset = base.assets.find(item => item.kind === 'audio')!;
  const shot = base.shots[0]!;
  const withVoice = new DialogueService().createManyTimed(base, { shotId: shot.id, lines: [{
    text: '先切听者，尾音不断。', speakerType: 'character', characterId: base.characters[0]!.id,
    audioAssetId: asset.id, startMs: 750, endMs: 1140, audioEndMs: 1140, offsetMs: 100,
  }] }).project;
  const refs = editorialCameraSoundReferences(withVoice, input.sourceSequenceId, input.occurrenceId);
  const tail = refs.find(row => row.edge === 'end' && row.label.includes('尾音'))!;
  expect(tail).toMatchObject({ edge: 'end', atMs: 1820, sourceTimeMs: 1220 });
  const entrance = refs.find(row => row.id === tail.id && row.edge === 'start')!;
  expect(entrance.atMs).toBe(1430);
  const planned = planSceneCuts(withVoice, input);
  const original = await saveAndReopenProject(planned.project);
  const sequenceId = planned.sequenceIds[0]!;
  const request = { sequenceId, occurrenceId: input.occurrenceId, cutSourceTimeMs: input.variants[0].cuts[0]!.sourceTimeMs,
    soundAtMs: tail.atMs, soundId: tail.id, soundEdge: tail.edge };
  const early = reanchorSceneCutToSound(original, { ...request, intent: 'picture-first' });
  const late = reanchorSceneCutToSound(original, { ...request, intent: 'sound-first' });
  expect(early.sourceTimeMs).toBeLessThan(tail.sourceTimeMs);
  expect(late.sourceTimeMs).toBeGreaterThan(tail.sourceTimeMs);
  const mix = (project: typeof original) => selectExportAudioGroups(editorialView(project, sequenceId));
  for (const result of [early, late]) {
    const reopened = await saveAndReopenProject(result.project);
    expect(mix(reopened)).toEqual(mix(original));
    expect(reopened.shots).toEqual(original.shots);
    expect(loadSceneCutComparison(reopened, sequenceId).variants.slice(1))
      .toEqual(loadSceneCutComparison(original, sequenceId).variants.slice(1));
    expect(loadSceneCutComparison(reopened, sequenceId).variants[0]!.cuts[1])
      .toEqual(loadSceneCutComparison(original, sequenceId).variants[0]!.cuts[1]);
  }
  expect(() => reanchorSceneCutToSound(original, { ...request, soundId: randomUUID(), intent: 'hold' })).toThrow('原声参照已变化');
});

it('does not offer internal physical splice boundaries as the original line entrance or exit', () => {
  const { base, input } = sceneCameraCutFixture();
  const asset = base.assets.find(item => item.kind === 'audio')!;
  const shot = base.shots[0]!;
  const voice = new DialogueService().createManyTimed(base, { shotId: shot.id, lines: [{
    text: '这句话的中间另录', speakerType: 'character', characterId: base.characters[0]!.id,
    audioAssetId: asset.id, startMs: 750, endMs: 1140, audioEndMs: 1140, offsetMs: 100,
  }] });
  const spliced = applyDialogueVoiceSplice(voice.project, { shotId: shot.id, dialogueId: voice.dialogueIds[0]!,
    label: '另录', selected: { startMs: 900, endMs: 1000 }, replacement: { assetId: asset.id, startMs: 200, endMs: 300 } }, 'fixed');
  expect(spliced.shots[0]!.dialogues.find(row => row.id === voice.dialogueIds[0])!.voiceSplice!.clips).toHaveLength(3);
  const refs = editorialCameraSoundReferences(spliced, input.sourceSequenceId, input.occurrenceId)
    .filter(row => row.label.includes('中间另录'));
  expect(refs.map(row => [row.edge, row.atMs])).toEqual([['start', 1430], ['end', 1820]]);
  expect(refs[1]!.label).toContain('录音出点');
});

it('retains 48 distinct original entrances independently of added exits and simultaneous entrances', () => {
  const { base, input } = sceneCameraCutFixture();
  const sequence = base.editorialSequences![0]!, asset = base.assets.find(row => row.kind === 'audio')!;
  const clip = (startMs: number) => ({ id: randomUUID(), assetId: asset.id, name: '同拍音效', bus: 'effects' as const,
    startMs, endMs: startMs + 15, offsetMs: 0, gain: 1 });
  const withCues = ProjectSchema.parse({ ...base, editorialSequences: [{ ...sequence,
    audioMix: { ...sequence.audioMix, clips: [clip(1250), ...Array.from({ length: 48 }, (_, i) => clip(1250 + i * 30))] },
  }] });
  const voice = new DialogueService().createManyTimed(withCues, { shotId: base.shots[0]!.id, lines: [{
    text: '一声', speakerType: 'character', characterId: base.characters[0]!.id,
    audioAssetId: asset.id, startMs: 570, endMs: 640, audioEndMs: 640, offsetMs: 100,
  }] }).project;
  const refs = editorialCameraSoundReferences(voice, input.sourceSequenceId, input.occurrenceId);
  expect(refs.filter(row => row.edge === 'start')).toHaveLength(48);
  expect(refs.filter(row => row.edge === 'end')).toHaveLength(1);
  expect(refs.filter(row => row.edge === 'start').at(-1)?.atMs).toBe(2660);
});
