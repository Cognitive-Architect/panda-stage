import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { DialogueService, ProjectSchema } from '../../src/domain';
import { buildFormalExportAudioMixPlan } from '../../src/domain/export-audio-mix-plan';
import { occurrenceId } from '../../src/domain/composition-audio-occurrences';
import { resolveEditorialAudioMix, selectEditorialAudioBus, selectExportAudioGroups } from '../../src/domain/selectors/editorialMix';
import { planShotSplit, planShotMerge } from '../../src/domain/services/ShotStructureService';
import { applyDialogueVoiceSplice, planDialogueVoiceSplice, revertDialogueVoiceSplice } from '../../src/domain/services/DialogueVoiceSplice';
import { applyMouthPoseDraft, selectMouthPoseGeneration, setManualMouthPose } from '../../src/domain/services/mouthPoses';
import { selectDialoguePerformanceBySpeakerLayer } from '../../src/domain/selectors/dialogue-speaker';
import { AssetPreviewAudioService } from '../../src/main/services/AssetPreviewAudioService';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { prepareVerifiedDialogueSplice } from '../../src/renderer/shell/desktopAutomationDialogueSplice';
import { FFmpegAdapter } from '../../src/main/services/FFmpegAdapter';
import { ProjectService } from '../../src/main/services/ProjectService';
import { buildProject, IDS } from '../unit/domain/testProject';

function wave(chunks: [number, number][]) {
  const length = chunks.reduce((sum, [ms]) => sum + ms * 48, 0);
  const bytes = Buffer.alloc(44 + length * 2);
  bytes.write('RIFF'); bytes.writeUInt32LE(bytes.length - 8, 4); bytes.write('WAVEfmt ', 8);
  bytes.writeUInt32LE(16, 16); bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(1, 22); bytes.writeUInt32LE(48_000, 24);
  bytes.writeUInt32LE(96_000, 28); bytes.writeUInt16LE(2, 32); bytes.writeUInt16LE(16, 34);
  bytes.write('data', 36); bytes.writeUInt32LE(bytes.length - 44, 40);
  let i = 44;
  for (const [ms, value] of chunks) for (let frame = 0; frame < ms * 48; frame++, i += 2)
    bytes.writeInt16LE(frame % 12 < 6 ? value : -value, i);
  return bytes;
}
function pcmAt(bytes: Buffer, timeMs: number) {
  for (let at = 12; at + 8 <= bytes.length;) {
    const length = bytes.readUInt32LE(at + 4);
    if (bytes.toString('ascii', at, at + 4) === 'data') {
      const center = at + 8 + timeMs * 96;
      return Math.max(...Array.from({ length: 48 }, (_, index) => Math.abs(bytes.readInt16LE(center + index * 2))));
    }
    at += 8 + length + length % 2;
  }
  throw Error('Missing WAV data');
}
const hasFfmpeg = ['ffmpeg', 'ffprobe'].every(name => spawnSync(name, ['-version']).status === 0);

it.skipIf(!hasFfmpeg)('uses formal WAV renders for fixed/ripple without moving the door or overriding the deliberate pause', async () => {
  const temporary = await mkdtemp(path.join(tmpdir(), 'panda-splice-'));
  try {
    const service = new ProjectService(), dialogue = new DialogueService();
    const projectRoot = path.join(temporary, 'cut.pandastage');
    const original = await service.create(projectRoot, { name: '老板' });
    const recordings = [
      { bytes: wave([[150, 1000], [200, 3000], [300, 5000]]), durationMs: 650, file: 'original.wav' },
      { bytes: wave([[100, 12000], [150, 8000], [250, 9000], [100, 14000]]), durationMs: 600, file: 'redo.wav' },
      { bytes: wave([[50, 2000]]), durationMs: 50, file: 'door.wav' },
    ];
    const assets = await Promise.all(recordings.map(async ({ bytes, durationMs, file }) => {
      const relativePath = `assets/${file}`;
      await writeFile(path.join(projectRoot, relativePath), bytes);
      return { kind: 'audio' as const, name: file, id: randomUUID(), durationMs, relativePath, mimeType: 'audio/wav',
        sha256: createHash('sha256').update(bytes).digest('hex') };
    }));
    let project = ProjectSchema.parse({ ...buildProject(), id: original.project.id, assets: [...buildProject().assets, ...assets] });
    const shotId = IDS.shot;
    project = dialogue.create(project, { shotId, characterId: IDS.character, text: '谁敢管我，听到了吗？', pointTimeMs: 100 });
    const dialogueId = project.shots[0]!.dialogues[0]!.id;
    project = dialogue.setTiming(project, { shotId, dialogueId, startMs: 100, endMs: 750 });
    project = dialogue.bindAudio(project, { shotId, dialogueId, assetId: assets[0]!.id });
    project = dialogue.update(project, { shotId, dialogueId, subtitleWindow: { startMs: 200, endMs: 900 } });
    const door = { id: randomUUID(), role: 'sfx' as const, assetId: assets[2]!.id, name: '开门',
      startMs: 1000, endMs: 1050, offsetMs: 0, volume: 1 };
    const rest = randomUUID(), open = randomUUID(), manualId = randomUUID();
    const face = project.assets.find(row => row.kind === 'image')!;
    project = ProjectSchema.parse({ ...project, characters: project.characters.map(row => row.id === IDS.character ? {
      ...row, mouthPoseSet: { poses: [{ id: rest, name: '闭嘴', source: { kind: 'image', assetId: face.id }, target: { kind: 'face' } },
        { id: open, name: '张嘴', source: { kind: 'image', assetId: face.id }, target: { kind: 'face' } }],
      restPoseId: rest, driveMode: 'mouth-poses', analyzerMapping: { rest, closed: rest, open, wide: open, round: open } },
    } : row) });
    project = setManualMouthPose(project, shotId, IDS.layerChar, manualId, { dialogueId, poseId: rest, startMs: 300, endMs: 350 });
    const shot = project.shots[0]!;
    project = ProjectSchema.parse({ ...project, shots: [{ ...shot, durationMs: Math.max(shot.durationMs, 3500),
      audioClips: [...shot.audioClips, door], timelineMarkers: [{ id: randomUUID(), name: '开门', timeMs: 1000 }] }] });
    const input = { shotId, dialogueId, label: '管我', selected: { startMs: 250, endMs: 450 },
      replacement: { assetId: assets[1]!.id, startMs: 100, endMs: 500 },
      protectedSilences: [{ startMs: 1050, endMs: 3050 }] };
    const plan = planDialogueVoiceSplice(project, input);
    expect(plan.choices.map(row => [row.mode, row.durationDeltaMs, row.sourceTrimmedMs, row.canApply]))
      .toEqual([['fixed', 0, 200, true], ['ripple', 200, 0, true]]);
    expect(planDialogueVoiceSplice(project, { ...input, protectedSilences: [{ startMs: 900, endMs: 2900 }] })
      .choices[1]?.canApply).toBe(false);
    const edgeCue = { id: randomUUID(), name: '开门跟随录音收尾', driver: { kind: 'audio' as const, id: shot.audioClips[0]!.id, edge: 'end' as const },
      lastDriverMs: 750, layerIds: [], eventIds: [], audioClipIds: [door.id] };
    const withCue = ProjectSchema.parse({ ...project, shots: [{ ...project.shots[0]!, effectCues: [edgeCue] }] });
    expect(planDialogueVoiceSplice(withCue, input).choices.every(row => !row.canApply)).toBe(true);
    const effectOwnsOriginal = ProjectSchema.parse({ ...project, shots: [{ ...project.shots[0]!,
      effectCues: [{ ...edgeCue, driver: { kind: 'marker', id: project.shots[0]!.timelineMarkers![0]!.id },
        lastDriverMs: 1000, audioClipIds: [shot.audioClips[0]!.id] }] }] });
    expect(planDialogueVoiceSplice(effectOwnsOriginal, input).choices.every(row => !row.canApply)).toBe(true);
    editorProjectStore.open(projectRoot, project);
    let editor = editorProjectStore.getSnapshot()!;
    const realMedia = new AssetPreviewAudioService({ getCurrentProjectSnapshot: () => editorProjectStore.getSnapshot() });
    const normalApply = { kind: 'apply' as const, mode: 'ripple' as const, input };
    const realFile = path.join(projectRoot, assets[0]!.relativePath);
    const tampered = Buffer.from(recordings[0]!.bytes);
    tampered[tampered.length - 4] = tampered[tampered.length - 4]! ^ 1;
    await writeFile(realFile, tampered);
    await expect(prepareVerifiedDialogueSplice(editor, normalApply, { readAudio: request => realMedia.read(request) }, () => true))
      .rejects.toThrow('已缺失、变动或无法核验');
    await writeFile(realFile, recordings[0]!.bytes);
    let changedScope = false;
    await expect(prepareVerifiedDialogueSplice(editor, normalApply, { readAudio: async request => {
      const response = await realMedia.read(request);
      changedScope = true;
      return response;
    } }, () => !changedScope)).rejects.toThrow('改变');
    expect(editorProjectStore.getSnapshot()).toBe(editor);

    const adapter = new FFmpegAdapter();
    async function render(name: string, selected: typeof project) {
      const current = selected.shots[0]!;
      const audioMix = buildFormalExportAudioMixPlan(current.durationMs, current.audioClips.map(clip => {
        const asset = assets.find(row => row.id === clip.assetId)!;
        return { clipId: clip.id, assetId: asset.id, role: clip.role, sourcePath: path.join(projectRoot, asset.relativePath),
          startMs: clip.startMs, endMs: clip.endMs, offsetMs: clip.offsetMs, volume: clip.volume };
      }));
      const output = path.join(temporary, `${name}.wav`);
      await adapter.renderObservationSoundtrack(audioMix, output, AbortSignal.timeout(10_000));
      return readFile(output);
    }
    const originalClipId = project.shots[0]!.dialogues[0]!.audioClipId!;
    const occurrences = [randomUUID(), randomUUID()].map(id => ({ id, shotId, sourceInMs: 0, sourceOutMs: 800 }));
    const sequenceId = randomUUID();
    const fixed = applyDialogueVoiceSplice(project, input, 'fixed');
    const repeated = ProjectSchema.parse({ ...fixed, activeEditorialSequenceId: sequenceId, editorialSequences: [{
      id: sequenceId, name: '保住第二次沉默', occurrences,
      audioMix: { mutedNativeClipIds: [occurrenceId(occurrences[1]!.id, [], originalClipId)] },
    }] });
    await service.save(projectRoot, repeated);
    const repeatedReopened = (await service.openReadOnly(projectRoot)).project;
    const stem = selectEditorialAudioBus(selectExportAudioGroups(repeatedReopened), 'dialogue')[0]!.clips;
    const stemPlan = buildFormalExportAudioMixPlan(1600, stem.map(clip => ({ clipId: clip.id, assetId: clip.assetId, role: clip.role, startMs: clip.startMs,
      endMs: clip.endMs, offsetMs: clip.offsetMs, volume: clip.volume,
      sourcePath: path.join(projectRoot, assets.find(row => row.id === clip.assetId)!.relativePath) })));
    const stemPath = path.join(temporary, 'twice-dialogue.wav');
    await adapter.renderObservationSoundtrack(stemPlan, stemPath, AbortSignal.timeout(10000));
    const recorded = await readFile(stemPath);
    expect(pcmAt(recorded, 150)).toBeGreaterThan(500);
    expect(pcmAt(recorded, 950)).toBe(0);
    expect(pcmAt(recorded, 1150)).toBe(0);
    expect(pcmAt(recorded, 1450)).toBe(0);
    const ripple = applyDialogueVoiceSplice(project, input, 'ripple');
    const foreignCueLock = ProjectSchema.parse({ ...ripple, shots: [{ ...ripple.shots[0]!, effectCues: [{
      ...edgeCue, driver: { kind: 'marker', id: project.shots[0]!.timelineMarkers![0]!.id }, lastDriverMs: 1000,
      audioClipIds: [ripple.shots[0]!.dialogues[0]!.voiceSplice!.replacementClipId],
      lockedAudioClipIds: [ripple.shots[0]!.dialogues[0]!.voiceSplice!.replacementClipId],
    }] }] });
    expect(() => revertDialogueVoiceSplice(foreignCueLock, shotId, dialogueId)).toThrow('依赖换录');
    editorProjectStore.open(projectRoot, ripple);
    editor = editorProjectStore.getSnapshot()!;
    await rm(realFile);
    await expect(prepareVerifiedDialogueSplice(editor, { kind: 'restore', shotId, dialogueId },
      { readAudio: request => realMedia.read(request) }, () => true)).rejects.toThrow('已缺失、变动或无法核验');
    expect(editorProjectStore.getSnapshot()).toBe(editor);
    await writeFile(realFile, recordings[0]!.bytes);

    const fixedWav = await render('fixed', fixed);
    const rippleWav = await render('ripple', ripple);
    for (const [data, values] of [[fixedWav, [1000, 8000, 5000, 0, 2000, 0]], [rippleWav, [1000, 8000, 9000, 5000, 2000, 0]]] as const) {
      expect([125, 275, 520, 850, 1020, 2050].map(time => pcmAt(data, time))).toEqual(values);
    }
    const selectedMouth = { shotId, dialogueId, layerId: IDS.layerChar, startMs: 250, endMs: 650 };
    const source = selectMouthPoseGeneration(ripple, selectedMouth);
    expect(source).toMatchObject({ sourceStartMs: 100, audio: { startMs: 250, endMs: 650 } });
    const adjustedLine = ProjectSchema.parse({ ...ripple, shots: ripple.shots.map(row => ({
      ...row, dialogues: row.dialogues.map(line => ({ ...line, startMs: 280, endMs: 620 })) })) });
    expect(selectMouthPoseGeneration(adjustedLine, selectedMouth)).toMatchObject({
      sourceStartMs: 130, audio: { startMs: 280, endMs: 620 },
    });
    expect(() => selectMouthPoseGeneration(adjustedLine, { ...selectedMouth, startMs: 630 })).toThrow('不在可编辑台词时间内');
    const analyzed = await adapter.decodeMouthPosePcm(path.join(projectRoot, assets[1]!.relativePath),
      path.join(temporary, 'actual-phonetics.pcm'), source.sourceStartMs, 400, AbortSignal.timeout(5_000));
    expect(analyzed).toBeUndefined();
    expect((await readFile(path.join(temporary, 'actual-phonetics.pcm'))).length).toBeGreaterThan(0);
    const withMouth = applyMouthPoseDraft(ripple, selectedMouth, [{ startMs: 250, endMs: 650, category: 'open' }], randomUUID);
    expect(withMouth.shots[0]!.timelineEvents.find(row => row.id === manualId)).toEqual(shot.timelineEvents.find(row => row.id === manualId));
    expect(withMouth.shots[0]!.timelineEvents.filter(row => row.type === 'mouth-pose' && row.origin === 'generated')
      .every(row => row.endMs <= 300 || row.startMs >= 350)).toBe(true);
    const resolved = selectDialoguePerformanceBySpeakerLayer(ripple, ripple.shots[0]!, 550, () => true);
    expect([...resolved.values()].map(row => row.voice?.asset.id)).toEqual([assets[1]!.id]);
    expect(ripple.shots[0]!.timelineMarkers).toEqual(project.shots[0]!.timelineMarkers);
    expect(ripple.shots[0]!.dialogues[0]!.subtitleWindow).toEqual({ startMs: 200, endMs: 900 });
    await service.save(projectRoot, ripple);
    const reopened = (await service.openReadOnly(projectRoot)).project;
    expect(reopened.shots[0]!.dialogues[0]!.voiceSplice?.label).toBe('管我');
    const restored = revertDialogueVoiceSplice(reopened, shotId, dialogueId);
    expect(restored.shots[0]!.dialogues).toEqual(project.shots[0]!.dialogues);
    expect(restored.shots[0]!.audioClips).toEqual(project.shots[0]!.audioClips);
    expect(await render('restored', restored)).toEqual(await render('original', project));
    for (const [index, asset] of assets.entries()) expect(await readFile(path.join(projectRoot, asset.relativePath))).toEqual(recordings[index]?.bytes);
  } finally { await rm(temporary, { recursive: true, force: true }); }
}, 30_000);

it('keeps repeated occurrence silence after splice and permits a split beyond the entire recoverable line', () => {
  const base = buildProject();
  const dialogue = new DialogueService();
  const firstId = randomUUID(), secondId = randomUUID(), sequenceId = randomUUID(), firstAsset = randomUUID(), secondAsset = randomUUID();
  const assets = [firstAsset, secondAsset].map((id, index) => ({ id, kind: 'audio' as const, name: '对白',
    relativePath: `assets/take-${index}.wav`, mimeType: 'audio/wav', sha256: String(index + 1).repeat(64), durationMs: 2000 }));
  let project = ProjectSchema.parse({ ...base, assets: [...base.assets, ...assets] });
  project = dialogue.create(project, { shotId: IDS.shot, characterId: IDS.character, text: '不许动！', pointTimeMs: 100 });
  const dialogueId = project.shots[0]!.dialogues[0]!.id;
  project = dialogue.setTiming(project, { shotId: IDS.shot, dialogueId, startMs: 100, endMs: 1000 });
  project = dialogue.bindAudio(project, { shotId: IDS.shot, dialogueId, assetId: firstAsset, sourceStartMs: 0, sourceEndMs: 900 });
  const native = project.shots[0]!.audioClips[0]!.id;
  project = ProjectSchema.parse({ ...project, activeEditorialSequenceId: sequenceId, editorialSequences: [{
    id: sequenceId, name: '原位与静音重复', occurrences: [firstId, secondId].map(id => ({ id, shotId: IDS.shot, sourceInMs: 0, sourceOutMs: 1000 })),
    audioMix: { mutedNativeClipIds: [occurrenceId(secondId, [], native)] },
  }] });
  const edit = { shotId: IDS.shot, dialogueId, label: '重录中间一词', selected: { startMs: 250, endMs: 550 },
    replacement: { assetId: secondAsset, startMs: 0, endMs: 200 } };
  const saved = ProjectSchema.parse(JSON.parse(JSON.stringify(applyDialogueVoiceSplice(project, edit, 'fixed'))));
  const mix = resolveEditorialAudioMix(saved)!;
  const audible = mix.clips.map(clip => [clip.startMs, clip.endMs, clip.assetId]);
  expect(audible).toEqual([[100, 250, firstAsset], [250, 450, secondAsset], [550, 1000, firstAsset]]);
  expect(mix.mutedNativeClipIds).toHaveLength(3);
  expect(selectEditorialAudioBus(selectExportAudioGroups(saved), 'dialogue')[0]!.clips).toEqual(mix.clips);
  expect(resolveEditorialAudioMix(revertDialogueVoiceSplice(saved, IDS.shot, dialogueId))!.mutedNativeClipIds)
    .toEqual([occurrenceId(secondId, [], native)]);

  const before = revertDialogueVoiceSplice(saved, IDS.shot, dialogueId);
  const late = dialogue.editBoundAudio(dialogue.setTiming(before, { shotId: IDS.shot, dialogueId, startMs: 900, endMs: 1800 }),
    { shotId: IDS.shot, dialogueId, startMs: 900, sourceStartMs: 0, sourceEndMs: 900 });
  const moved = applyDialogueVoiceSplice(late, { ...edit, selected: { startMs: 1050, endMs: 1350 } }, 'fixed');
  expect(planShotSplit(moved, IDS.shot, 1200, randomUUID()).issues).toEqual([expect.stringContaining('切点移到完整对白之外')]);
  const right = planShotSplit(moved, IDS.shot, 600, randomUUID());
  expect(right.issues).toEqual([]);
  const part = right.project.shots.find(shot => shot.id === right.rightId)!;
  const preserved = part.dialogues[0]!;
  expect(preserved.id).not.toBe(dialogueId);
  expect(preserved.voiceSplice).toMatchObject({
    originalTiming: { startMs: 300, endMs: 1200 }, changedStartMs: 450, changedEndMs: 750,
    clips: [{ startMs: 300, endMs: 450 }, { startMs: 450, endMs: 650 }, { startMs: 750, endMs: 1200 }],
  });
  expect(part.audioClips.map(clip => clip.id)).toEqual(preserved.voiceSplice!.clips.map(clip => clip.id));
  const rightReopened = ProjectSchema.parse(JSON.parse(JSON.stringify(right.project)));
  expect(resolveEditorialAudioMix(rightReopened)?.clips.map(clip => [clip.startMs, clip.endMs]))
    .toEqual([[900, 1000]]);
  const merged = planShotMerge(rightReopened, right.operationId);
  expect(merged.issues).toEqual([]);
  expect(resolveEditorialAudioMix(merged.project)?.clips.map(clip => [clip.startMs, clip.endMs]))
    .toEqual([[900, 1000]]);
  const recovered = revertDialogueVoiceSplice(right.project, part.id, preserved.id);
  expect(recovered.shots.find(shot => shot.id === part.id)!.audioClips).toMatchObject([{ startMs: 300, endMs: 1200, assetId: firstAsset }]);
  const left = planShotSplit(saved, IDS.shot, 1250, randomUUID());
  expect(left.issues).toEqual([]);
  expect(left.project.shots[0]!.dialogues[0]!.voiceSplice).toEqual(saved.shots[0]!.dialogues[0]!.voiceSplice);
});
