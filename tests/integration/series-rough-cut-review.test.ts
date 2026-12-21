import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { HashService } from '../../src/main/services/HashService';
import { encodeRgbaPng } from '../../src/main/services/sprite-sheet-atlas';
import { createProductionRecoveryStore, productionRoot } from '../../src/main/ipc/desktop-automation-production-recovery';
import { applyDialogueVoiceSplice } from '../../src/domain/services/DialogueVoiceSplice';
import { editorialAudioForSpan } from '../../src/domain/selectors/editorialAudio';
import { editorialClock } from '../../src/domain/selectors/editorialClock';
import { occurrenceId } from '../../src/domain/composition-audio-occurrences';
import { saveEditorialSequence, switchEditorialSequence } from '../../src/domain/services/EditorialSequenceService';
import { editShotTake } from '../../src/domain/services/ShotTakeService';
import { ProjectService } from '../../src/main/services/ProjectService';
import { SeriesProductionService } from '../../src/main/services/SeriesProductionService';
import { resolveSavedSeriesScene } from '../../src/shared/series-saved-scene';
import { SeriesBatchReceiptSchema } from '../../src/shared/series-production-api';

it('reopens two editable rough cuts, previews a conflicting line without writing, and fills only exact missing assets', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'series-cut-review-'));
  try {
    const projects = new ProjectService();
    const pilot = await projects.createAt(dir, 'Pilot', { name: 'Pilot' });
    const voice = { id: randomUUID(), name: '本地补录', kind: 'audio' as const, durationMs: 1000,
      relativePath: 'assets/pickup.wav', mimeType: 'audio/wav' };
    const wav = Buffer.alloc(16_044);
    wav.write('RIFF'); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8);
    wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
    wav.writeUInt32LE(8000, 24); wav.writeUInt32LE(16000, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
    wav.write('data', 36); wav.writeUInt32LE(16000, 40);
    await writeFile(path.join(pilot.projectRoot, voice.relativePath), wav);
    const prop = { id: randomUUID(), name: '工资条', kind: 'image' as const, mimeType: 'image/png',
      relativePath: 'assets/pay.png', width: 1, height: 1, usage: 'prop' as const, keywords: [] };
    const white = { ...prop, id: randomUUID(), name: '临时白纸', relativePath: 'assets/white.png' };
    const png = encodeRgbaPng({ width: 1, height: 1, data: Uint8Array.from([255, 255, 255, 255]) });
    await writeFile(path.join(pilot.projectRoot, white.relativePath), png);
    const project = (await projects.save(pilot.projectRoot, { ...pilot.project, assets: [...pilot.project.assets, voice, white] })).project;
    const series = { seriesId: randomUUID(), templateId: randomUUID(), versionId: randomUUID(), version: 1,
      retain: { actors: true, sets: true, recipes: true, director: true, subtitles: true, delivery: true }, slots: [
        { id: randomUUID(), label: '待录', kind: 'voice' as const, dialogueOrdinal: 1, required: true },
        { id: randomUUID(), label: '临时白纸', kind: 'prop' as const, defaultId: white.id, required: true },
      ] };
    const template = await projects.saveAsTemplate({ projectRoot: pilot.projectRoot, project, revision: 0,
      parentDirectory: dir, templateName: 'Proof series', series });
    const batch = { batchId: randomUUID(), parentDirectory: dir, templateRoot: template.projectRoot };
    const lines = ['开门以后', '工资条不见了'];
    const script = (index: number, line = lines[index]!) => `镜头：${index ? '工资条' : '门口'}\n时长：3s\n对白：\n旁白：${line}\n---\n镜头：手改对照\n时长：2s` +
      (index ? '\n道具：工资条、工资条、工资条' : '');
    const journal = path.join(dir, 'series-production');
    let work = new SeriesProductionService(journal, projects, undefined, undefined, dir);
    await work.command({ kind: 'submit', value: { ...batch, episodes: ['谁敢管我', '谁动了我的工资条'].map((name, index) => ({
      name, episode: { episodeId: randomUUID(), operationId: randomUUID(), templateVersionId: series.versionId,
        productionOrder: index + 1, storyStart: index, storyEnd: index + 1, resourceMode: 'frozen' as const },
      input: { script: script(index), allowPartial: true, ...(index ? {
        audioByOrdinal: { '1': { audioAssetId: voice.id } },
        scene: { '2': { props: { '0': { kind: 'image' as const, assetId: white.id } } } },
      } : {}) },
    })) } });
    await work.settled(batch.batchId);
    work = new SeriesProductionService(journal, projects, undefined, undefined, dir);
    const first = SeriesBatchReceiptSchema.parse(await work.command({ kind: 'review-cuts', batchId: batch.batchId }));
    const [ep1, ep2] = first.review!.episodes;
    expect(ep1!.cut?.shotIds).toHaveLength(2);
    expect(ep2!.cut?.shotIds).toHaveLength(2);
    expect(ep1!.gaps).toContainEqual(expect.objectContaining({ kind: 'voice', status: 'silent-draft', shotId: ep1!.cut!.shotIds[0], dialogueId: expect.any(String) }));
    const gap = ep1!.gaps.find(item => item.kind === 'voice')!;
    const propGap = ep2!.gaps.find(item => item.kind === 'prop' && item.status === 'substitute')!;
    expect(propGap).toMatchObject({ status: 'substitute', shotId: ep2!.cut!.shotIds[1], label: '工资条', layerId: expect.any(String) });
    const operationId = randomUUID(), ep1Cut = ep1!.cut!, ep2Cut = ep2!.cut!;
    await createProductionRecoveryStore(dir).write({
      version: 1, operationId, signature: 'test fixture', root: await productionRoot(ep1Cut.projectRoot),
      projectId: ep1Cut.projectId, baseRevision: 0, status: 'active', plan: { units: [
        { id: 'missing-ack', script: '镜头：不可重发' },
        { id: 'waits', dependsOn: ['missing-ack'], script: '镜头：不可启动' },
        { id: 'independent', script: '镜头：尚未启动' },
      ] }, units: [{ id: 'missing-ack', state: 'in-flight' }, { id: 'waits', state: 'pending' }, { id: 'independent', state: 'pending' }],
    });
    const review = SeriesBatchReceiptSchema.parse(await work.command({ kind: 'review-cuts', batchId: batch.batchId, operations: [
      { episodeId: ep1!.episodeId, operationId }, { episodeId: ep2!.episodeId, operationId },
    ] })).review!;
    expect(review.restart[0]).toMatchObject({ status: 'unknown', eligible: ['independent'], units: [
      { id: 'missing-ack', state: 'unknown' },
      { id: 'waits', state: 'pending', blockedBy: { kind: 'dependency', unitId: 'missing-ack' } },
      { id: 'independent', state: 'pending' },
    ] });
    expect(review.restart[1]).toMatchObject({ status: 'unverified', eligible: [] });
    expect(review.localProviderCalls).toBe(0);

    const ep1Saved = (await projects.openReadOnly(ep1Cut.projectRoot)).project;
    // A normal first production has not set an active editorial sequence.
    // Its verified default cut still supports exact paused segment return.
    expect(ep1Saved.activeEditorialSequenceId).toBeUndefined();
    const defaultCut = ep1Saved.editorialSequences![0]!;
    const freshBytes = await readFile(path.join(ep1Cut.projectRoot, 'project.json'));
    const firstCoverage = SeriesBatchReceiptSchema.parse(await work.command({ kind: 'review-cuts', batchId: batch.batchId,
      sceneEpisodeId: ep1!.episodeId })).review!.episodes[0]!.sceneCoverage!;
    expect(firstCoverage).toMatchObject({ clock: 'saved-default-cut', audioReview: 'not-listened', sequenceId: defaultCut.id,
      savedModel: expect.stringMatching(/^[a-f0-9]{64}$/u) });
    const secondScene = firstCoverage.scenes[1]!;
    const secondSegment = secondScene.occurrences[0]!;
    const initialTarget = { ...ep1Cut, ...secondSegment, savedModel: firstCoverage.savedModel!, episodeId: ep1!.episodeId,
      sequenceId: defaultCut.id, shotId: secondScene.shotId, occurrenceId: defaultCut.occurrences[1]!.id };
    expect(secondSegment).toMatchObject({ occurrenceId: initialTarget.occurrenceId, startMs: 3000, sourceInMs: 0 });
    const placement = resolveSavedSeriesScene({ project: ep1Saved, projectRoot: ep1Cut.projectRoot, dirty: false }, initialTarget);
    expect(placement).toMatchObject({ projectTimeMs: 3000, occurrenceId: initialTarget.occurrenceId,
      shotLocalTimeMs: 0, previewProject: { activeEditorialSequenceId: defaultCut.id } });
    expect(ep1Saved.activeEditorialSequenceId).toBeUndefined();
    expect(await readFile(path.join(ep1Cut.projectRoot, 'project.json'))).toEqual(freshBytes);
    const forkedVoice = editShotTake(ep1Saved, gap.shotId!, { kind: 'fork', name: 'B 版首录' });
    const voiceTakes = forkedVoice.shotTakes!.find(set => set.shotId === gap.shotId)!;
    const voiceTakeA = voiceTakes.takes.find(take => take.id !== voiceTakes.activeId)!.id;
    const edited = await projects.save(ep1Cut.projectRoot, { ...forkedVoice, updatedAt: new Date().toISOString(),
      shots: ep1Saved.shots.map((shot, index) => index ? { ...shot, name: '保住这处镜头手改' } : { ...shot,
        dialogues: shot.dialogues.map(line => ({ ...line, text: '手调过的原句' })),
      }) });
    const rework = (line: string, id = randomUUID()) => ({
      batchId: batch.batchId, episodeId: ep1!.episodeId, operationId: id, expectedProjectUpdatedAt: edited.project.updatedAt,
      input: { script: script(0, line).split('\n---\n')[0]!, allowPartial: false, audioByOrdinal: { '1': { audioAssetId: voice.id } },
        update: { sourceId: first.episodes[0]!.sourceId!, blocks: { '1': gap.shotId! }, dialogues: { '1': gap.dialogueId! },
          scope: { shotIds: [gap.shotId!], dialogueIds: [gap.dialogueId!], properties: ['dialogue'], operationId: id } },
      },
    });
    const file = path.join(ep1Cut.projectRoot, 'project.json');
    const savedBytes = await readFile(file);
    const conflict = await work.command({ kind: 'preview-continue', value: rework('冲突的建议台词') });
    expect(conflict.continuation?.hasConflicts).toBe(true);
    expect(await readFile(file)).toEqual(savedBytes);
    const fix = rework('手调过的原句');
    const preview = await work.command({ kind: 'preview-continue', value: fix });
    expect(preview.continuation).toMatchObject({ hasConflicts: false, changed: true });
    await work.command({ kind: 'continue', value: fix });
    await work.settled(batch.batchId);
    const revised = (await projects.openReadOnly(ep1Cut.projectRoot)).project;
    expect(revised.shots[0]!.dialogues[0]).toMatchObject({ id: gap.dialogueId, text: '手调过的原句', audioClipId: expect.any(String) });
    expect(revised.shots[1]!.name).toBe('保住这处镜头手改');
    const afterBytes = await readFile(file);
    await work.command({ kind: 'continue', value: fix }); // Same operation does not duplicate clips.
    await work.settled(batch.batchId);
    expect(await readFile(file)).toEqual(afterBytes);
    const originalVoiceTake = editShotTake(revised, gap.shotId!, { kind: 'switch', takeId: voiceTakeA });
    await projects.save(ep1Cut.projectRoot, originalVoiceTake);
    const reopenedVoiceA = (await projects.openReadOnly(ep1Cut.projectRoot)).project;
    expect(reopenedVoiceA.shots[0]!.dialogues[0]!.audioClipId).toBeUndefined();
    expect(reopenedVoiceA.shots[0]!.audioClips).toEqual([]);
    await projects.save(ep1Cut.projectRoot,
      editShotTake(reopenedVoiceA, gap.shotId!, { kind: 'switch', takeId: voiceTakes.activeId }));
    const reopenedVoiceB = (await projects.openReadOnly(ep1Cut.projectRoot)).project;
    expect(reopenedVoiceB.shots[0]!.dialogues).toEqual(revised.shots[0]!.dialogues);
    expect(reopenedVoiceB.shots[0]!.audioClips).toEqual(revised.shots[0]!.audioClips);
    expect(reopenedVoiceB.shots[0]!.audioClips[0]!.assetId).toBe(voice.id);
    expect(ep1!.sceneCoverage).toBeUndefined();
    const sequenceId = randomUUID(), voicedId = randomUUID(), silentId = randomUUID();
    await projects.save(ep1Cut.projectRoot, { ...reopenedVoiceB, activeEditorialSequenceId: sequenceId,
      editorialSequences: [{ id: sequenceId, name: '实际粗剪', occurrences: [
        { id: voicedId, shotId: gap.shotId!, takeId: voiceTakes.activeId, sourceInMs: 0, sourceOutMs: 1500 },
        { id: silentId, shotId: gap.shotId!, takeId: voiceTakeA, sourceInMs: 0, sourceOutMs: 1500, rate: .5 },
      ] }] });
    const cutBytes = await readFile(file);
    const scoped = SeriesBatchReceiptSchema.parse(await work.command({ kind: 'review-cuts', batchId: batch.batchId,
      sceneEpisodeId: ep1!.episodeId })).review!;
    expect(scoped.episodes[0]!.sceneCoverage).toMatchObject({
      clock: 'saved-active-cut', audioReview: 'not-listened', sequenceId, omittedOccurrences: 0, savedModel: expect.stringMatching(/^[a-f0-9]{64}$/u),
      scenes: [
        { shotId: gap.shotId, status: 'on-cut', occurrences: [
          { occurrenceId: voicedId, takeId: voiceTakes.activeId, startMs: 0, endMs: 1500, voice: 'positioned', positionedLines: 1 },
          { occurrenceId: silentId, takeId: voiceTakeA, startMs: 1500, endMs: 4500, voice: 'pending', pendingLineIds: [gap.dialogueId] },
        ] },
        { shotId: ep1Cut.shotIds[1], status: 'off-cut', occurrences: [] },
      ],
    });
    expect(scoped.episodes[1]!.sceneCoverage).toBeUndefined();
    const currentCut = scoped.episodes[0]!;
    const coverage = currentCut.sceneCoverage!;
    const appearance = coverage.scenes[0]!.occurrences[1]!;
    const target = { ...appearance, ...currentCut.cut!, episodeId: ep1!.episodeId, shotId: gap.shotId!,
      savedModel: coverage.savedModel!, sequenceId, occurrenceId: silentId };
    const current = { ...(await projects.openReadOnly(ep1Cut.projectRoot)), dirty: false };
    expect(resolveSavedSeriesScene(current, target)).toMatchObject({
      occurrenceId: silentId, projectTimeMs: 1500, shotLocalTimeMs: 0,
    });
    expect(resolveSavedSeriesScene(current, { ...target, occurrenceId: voicedId })).toBeUndefined();
    expect(resolveSavedSeriesScene({ ...current, projectRoot: ep2Cut.projectRoot }, target)).toBeUndefined();
    expect(resolveSavedSeriesScene({ ...current, dirty: true }, target)).toBeUndefined();
    expect(resolveSavedSeriesScene({ ...current, project: { ...current.project, name: '同一时间戳的手改' } }, target)).toBeUndefined();
    expect(await readFile(file)).toEqual(cutBytes);
    const fastId = randomUUID(), gapId = randomUUID();
    const firstShot = reopenedVoiceB.shots[0]!;
    const audioEndMs = firstShot.dialogues[0]!.endMs;
    const fastShot = { ...firstShot, audioClips: firstShot.audioClips.map(clip => ({ ...clip, endMs: audioEndMs })) };
    // Start on the final source millisecond of the recording: source overlap
    // exists, but on the 8x occurrence clock its trim rounds to zero.
    const fastInMs = audioEndMs - 1;
    const fastOutMs = fastInMs + 160;
    const secondShotId = ep1Cut.shotIds[1]!;
    await projects.save(ep1Cut.projectRoot, { ...reopenedVoiceB, shots: [fastShot, ...reopenedVoiceB.shots.slice(1)],
      activeEditorialSequenceId: sequenceId, editorialSequences: [{ id: sequenceId, name: '极短录音片段与预留空段', occurrences: [
        { id: fastId, shotId: gap.shotId!, takeId: voiceTakes.activeId, sourceInMs: fastInMs, sourceOutMs: fastOutMs, rate: 8 },
        { id: gapId, shotId: secondShotId, sourceInMs: 0, sourceOutMs: 500, exchange: { gap: true } },
      ] }] });
    const reopenedFast = (await projects.openReadOnly(ep1Cut.projectRoot)).project;
    expect(reopenedFast.shots[0]!.audioClips[0]!.endMs - fastInMs).toBe(1);
    expect(reopenedFast.shots[0]!.dialogues[0]!.endMs).toBeGreaterThan(fastInMs);
    expect(editorialAudioForSpan(reopenedFast, editorialClock(reopenedFast).spans[0]!)).toEqual([]);
    const fast = SeriesBatchReceiptSchema.parse(await work.command({ kind: 'review-cuts', batchId: batch.batchId,
      sceneEpisodeId: ep1!.episodeId })).review!;
    expect(fast.episodes[0]!.sceneCoverage?.scenes).toMatchObject([
      { status: 'on-cut', occurrences: [{ occurrenceId: fastId, voice: 'pending', positionedLines: 0, pendingLineIds: [gap.dialogueId] }] },
      { shotId: secondShotId, status: 'gap-only', occurrences: [{ occurrenceId: gapId, voice: 'gap', positionedLines: 0 }] },
    ]);
    expect(resolveSavedSeriesScene({ project: reopenedFast, projectRoot: current.projectRoot, dirty: false }, target)).toBeUndefined();
    await projects.save(ep1Cut.projectRoot, reopenedVoiceB);


    const ep2Saved = (await projects.openReadOnly(ep2Cut.projectRoot)).project;
    const ep2Dialogue = ep2Saved.shots[0]!.dialogues[0]!;
    const ep2VoicePath = path.join(ep2Cut.projectRoot, voice.relativePath);
    const ep2Bytes = await readFile(path.join(ep2Cut.projectRoot, 'project.json'));
    expect(ep2Dialogue.audioClipId).toBeDefined();
    expect(ep2!.gaps.find(item => item.dialogueId === ep2Dialogue.id)).toBeUndefined();
    await rm(ep2VoicePath);
    const recoveredWork = new SeriesProductionService(journal, projects);
    const overviewLoss = await recoveredWork.command({ kind: 'review-cuts', batchId: batch.batchId });
    expect(overviewLoss.review!.episodes[1]!.gaps.filter(item => item.dialogueId === ep2Dialogue.id))
      .toEqual([expect.objectContaining({ status: 'missing', shotId: ep2Saved.shots[0]!.id,
        detail: expect.stringContaining('可补录') })]);
    const inspectLoss = await recoveredWork.command({ kind: 'inspect-episode', batchId: batch.batchId, episodeId: ep2!.episodeId });
    expect(inspectLoss.editing!.shots[0]!.dialogues[0]).toMatchObject({
      hasRecording: false, recordingIssue: expect.stringContaining('可补录'),
    });
    expect(await readFile(path.join(ep2Cut.projectRoot, 'project.json'))).toEqual(ep2Bytes);
    await writeFile(ep2VoicePath, wav);
    const overviewRestored = await recoveredWork.command({ kind: 'review-cuts', batchId: batch.batchId });
    expect(overviewRestored.review!.episodes[1]!.gaps.find(item => item.dialogueId === ep2Dialogue.id)).toBeUndefined();
    await writeFile(path.join(ep2Cut.projectRoot, prop.relativePath), png);
    const position = { x: 321, y: 145 };
    const unrelatedClip = { ...ep2Saved.shots[0]!.audioClips.find(clip => clip.id === ep2Dialogue.audioClipId)!, id: randomUUID() };
    const unrelatedLine = { ...ep2Dialogue, id: randomUUID(), audioClipId: unrelatedClip.id };
    const editProp = async (offset: number) => (await projects.save(ep2Cut.projectRoot, {
      ...ep2Saved, updatedAt: new Date().toISOString(), assets: [...ep2Saved.assets.map(asset => asset.id === voice.id
        ? { ...asset, sha256: createHash('sha256').update(wav).digest('hex') } : asset), prop],
      shots: ep2Saved.shots.map(shot => shot.id !== propGap.shotId ? shot :
        { ...shot, dialogues: [...shot.dialogues, unrelatedLine], audioClips: [...shot.audioClips, unrelatedClip],
          layers: shot.layers.map(layer => layer.id !== propGap.layerId ? layer : { ...layer, ...position, x: position.x + offset }) }),
    })).project;
    const manuallyPositioned = await editProp(0);
    const propValue = { batchId: batch.batchId, episodeId: ep2!.episodeId, shotId: propGap.shotId!,
      block: propGap.block!, item: propGap.item!, expectedProjectUpdatedAt: manuallyPositioned.updatedAt, assetId: prop.id };
    const propPreview = await work.command({ kind: 'preview-prop', value: propValue });
    expect(propPreview.propFill).toMatchObject({ layerId: propGap.layerId, placement: 'retain-transform' });
    const later = await editProp(15);
    await expect(work.command({ kind: 'fill-prop', value: { ...propValue, preview: propPreview.propFill!.preview } })).rejects.toThrow();
    const latest = { ...propValue, expectedProjectUpdatedAt: later.updatedAt };
    const hashes = vi.spyOn(HashService.prototype, 'hashFile');
    try {
      const refreshed = await work.command({ kind: 'preview-prop', value: latest });
      await work.command({ kind: 'fill-prop', value: { ...latest, preview: refreshed.propFill!.preview } });
      expect(hashes.mock.calls.some(([filename]) => path.basename(filename) === path.basename(ep2VoicePath))).toBe(false);
    } finally { hashes.mockRestore(); }
    const filledProp = (await projects.openReadOnly(ep2Cut.projectRoot)).project.shots[1]!.layers.find(layer => layer.id === propGap.layerId);
    expect(filledProp).toMatchObject({ x: 336, y: 145, source: { kind: 'asset', assetId: prop.id } });
    const missing = ep2!.gaps.filter(item => item.kind === 'prop' && !item.layerId);
    expect(missing).toHaveLength(2);
    const untouched = (await projects.openReadOnly(ep2Cut.projectRoot)).project;
    const activeCandidate = editShotTake(untouched, propGap.shotId!, { kind: 'fork', name: '候选补件' });
    const candidateVersion = activeCandidate.shotTakes!.find(set => set.shotId === propGap.shotId)!;
    const originalVersion = candidateVersion.takes.find(take => take.id !== candidateVersion.activeId)!;
    const savedCandidate = (await projects.save(ep2Cut.projectRoot, activeCandidate)).project;
    const newPropValue = { ...latest, item: missing[0]!.item!, expectedProjectUpdatedAt: savedCandidate.updatedAt };
    const newPropPreview = await work.command({ kind: 'preview-prop', value: newPropValue });
    expect(newPropPreview.propFill?.placement).toBe('add-missing');
    const candidateFill = (await work.command({ kind: 'fill-prop', value: { ...newPropValue, preview: newPropPreview.propFill!.preview } })).propFill!;
    const reopenedCandidate = (await projects.openReadOnly(ep2Cut.projectRoot)).project;
    expect(reopenedCandidate.shots[1]!.layers.some(layer => layer.id === candidateFill.layerId)).toBe(true);
    const switchedToOriginal = editShotTake(reopenedCandidate, propGap.shotId!, { kind: 'switch', takeId: originalVersion.id });
    await projects.save(ep2Cut.projectRoot, switchedToOriginal);
    const reopenedOriginal = (await projects.openReadOnly(ep2Cut.projectRoot)).project;
    expect(reopenedOriginal.shots[1]!.layers).toEqual(untouched.shots[1]!.layers);
    expect((await work.command({ kind: 'review-cuts', batchId: batch.batchId })).review!.episodes[1]!.gaps)
      .toContainEqual(expect.objectContaining({ kind: 'prop', item: missing[0]!.item!, status: 'missing' }));
    expect(editShotTake(reopenedOriginal, propGap.shotId!, { kind: 'switch', takeId: candidateVersion.activeId })
      .shots[1]!.layers.some(layer => layer.id === candidateFill.layerId)).toBe(true);
    for (const [index, missingSlot] of missing.entries()) {
      const fromDisk = new SeriesProductionService(journal, projects);
      const beforeFill = (await projects.openReadOnly(ep2Cut.projectRoot)).project;
      const value = { ...latest, expectedProjectUpdatedAt: beforeFill.updatedAt, item: missingSlot.item! };
      const option = await fromDisk.command({ kind: 'preview-prop', value });
      expect(option.propFill?.placement).toBe('add-missing');
      const written = await fromDisk.command({ kind: 'fill-prop', value: { ...value, preview: option.propFill!.preview } });
      expect(written.propFill?.layerId).toEqual(expect.any(String));
      const observed = SeriesBatchReceiptSchema.parse(await new SeriesProductionService(journal, projects)
        .command({ kind: 'review-cuts', batchId: batch.batchId }));
      expect(observed.review!.episodes[1]!.gaps.filter(item => item.kind === 'prop').map(item => item.item))
        .toEqual(missing.slice(index + 1).map(item => item.item));
    }
    const final = SeriesBatchReceiptSchema.parse(await work.command({ kind: 'review-cuts', batchId: batch.batchId }));
    expect(final.review!.episodes[0]!.gaps.some(item => item.kind === 'voice')).toBe(false);
    expect(final.review!.episodes[1]!.gaps.some(item => item.kind === 'prop')).toBe(false);
    const beforeLost = (await projects.openReadOnly(ep2Cut.projectRoot)).project;
    const substitute = { ...prop, id: randomUUID(), relativePath: 'assets/prop-recovered.png' };
    await writeFile(path.join(ep2Cut.projectRoot, substitute.relativePath), png);
    await rm(path.join(ep2Cut.projectRoot, prop.relativePath));
    const lost = (await projects.save(ep2Cut.projectRoot, { ...beforeLost, assets: [...beforeLost.assets, substitute] })).project;
    const lostReview = await work.command({ kind: 'review-cuts', batchId: batch.batchId });
    expect(lostReview.review!.episodes[1]!.gaps.filter(item => item.kind === 'prop')).toHaveLength(3);
    const replacement = { ...latest, assetId: substitute.id, expectedProjectUpdatedAt: lost.updatedAt };
    const recovery = await work.command({ kind: 'preview-prop', value: replacement });
    expect(recovery.propFill).toMatchObject({ placement: 'retain-transform', layerId: propGap.layerId });
    await work.command({ kind: 'fill-prop', value: { ...replacement, preview: recovery.propFill!.preview } });
    const repaired = (await projects.openReadOnly(ep2Cut.projectRoot)).project;
    const repairedLayer = repaired.shots[1]!.layers.find(layer => layer.id === propGap.layerId);
    expect(repairedLayer).toMatchObject({ x: 336, y: 145, source: { kind: 'asset', assetId: substitute.id } });
    expect(repaired.shots[1]!.layers.filter(layer => layer.id !== propGap.layerId))
      .toEqual(lost.shots[1]!.layers.filter(layer => layer.id !== propGap.layerId));
    const repairedReview = await work.command({ kind: 'review-cuts', batchId: batch.batchId });
    expect(repairedReview.review!.episodes[1]!.gaps.filter(item => item.kind === 'prop').map(item => item.item))
      .toEqual(missing.map(item => item.item));
    const forked = editShotTake(repaired, propGap.shotId!, { kind: 'fork', name: 'B' });
    const takeSet = forked.shotTakes!.find(set => set.shotId === propGap.shotId)!;
    const takeB = takeSet.activeId;
    const takeA = takeSet.takes.find(take => take.id !== takeB)!.id;
    const save = async (project: typeof forked) => (await projects.save(ep2Cut.projectRoot, project)).project;
    const load = async () => (await projects.openReadOnly(ep2Cut.projectRoot)).project;
    const beforeB = await save(forked);
    const otherItem = missing[0]!.item!;
    const nextProp = { ...prop, id: randomUUID(), relativePath: 'assets/take-b.png' };
    await writeFile(path.join(ep2Cut.projectRoot, nextProp.relativePath), png);
    const withAsset = await save({ ...beforeB, assets: [...beforeB.assets, nextProp] });
    const fillB = async (item: number, expectedProjectUpdatedAt: string) => {
      const value = { ...latest, item, assetId: nextProp.id, expectedProjectUpdatedAt };
      const planned = await work.command({ kind: 'preview-prop', value });
      return (await work.command({ kind: 'fill-prop', value: { ...value, preview: planned.propFill!.preview } })).propFill!;
    };
    // Restore the inherited missing file into B only, then switch takes after native reopen.
    const inherited = withAsset.genesisScriptSources!.flatMap(source => source.roughCutPropFills ?? [])
      .find(fill => fill.shotId === propGap.shotId && fill.item === otherItem && fill.takeId === takeA)!;
    const manuallyReplaced = await save({
      ...withAsset, updatedAt: new Date().toISOString(),
      shots: withAsset.shots.map(shot => shot.id !== propGap.shotId ? shot : { ...shot, layers: shot.layers.map(layer =>
        layer.id !== inherited.layerId ? layer : { ...layer, source: { kind: 'asset', assetId: white.id } }) }),
    });
    const conflictBytes = await readFile(path.join(ep2Cut.projectRoot, 'project.json'));
    await expect(fillB(otherItem, manuallyReplaced.updatedAt)).rejects.toThrow('手动修改');
    expect(await readFile(path.join(ep2Cut.projectRoot, 'project.json'))).toEqual(conflictBytes);
    const backToInherited = await save({ ...withAsset, updatedAt: new Date().toISOString() });
    const restoredB = await fillB(otherItem, backToInherited.updatedAt);
    expect(restoredB.placement).toBe('retain-transform');
    const forkB = await load();
    const restoredLayer = forkB.shots[1]!.layers.find(layer => layer.id === restoredB.layerId)!;
    expect(restoredLayer.source).toEqual({ kind: 'asset', assetId: nextProp.id });
    await save(editShotTake(forkB, propGap.shotId!, { kind: 'switch', takeId: takeA }));
    expect((await load()).shots[1]!.layers.find(layer => layer.id === restoredB.layerId)?.source)
      .toEqual({ kind: 'asset', assetId: prop.id });
    const againA = await work.command({ kind: 'review-cuts', batchId: batch.batchId });
    expect(againA.review!.episodes[1]!.gaps.some(item => item.item === otherItem)).toBe(true);
    const storedB = editShotTake(await load(), propGap.shotId!, { kind: 'switch', takeId: takeB });
    expect(storedB.shots[1]!.layers.find(layer => layer.id === restoredB.layerId)?.source)
      .toEqual({ kind: 'asset', assetId: nextProp.id });

    const muted = await projects.save(ep1Cut.projectRoot, { ...revised, shots: revised.shots.map((shot, index) => index
      ? shot : { ...shot, audioClips: shot.audioClips.map(clip => ({ ...clip, muted: true as const })) }) });
    const again = await new SeriesProductionService(journal, projects).command({ kind: 'review-cuts', batchId: batch.batchId });
    expect(again.review!.episodes[0]).toMatchObject({ cut: { savedAt: muted.project.updatedAt } });
    expect(again.review!.episodes[0]!.gaps).toContainEqual(expect.objectContaining({
      dialogueId: gap.dialogueId, status: 'decision', detail: expect.stringContaining('静音'),
    }));

    const audioHash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
    const spliceBytes = Buffer.from(wav);
    spliceBytes[48] = 32;
    const spliceAsset = { ...voice, id: randomUUID(), name: '局部换录', relativePath: 'assets/mid.wav', sha256: audioHash(spliceBytes) };
    const repairBytes = Buffer.from(wav);
    repairBytes[48] = 48;
    const repair = { ...voice, id: randomUUID(), name: '恢复原录音', relativePath: 'assets/repair.wav', sha256: audioHash(repairBytes) };
    const voiceAssetPath = path.join(ep1Cut.projectRoot, voice.relativePath);
    const splicePath = path.join(ep1Cut.projectRoot, spliceAsset.relativePath);
    await writeFile(splicePath, spliceBytes);
    const repairPath = path.join(ep1Cut.projectRoot, repair.relativePath);
    await writeFile(repairPath, repairBytes);
    const beforeSplice = { ...revised, assets: [...revised.assets.map(asset => asset.id === voice.id ? { ...voice, sha256: audioHash(wav) } : asset),
      spliceAsset, repair], shots: revised.shots.map((shot, index) => index ? shot : { ...shot,
      audioClips: shot.audioClips.map(clip => ({ ...clip, name: '保留手调名和音量', volume: .65 })),
    }) };
    const originalRecording = beforeSplice.shots[0]!.audioClips[0]!;
    const spliced = applyDialogueVoiceSplice(beforeSplice, { shotId: gap.shotId!, dialogueId: gap.dialogueId!, label: '中间一段',
      selected: { startMs: originalRecording.startMs + 200, endMs: originalRecording.startMs + 500 },
      replacement: { assetId: spliceAsset.id, startMs: 0, endMs: 300 } }, 'fixed');
    await projects.save(ep1Cut.projectRoot, spliced);
    const reviewVoice = () => work.command({ kind: 'review-cuts', batchId: batch.batchId });
    const inspectVoice = () => work.command({ kind: 'inspect-episode', batchId: batch.batchId, episodeId: ep1!.episodeId });
    const voiceGap = async () => (await reviewVoice()).review!.episodes[0]!.gaps.find(item => item.dialogueId === gap.dialogueId);
    expect(await voiceGap()).toBeUndefined();
    await writeFile(splicePath, Uint8Array.of(0x72));
    expect(await voiceGap()).toMatchObject({ status: 'decision', detail: expect.stringContaining('损坏') });
    const corruptInspect = (await inspectVoice()).editing!;
    expect(corruptInspect.shots[0]!.dialogues[0]).toMatchObject({
      hasRecording: true, recordingIssue: expect.stringContaining('损坏'),
    });
    expect(corruptInspect.recordings).not.toContainEqual(expect.objectContaining({ id: spliceAsset.id }));
    await rm(splicePath);
    expect(await voiceGap()).toMatchObject({ status: 'decision', detail: expect.stringContaining('保留其他录音') });
    expect((await inspectVoice()).editing!.shots[0]!.dialogues[0]).toMatchObject({ recordingIssue: expect.stringContaining('保留其他录音') });
    const requestRepair = (expectedProjectUpdatedAt: string) => {
      const value = rework('手调过的原句');
      return { ...value, expectedProjectUpdatedAt, input: { ...value.input, audioByOrdinal: { '1': { audioAssetId: repair.id } } } };
    };
    const spliceSaved = (await projects.openReadOnly(ep1Cut.projectRoot)).project;
    const spliceFile = await readFile(file);
    expect((await work.command({ kind: 'preview-continue', value: requestRepair(spliceSaved.updatedAt) })).continuation?.hasConflicts).toBe(true);
    expect(await readFile(file)).toEqual(spliceFile);

    const loneSaved = (await projects.save(ep1Cut.projectRoot, { ...beforeSplice, updatedAt: new Date().toISOString() })).project;
    expect((await work.command({ kind: 'preview-continue', value: requestRepair(loneSaved.updatedAt) })).continuation?.hasConflicts).toBe(true);
    await writeFile(voiceAssetPath, Uint8Array.of(0x72));
    expect(await voiceGap()).toMatchObject({ status: 'decision', detail: expect.stringContaining('损坏') });
    const corruptBytes = await readFile(file);
    const corruptRequest = requestRepair(loneSaved.updatedAt);
    expect((await work.command({ kind: 'preview-continue', value: corruptRequest })).continuation?.hasConflicts).toBe(true);
    await work.command({ kind: 'continue', value: corruptRequest });
    await work.settled(batch.batchId);
    expect(await readFile(file)).toEqual(corruptBytes);
    expect(await readFile(voiceAssetPath)).toEqual(Buffer.from([0x72]));
    await rm(voiceAssetPath);
    expect(await voiceGap()).toMatchObject({ status: 'missing', detail: expect.stringContaining('可补录') });
    expect((await inspectVoice()).editing!.shots[0]!.dialogues[0]).toMatchObject({ hasRecording: false });
    const repairValue = requestRepair(loneSaved.updatedAt);
    const lostAudioBytes = await readFile(file);
    const repairPlan = await work.command({ kind: 'preview-continue', value: repairValue });
    expect(repairPlan.continuation).toMatchObject({ hasConflicts: false, changed: true });
    expect(await readFile(file)).toEqual(lostAudioBytes);
    await writeFile(repairPath, spliceBytes); // Existing path alone is not authoritative.
    expect((await work.command({ kind: 'preview-continue', value: repairValue })).continuation)
      .toMatchObject({ changed: false, hasConflicts: true, rows: expect.arrayContaining([
        expect.objectContaining({ targetId: loneSaved.shots[0]!.dialogues[0]!.id, status: 'conflict',
          details: expect.arrayContaining([expect.stringContaining('补录文件不可用')]) }),
      ]) });
    expect(await readFile(file)).toEqual(lostAudioBytes);
    await rm(repairPath);
    const unlinked = await inspectVoice();
    expect(unlinked.editing!.recordings).not.toContainEqual(expect.objectContaining({ id: repair.id }));
    expect((await work.command({ kind: 'preview-continue', value: repairValue })).continuation)
      .toMatchObject({ changed: false, hasConflicts: true, rows: expect.arrayContaining([
        expect.objectContaining({ targetId: loneSaved.shots[0]!.dialogues[0]!.id, status: 'conflict',
          details: expect.arrayContaining([expect.stringContaining('补录文件不可用')]) }),
      ]) });
    expect(await readFile(file)).toEqual(lostAudioBytes);
    await work.command({ kind: 'continue', value: repairValue });
    await work.settled(batch.batchId);
    expect(await readFile(file)).toEqual(lostAudioBytes);
    await writeFile(repairPath, repairBytes);
    await work.command({ kind: 'continue', value: requestRepair(loneSaved.updatedAt) });
    await work.settled(batch.batchId);
    const relinked = (await projects.openReadOnly(ep1Cut.projectRoot)).project;
    expect(relinked.shots[0]!.audioClips).toEqual([{ ...originalRecording, assetId: repair.id }]);
    expect(relinked.shots[0]!.dialogues).toEqual(loneSaved.shots[0]!.dialogues);
    expect(relinked.shots[1]).toEqual(loneSaved.shots[1]);
    expect(await voiceGap()).toBeUndefined();

  } finally { await rm(dir, { recursive: true, force: true }); }
});

it('counts gaps outside the bounded review instead of calling them checked', async () => {
  const { captureRoughCutGaps } = await import('../../src/main/services/SeriesRoughCutEvidence');
  const { buildProject } = await import('../unit/domain/testProject');
  const { planScriptPerformance } = await import('../../src/domain/scene/scriptPerformancePlanner');
  const script = '镜头：待录\n时长：180s\n对白：\n' + Array.from({ length: 130 }, (_, i) => `旁白：第 ${i + 1} 句。`).join('\n');
  const result = captureRoughCutGaps(planScriptPerformance(buildProject(), script));
  expect(result.gaps).toHaveLength(120);
  expect(result.omitted).toBe(10);
});

it('separates undisplayed current voice gaps from historical gaps without saved identities', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'series-omitted-'));
  try {
    const projects = new ProjectService();
    const pilot = await projects.createAt(dir, 'Pilot', { name: 'Pilot' });
    const voice = { id: randomUUID(), name: '实录', kind: 'audio' as const, durationMs: 1000,
      relativePath: 'assets/voice.wav', mimeType: 'audio/wav' };
    const wav = Buffer.alloc(16_044);
    wav.write('RIFF'); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8);
    wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
    wav.writeUInt32LE(8000, 24); wav.writeUInt32LE(16000, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
    wav.write('data', 36); wav.writeUInt32LE(16000, 40);
    await writeFile(path.join(pilot.projectRoot, voice.relativePath), wav);
    const project = (await projects.save(pilot.projectRoot, { ...pilot.project, assets: [...pilot.project.assets, voice] })).project;
    const series = { seriesId: randomUUID(), templateId: randomUUID(), versionId: randomUUID(), version: 1,
      retain: { actors: true, sets: true, recipes: true, director: true, subtitles: true, delivery: true }, slots: [] };
    const template = await projects.saveAsTemplate({ projectRoot: pilot.projectRoot, project, revision: 0,
      parentDirectory: dir, templateName: 'Count proof', series });
    const batchId = randomUUID(), episodeId = randomUUID();
    const rawScript = '镜头：有旁白\n时长：180s\n对白：\n' +
      Array.from({ length: 121 }, (_, i) => `旁白：第 ${i + 1} 句。`).join('\n') +
      '\n表演：\n1｜角色动作｜不存在的动作';
    const journal = path.join(dir, 'series-production');
    const work = new SeriesProductionService(journal, projects);
    await work.command({ kind: 'submit', value: {
      batchId, parentDirectory: dir, templateRoot: template.projectRoot, episodes: [{
        name: '有待决项', episode: { episodeId, operationId: randomUUID(), templateVersionId: series.versionId,
          productionOrder: 1, storyStart: 0, storyEnd: 1, resourceMode: 'frozen' },
        input: { script: rawScript, allowPartial: true },
      }],
    } });
    await work.settled(batchId);
    const review = async () => SeriesBatchReceiptSchema.parse(await new SeriesProductionService(journal, projects)
      .command({ kind: 'review-cuts', batchId })).review!.episodes[0]!;
    const initial = await review(), root = initial.cut!.projectRoot;
    expect(initial).toMatchObject({ coverage: 'tracked', omittedGaps: 1, historicalOmittedGaps: 1 });
    expect(initial.gaps).toHaveLength(120);
    const { DialogueService } = await import('../../src/domain/services/DialogueService');
    const dialogues = new DialogueService();
    const fill = async (count: number) => {
      let current = (await projects.openReadOnly(root)).project;
      const shot = current.shots.find(item => item.id === initial.cut!.shotIds[0])!;
      expect(shot.dialogues).toHaveLength(121);
      for (const line of shot.dialogues.slice(0, count)) {
        current = dialogues.bindAudio(current, { shotId: shot.id, dialogueId: line.id, assetId: voice.id,
          sourceStartMs: 0, sourceEndMs: 200 });
      }
      await projects.save(root, current);
    };
    await fill(1);
    const first = await review();
    expect(first).toMatchObject({ omittedGaps: 0, historicalOmittedGaps: 1 });
    expect(first.gaps).toHaveLength(120);
    await fill(121);
    expect(await review()).toMatchObject({ gaps: [], omittedGaps: 0, historicalOmittedGaps: 1 });

    const journalFile = path.join(journal, batchId + '.json');
    const legacy = JSON.parse(await readFile(journalFile, 'utf8'));
    delete legacy.episodes[0].historicalOmittedGaps;
    await writeFile(journalFile, JSON.stringify(legacy));
    expect(await review()).toMatchObject({ gaps: [], omittedGaps: 0, historicalOmittedGaps: 2 });
  } finally { await rm(dir, { recursive: true, force: true }); }
}, 20_000);

it('locates the saved rough cut seeded under a template presentation and does not guess between cuts', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'series-template-cut-return-'));
  try {
    const projects = new ProjectService();
    const pilot = await projects.createAt(dir, '模板样片', { name: '模板样片' });
    const cutId = randomUUID();
    const profile = { id: randomUUID(), name: '横屏', width: 1920, height: 1080, fit: 'contain' as const };
    const prepared = await projects.save(pilot.projectRoot, saveEditorialSequence(pilot.project,
      { id: cutId, name: '模板正片', occurrences: [], presentations: [profile] }));
    const template = await projects.saveAsTemplate({ projectRoot: pilot.projectRoot, project: prepared.project, revision: 0,
      parentDirectory: dir, templateName: '保留交付规格', series: {
        seriesId: randomUUID(), templateId: randomUUID(), versionId: randomUUID(), version: 1,
        retain: { actors: true, sets: true, recipes: true, director: true, subtitles: true, delivery: true }, slots: [],
      } });
    const batchId = randomUUID(), episodeId = randomUUID(), journal = path.join(dir, 'journal');
    const service = new SeriesProductionService(journal, projects);
    await service.command({ kind: 'submit', value: { batchId, parentDirectory: dir, templateRoot: template.projectRoot,
      episodes: [{ name: '出镜定位正片', episode: { episodeId, operationId: randomUUID(), productionOrder: 1,
        storyStart: 0, storyEnd: 1, resourceMode: 'frozen' }, input: { allowPartial: true,
        script: '镜头：门外\n时长：1s\n---\n镜头：门内\n时长：2s' } }] } });
    await service.settled(batchId);
    const restarted = new SeriesProductionService(journal, projects);
    const review = async () => SeriesBatchReceiptSchema.parse(await restarted.command({
      kind: 'review-cuts', batchId, sceneEpisodeId: episodeId,
    })).review!.episodes[0]!;
    const checked = await review();
    const take = checked.cut!;
    const { project: saved } = await projects.openReadOnly(take.projectRoot);
    const savedBytes = await readFile(path.join(take.projectRoot, 'project.json'));
    const sequence = saved.editorialSequences!.find(row => row.id === cutId)!;
    expect(sequence.occurrences).toHaveLength(2);
    expect(saved.activeEditorialSequenceId).toBeUndefined();
    expect(checked.sceneCoverage).toMatchObject({ sequenceId: cutId, savedModel: expect.any(String), clock: 'saved-default-cut' });
    const scene = checked.sceneCoverage!.scenes[1]!;
    const segment = scene.occurrences[0]!;
    expect(segment).toMatchObject({ occurrenceId: sequence.occurrences[1]!.id, startMs: 1000 });
    const target = { ...take, ...segment, occurrenceId: segment.occurrenceId!, shotId: scene.shotId, episodeId,
      sequenceId: cutId, savedModel: checked.sceneCoverage!.savedModel! };
    expect(resolveSavedSeriesScene({ project: saved, projectRoot: take.projectRoot, dirty: false }, target))
      .toMatchObject({ occurrenceId: target.occurrenceId, projectTimeMs: 1000, shotLocalTimeMs: 0 });
    expect(await readFile(path.join(take.projectRoot, 'project.json'))).toEqual(savedBytes);

    const alternateId = randomUUID();
    const ambiguous = saveEditorialSequence(saved, { ...sequence, id: alternateId, name: '另一横屏版',
      presentations: [{ ...profile, id: randomUUID() }],
      occurrences: [...sequence.occurrences].reverse().map(row => ({ ...row, id: occurrenceId(alternateId, [], row.shotId) })) });
    await projects.save(take.projectRoot, ambiguous);
    expect((await review()).sceneCoverage?.sequenceId).toBeUndefined();
    await projects.save(take.projectRoot, switchEditorialSequence(ambiguous, alternateId));
    const explicit = (await review()).sceneCoverage!;
    expect(explicit).toMatchObject({ sequenceId: alternateId, clock: 'saved-active-cut' });
    expect(explicit.scenes[1]?.occurrences[0]).toMatchObject({ startMs: 0, occurrenceId: occurrenceId(alternateId, [], scene.shotId) });
  } finally { await rm(dir, { recursive: true, force: true }); }
});
